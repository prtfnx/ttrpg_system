import asyncio
import contextvars
import json
import secrets
import time
from dataclasses import replace
from typing import Any, Literal

from core_table.dice import MAX_FORMULA_LENGTH, validate_dice_formula
from core_table.protocol import Message, MessageType
from core_table.session_rules import SessionRules
from core_table.table import VirtualTable
from database.crud import get_game_mode, get_session_rules_json
from database.database import SessionLocal
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator
from service.combat_actions import DamageType
from service.combat_command_service import (
    TABLE_ENVIRONMENT_COMMANDS,
    CombatCommandContext,
    CombatCommandResult,
    CombatCommandService,
    CombatCommandType,
)
from service.combat_environment import CombatEnvironmentDraft
from service.combat_geometry import combat_token_position, feet_per_pixel, has_clear_sight
from service.combat_movement import CombatMovementDraft, apply_combat_movement
from service.combat_persistence_service import CombatCommitOutcomeUnknown, CombatPersistenceService
from service.combat_state_presenter import CombatStatePresenter
from service.combatant_factory import CombatantFactory, CombatantFactoryContext, CombatantSourceError
from service.occlusion_geometry import versioned_occlusion_snapshot
from sqlalchemy.orm import Session, scoped_session
from utils.blocking import run_blocking
from utils.logger import setup_logger
from utils.roles import can_interact, is_dm

from ._protocol_base import _ProtocolBase

logger = setup_logger(__name__)


class CombatReceiptProbe(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    combat_id: str = Field(min_length=1, max_length=96)
    sequence_id: int = Field(ge=0, le=9_007_199_254_740_991)


class AISuggestionRequest(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)

    combatant_id: str = Field(min_length=1, max_length=96)


class CoverZonesSyncRequest(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)

    table_id: str = Field(min_length=1, max_length=96)


class AttackPreviewRequest(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)

    attacker_id: str = Field(min_length=1, max_length=96)
    target_id: str = Field(min_length=1, max_length=96)
    table_id: str | None = Field(default=None, min_length=1, max_length=96)
    attack_bonus: int = Field(default=0, ge=-100, le=100)
    damage_formula: str = Field(default='1d6', min_length=1, max_length=MAX_FORMULA_LENGTH)
    damage_type: DamageType = 'bludgeoning'
    attack_type: Literal['melee', 'ranged'] = 'melee'

    @field_validator('damage_formula')
    @classmethod
    def valid_dice(cls, formula: str) -> str:
        validate_dice_formula(formula)
        return formula


class _CombatMixin(_ProtocolBase):
    """Handler methods for combat domain."""

    def _has_pending_combat(self) -> bool:
        persistence = getattr(self, "combat_persistence_service", None)
        return isinstance(persistence, CombatPersistenceService) and persistence.has_pending(self._get_session_code())

    @staticmethod
    def _combat_uncertain_response(sequence_id=None) -> Message:
        data = {"code": "combat_outcome_unknown", "outcome": "unknown", "resync_required": True,
                "error": "Combat outcome is uncertain. Reload to check the outcome before retrying."}
        if sequence_id is not None:
            data["sequence_id"] = sequence_id
        return Message(MessageType.ERROR, data)

    async def _recover_pending_combat(self) -> Message | None:
        """Called under session ownership; never install an unverified outcome."""
        if not self._has_pending_combat():
            return None
        persistence = self.combat_persistence_service
        assert persistence is not None
        code = self._get_session_code()
        try:
            resolved = await run_blocking(persistence.resolve_pending, code)
        except Exception:
            logger.exception("Combat outcome lookup is unavailable")
            return self._combat_uncertain_response()
        if resolved is None:
            return None
        from core_table.combat import CombatState
        from service.combat_engine import CombatEngine

        attempt = resolved.attempt
        committed = resolved.committed
        snapshot = attempt.state_after if committed is not None else attempt.state_before
        state = CombatState.from_dict(snapshot) if snapshot else None
        environment = attempt.environment
        if committed is not None and (attempt.movements or environment is not None):
            table_id = environment.table_id if environment is not None else attempt.movements[0].table_id
            async with self.table_manager.table_write_lock(table_id):
                table = self._get_table_by_id(table_id)
                if table is None:
                    return self._combat_uncertain_response(attempt.sequence_id)
                # Quarantine prevents later edits/snapshots from changing these
                # live positions. Reapply the original committed route once.
                for move in attempt.movements:
                    apply_combat_movement(table, move)
                if environment is not None:
                    environment.publish(table)
        if state is None or snapshot.get("phase") == "ended":
            CombatEngine._active.pop(code, None)
        else:
            CombatEngine._active[code] = state
        persistence.complete_recovery(code, resolved)
        if committed is not None and attempt.movements:
            try:
                await self._publish_combat_movements(state, attempt.movements)
            except Exception:
                logger.exception('Recovered combat movement publication failed')
        context = self._attach_terrain_snapshot(committed.result) if committed is not None else {
            "accepted": False, "sequence_id": attempt.sequence_id, "applied": [],
            "reason": "Combat command did not commit",
        }
        context["resync_required"] = True
        for recipient in self._combat_client_ids():
            requester = persistence.requester_key(self._get_client_info(recipient).get("user_id"), recipient)
            kind = (MessageType.ACTION_RESULT if committed is not None else
                    MessageType.ACTION_REJECTED if requester == attempt.requester_key else MessageType.COMBAT_STATE)
            try:
                await self.send_to_client(await self._combat_state_message(
                    state, kind, recipient, context if kind != MessageType.COMBAT_STATE else None,
                ), recipient)
            except Exception:
                # Durable success/cache installation cannot become rejection
                # because a peer disconnected. Reconnect hydrates current state.
                logger.exception("Combat recovery notification failed")
        return None

    def _combat_client_ids(self) -> list[str]:
        client_info = getattr(self.session_manager, 'client_info', None)
        if isinstance(client_info, dict):
            return list(client_info)

        clients = getattr(self.session_manager, 'clients', None)
        if isinstance(clients, dict):
            return list(clients)

        return list(getattr(self, 'clients', {}))

    async def _combat_state_message(
        self,
        state: Any,
        message_type: MessageType,
        recipient_id: str,
        context: dict[str, Any] | None = None,
        *,
        user_id: int | None = None,
    ) -> Message:
        client_info = self._get_client_info(recipient_id)
        role = self._get_client_role(recipient_id)
        rules = None
        if state is not None and not is_dm(role):
            session_code = self._get_session_code()
            try:
                rules = await self._combat_session_rules(session_code)
            except Exception:
                logger.exception('Combat visibility settings are unavailable')
                rules = SessionRules(session_id=session_code, show_npc_hp_to_players='none',
                                     show_npc_conditions=False)
        data = CombatStatePresenter.message_for_client(
            state,
            role,
            user_id if user_id is not None else client_info.get('user_id'),
            context,
            session_rules=rules,
        )
        return Message(message_type, data)

    async def _broadcast_combat_state(
        self,
        state: Any,
        message_type: MessageType,
        client_id: str,
        context: dict[str, Any] | None = None,
    ) -> Message:
        for recipient_id in self._combat_client_ids():
            if recipient_id == client_id:
                continue
            await self.send_to_client(
                await self._combat_state_message(state, message_type, recipient_id, context),
                recipient_id,
            )

        return await self._combat_state_message(state, message_type, client_id, context)

    async def _publish_combat_visibility(self) -> None:
        from service.combat_engine import CombatEngine

        state = CombatEngine.get_state(self._get_session_code())
        if state is None:
            return
        for recipient in self._combat_client_ids():
            if is_dm(self._get_client_role(recipient)):
                continue
            try:
                message = await self._combat_state_message(state, MessageType.COMBAT_STATE, recipient)
                await self.send_to_client(message, recipient)
            except Exception:
                logger.exception('Updated combat visibility could not be delivered')

    def _get_combat_persistence_service(self) -> CombatPersistenceService | None:
        if hasattr(self, 'combat_persistence_service'):
            return self.combat_persistence_service
        self.combat_persistence_service = CombatPersistenceService()
        return self.combat_persistence_service

    def _persist_direct_combat_mutation(
        self,
        msg: Message,
        client_id: str,
        *,
        session_code: str,
        command_type: str,
        actor_id: str | None,
        command_payload: dict[str, Any],
        result_payload: dict[str, Any],
        state_before: dict[str, Any] | None,
        state_after: Any,
    ) -> str | None:
        if state_after is None:
            return None

        sequence_id = int(command_payload.get('sequence_id') or time.time_ns())
        result = {
            'accepted': True,
            'sequence_id': sequence_id,
            'applied': [{
                'sequence_index': 0,
                'action_type': command_type,
                'actor_id': actor_id,
                'result': result_payload,
            }],
            'combat': state_after.to_dict(),
        }

        persistence = self._get_combat_persistence_service()
        if persistence is None:
            from service.combat_engine import CombatEngine
            CombatEngine.persist(session_code)
            return None

        try:
            persisted = persistence.persist_accepted(
                session_code=session_code,
                requester_key=persistence.requester_key(
                    self._get_user_id(msg, client_id),
                    client_id,
                ),
                sequence_id=sequence_id,
                actor_id=actor_id,
                command_type=command_type,
                command_payload={
                    'sequence_id': sequence_id,
                    'commands': [{
                        'type': command_type,
                        'actor_id': actor_id,
                        **command_payload,
                    }],
                },
                result_payload=result,
                state_before=state_before or {},
                state_after=state_after.to_dict(),
                created_by=self._get_user_id(msg, client_id),
            )
            state_after.state_version = persisted.state_version
            return None
        except Exception as exc:
            if state_before is not None:
                from core_table.combat import CombatState
                from service.combat_engine import CombatEngine
                CombatEngine._active[session_code] = CombatState.from_dict(state_before)
            logger.warning('Failed to persist direct combat mutation %s: %s', command_type, exc)
            return 'Failed to persist combat mutation'

    async def handle_combat_state_request(self, msg: Message, client_id: str) -> Message:
        from service.combat_engine import CombatEngine
        session_code = self._get_session_code()
        receipt = None
        viewer_user_id = self._get_user_id(msg, client_id)
        raw_probe = (msg.data or {}).get('receipt_probe')
        if raw_probe is not None:
            if not can_interact(self._get_client_role(client_id)) or viewer_user_id is None:
                return Message(MessageType.ERROR, {'error': 'Interactive membership is required for combat receipt lookup'})
            try:
                probe = CombatReceiptProbe.model_validate(raw_probe)
            except ValidationError:
                return Message(MessageType.ERROR, {'error': 'Invalid combat receipt probe'})
            persistence = self._get_combat_persistence_service()
            receipt = {'combat_id': probe.combat_id, 'sequence_id': probe.sequence_id, 'status': 'unavailable'}
            if persistence is not None:
                try:
                    receipt = await run_blocking(persistence.probe_receipt, session_code,
                        viewer_user_id, probe.combat_id, probe.sequence_id)
                except Exception:
                    logger.exception('Combat receipt lookup is unavailable')
        state = CombatEngine.get_state(session_code)
        if state is None:
            state = await run_blocking(CombatEngine.restore, session_code)
        if state:
            await self._expire_reactions(msg, client_id, state)
            state = CombatEngine.get_state(session_code)
            self._schedule_reaction_expiry()
        return await self._combat_state_message(
            state, MessageType.COMBAT_STATE, client_id,
            {'receipt': receipt} if receipt is not None else None, user_id=viewer_user_id,
        )

    async def handle_ai_action(self, msg: Message, client_id: str) -> Message:
        if not is_dm(self._get_client_role(client_id)):
            return Message(MessageType.ERROR, {'error': 'DMs only'})
        try:
            request = AISuggestionRequest.model_validate(msg.data)
        except ValidationError:
            return Message(MessageType.ERROR, {'error': 'Invalid NPC suggestion request'})
        from service.combat_engine import CombatEngine
        from service.npc_ai import NPCAIEngine
        session_code = self._get_session_code()
        state = CombatEngine.get_state(session_code)
        if not state:
            return Message(MessageType.ERROR, {'error': 'No active combat'})
        combatant = next((c for c in state.combatants if c.combatant_id == request.combatant_id), None)
        if combatant is None or not combatant.is_npc or not combatant.can_take_action():
            return Message(MessageType.ERROR, {'error': 'An eligible NPC is required'})
        decision = NPCAIEngine.decide_action(combatant, state, combatant.ai_behavior)
        return Message(MessageType.AI_SUGGESTION, {'combatant_id': combatant.combatant_id, 'decision': {
            'action_type': decision.action_type, 'target_id': decision.target_id,
            'move_to': list(decision.move_to) if decision.move_to is not None else None,
            'reasoning': decision.reasoning,
        }})

    async def _persist_table_state_async(self, table_id: str, msg: Message) -> str | None:
        session_id = self._get_session_id(msg)
        if session_id is None:
            return "Authenticated session identity required"
        try:
            # TableManager captures a detached snapshot on-loop and retains
            # table ordering until its worker-owned transaction settles.
            saved = await self.table_manager.save_table_async(table_id, session_id)
        except Exception:
            logger.exception("Failed to persist environment for table %s", table_id)
            return "Failed to persist table state"
        return None if saved else "Failed to persist table state"

    def _get_table_by_id(self, table_id: str):
        return self.table_manager.tables_id.get(table_id) or self.table_manager.tables.get(table_id)

    def _combatant_factory_context(self, msg: Message, table_id: str) -> CombatantFactoryContext:
        session_id = self._get_session_id(msg)
        strict = isinstance(getattr(self.table_manager, 'db_session', None), (Session, scoped_session))

        def load_character(character_id: str) -> dict[str, Any] | None:
            if not session_id or not character_id:
                return None
            try:
                from database.models import SessionCharacter
                with SessionLocal() as db:
                    character = db.query(SessionCharacter).filter(
                        SessionCharacter.session_id == session_id,
                        SessionCharacter.character_id == character_id,
                        SessionCharacter.archived_at.is_(None),
                    ).first()
                    if not character:
                        return None
                    data = json.loads(character.character_data)
                    if isinstance(data, dict):
                        if data.get('character_id', character.character_id) != character.character_id:
                            raise CombatantSourceError('Saved character identity requires repair')
                        data.setdefault('character_id', character.character_id)
                        data.setdefault('name', character.character_name)
                        return data
            except Exception as exc:
                logger.exception('Could not load current character for combat setup')
                if strict:
                    raise CombatantSourceError('Saved character data could not be loaded; try again after recovery') from exc
            return None

        return CombatantFactoryContext(
            table=self._get_table_by_id(str(table_id)) if table_id else None,
            load_character=load_character,
            require_saved_sources=strict,
        )

    async def handle_combat_command(self, msg: Message, client_id: str) -> Message:
        service = CombatCommandService(
            persistence=self._get_combat_persistence_service(),
        )
        payload = msg.data or {}

        try:
            envelope = service.parse_envelope(payload)
        except ValidationError as exc:
            return Message(MessageType.ACTION_REJECTED, {
                "accepted": False,
                "sequence_id": payload.get("sequence_id", 0),
                "applied": [],
                "failed_index": 0,
                "reason": str(exc),
            })

        try:
            from service.combat_engine import CombatEngine
            await self._expire_reactions(msg, client_id, CombatEngine.get_state(self._get_session_code()))
            result = await self._apply_combat_envelope(service, envelope, msg, client_id)
        except CombatCommitOutcomeUnknown:
            return self._combat_uncertain_response(envelope.sequence_id)
        response_type = MessageType.ACTION_RESULT if result.accepted else MessageType.ACTION_REJECTED
        if result.accepted:
            from service.combat_engine import CombatEngine
            state = CombatEngine.get_state(self._get_session_code())
            self._schedule_reaction_expiry()
            context = self._attach_terrain_snapshot(result.to_dict())
            context.pop('combat', None)
            if state is None and result.combat is not None:
                from core_table.combat import CombatState

                state = CombatState.from_dict(result.combat)
            if state is None:
                response = Message(response_type, context)
                for recipient_id in self._combat_client_ids():
                    if recipient_id == client_id:
                        continue
                    await self.send_to_client(response, recipient_id)
                return response
            if result.duplicate:
                return await self._combat_state_message(state, response_type, client_id, context)
            return await self._broadcast_combat_state(state, response_type, client_id, context)
        if result.details.get('code') in {'combat_state_conflict', 'combat_encounter_changed'}:
            from service.combat_engine import CombatEngine
            return await self._combat_state_message(CombatEngine.get_state(self._get_session_code()), response_type, client_id, result.to_dict())
        return Message(response_type, result.to_dict())

    def _attach_terrain_snapshot(self, result: dict) -> dict:
        """Enrich a receipt from installed geometry without changing its journal copy."""
        context = dict(result)
        for index, item in enumerate(result.get('applied', [])):
            if item.get('action_type') != 'set_terrain':
                continue
            payload = item['result']
            table = self._get_table_by_id(payload['table_id'])
            if isinstance(table, VirtualTable):
                geometry = versioned_occlusion_snapshot(self, table)
                context['applied'] = list(result['applied'])
                context['applied'][index] = {**item, 'result': {
                    **payload, 'occlusion_geometry': geometry,
                    'difficult_terrain': geometry['difficult_terrain_cells'],
                }}
            break  # Environment commands are accepted individually.
        return context

    async def _apply_combat_envelope(self, service, envelope, msg, client_id, *, internal_expiry=False):
        from service.combat_engine import CombatEngine

        state = CombatEngine.get_state(self._get_session_code())
        command_types = {command.type for command in envelope.commands}
        edits_environment = bool(command_types & TABLE_ENVIRONMENT_COMMANDS)
        reverts = CombatCommandType.REVERT_ACTION in command_types
        if reverts and (len(envelope.commands) != 1 or not is_dm(self._get_client_role(client_id))):
            return await self._run_combat_envelope(service, envelope, msg, client_id, internal_expiry=internal_expiry)
        if state is None or not (edits_environment or command_types & {
            CombatCommandType.MOVE, CombatCommandType.RESOLVE_OPPORTUNITY_ATTACK,
            CombatCommandType.EXPIRE_OPPORTUNITY_ATTACKS, CombatCommandType.REVERT_ACTION,
        }):
            return await self._run_combat_envelope(service, envelope, msg, client_id, internal_expiry=internal_expiry)
        if edits_environment and (len(envelope.commands) != 1 or envelope.commands[0].table_id != state.table_id
                                  or not is_dm(self._get_client_role(client_id))):
            return await self._run_combat_envelope(service, envelope, msg, client_id, internal_expiry=internal_expiry)
        async with self.table_manager.table_write_lock(state.table_id):
            table = self._get_table_by_id(state.table_id)
            if table is None:
                if reverts:
                    return await self._run_combat_envelope(service, envelope, msg, client_id)
                return CombatCommandResult(False, envelope.sequence_id, [], reason="Combat table not found")
            if edits_environment:
                environment = CombatEnvironmentDraft(table)
                result = await self._run_combat_envelope(service, envelope, msg, client_id, environment=environment)
                if result.accepted and not result.duplicate:
                    environment.change().publish(table)
                return result
            draft = CombatMovementDraft(table)
            result = await self._run_combat_envelope(service, envelope, msg, client_id, draft, internal_expiry=internal_expiry)
            if result.accepted and not result.duplicate:
                draft.publish()
                try:
                    await self._publish_combat_movements(CombatEngine.get_state(self._get_session_code()), draft.effects())
                except Exception:
                    logger.exception('Committed combat movement publication failed')
                    result.details['resync_required'] = True
            return result

    async def _publish_combat_movements(self, state, movements):
        for effect in movements:
            table = self._get_table_by_id(effect.table_id)
            token = table.find_entity_by_sprite_id(effect.sprite_id) if table else None
            publication = Message(MessageType.SPRITE_MOVE, {
                'table_id': effect.table_id, 'sprite_id': effect.sprite_id,
                'position': {'x': effect.after[0], 'y': effect.after[1]},
            })
            actor = next((actor for actor in state.combatants if actor.entity_id == effect.sprite_id), None) if state else None
            if actor and actor.is_npc and actor.is_hidden:
                for recipient in self._combat_client_ids():
                    if is_dm(self._get_client_role(recipient)):
                        await self.send_to_client(publication, recipient)
            else:
                await self.broadcast_filtered(publication, token.layer if token else 'tokens', '')

    async def _combat_session_rules(self, session_code: str) -> SessionRules:
        cached = self._rules_cache.get(session_code)
        if cached is None:
            from service.canvas_persistence_service import load_movement_policy

            rules, mode = await run_blocking(load_movement_policy, session_code)
            cached = (rules or SessionRules.defaults(session_code), mode)
            self._rules_cache[session_code] = cached
        return cached[0]

    async def _run_combat_envelope(self, service, envelope, msg, client_id, draft=None, *, internal_expiry=False,
                                   environment=None):
        context = self._combat_command_context(msg, client_id, draft)
        if environment is not None:
            context = replace(context, environment_draft=environment)
        if internal_expiry:
            context = replace(context, internal_expiry=True, client_id='__reactions__', user_id=None)
        else:
            command_types = {command.type for command in envelope.commands}
            dm = is_dm(context.role)
            if (command_types & {CombatCommandType.ATTACK, CombatCommandType.CAST_SPELL,
                                 CombatCommandType.RESOLVE_OPPORTUNITY_ATTACK}
                    or dm and CombatCommandType.START_COMBAT in command_types
                    or not dm and CombatCommandType.END_TURN in command_types):
                rules = await self._combat_session_rules(context.session_code)
                context = replace(context, allow_player_end_turn=rules.allow_player_end_turn,
                                  death_saves_enabled=rules.death_saves_enabled, session_rules=rules)
        return await service.apply_async(envelope, context)

    def _combat_command_context(self, msg, client_id, draft=None, role_override=None, user_override=None):
        role = role_override or self._get_client_role(client_id)
        user_id = user_override if user_override is not None else self._get_user_id(msg, client_id)
        return CombatCommandContext(
                session_code=self._get_session_code(),
                client_id=client_id,
                role=role,
                user_id=user_id,
                table_lookup=draft.lookup if draft is not None else self._get_table_by_id,
                movement_draft=draft,
                # Combat uses the public session code; canvas persistence uses
                # the authenticated numeric database identity, including undo.
                move_sprite=lambda table_id, sprite_id, old_position, new_position, _session_code:
                    self._move_sprite_for_combat_command(
                        table_id, sprite_id, old_position, new_position,
                        session_id=self._get_session_id(msg),
                        actor_role=role,
                        draft=draft,
                    ),
                validate_move=lambda *args: self._validate_move_for_combat_command(
                    *args, actor_role=role, draft=draft),
                build_combatants=lambda table_id, entity_ids, combatants: CombatantFactory().build_many(
                    entity_ids,
                    combatants,
                    self._combatant_factory_context(msg, table_id),
                ),
                save_table_async=lambda table_id: self._persist_table_state_async(table_id, msg),
                mover_role=lambda uid: self._current_combat_member_role(self._get_session_id(msg), uid),
                resume_context=lambda resumed_role, uid: self._combat_command_context(msg, client_id, draft, resumed_role, uid),
            )

    @staticmethod
    def _current_combat_member_role(session_id, user_id):
        from database.models import GamePlayer, GameSession, User
        with SessionLocal() as db:
            found = db.query(GamePlayer.role, GameSession.ban_list, User.username).join(
                GameSession, GameSession.id == GamePlayer.session_id).join(User, User.id == GamePlayer.user_id).filter(
                    GamePlayer.session_id == session_id, GamePlayer.user_id == user_id, GameSession.is_active.is_(True),
                    User.disabled.is_(False)).one_or_none()
            if found is None:
                return None
            bans = json.loads(found.ban_list or '[]')
            if any(str(ban.get('player_id')) == str(user_id) or ban.get('username') == found.username for ban in bans):
                return None
            return found.role

    def _schedule_reaction_expiry(self):
        from service.combat_engine import CombatEngine
        if not hasattr(self, '_mutation_lock') or not hasattr(self, '_invoke_handler'):
            return
        state = CombatEngine.get_state(self._get_session_code())
        if not hasattr(self, '_reaction_changed'):
            self._reaction_changed = asyncio.Event()
        self._reaction_changed.set()
        current = getattr(self, '_reaction_timer', None)
        if state is not None and state.pending_movement and (current is None or current.done()):
            self._reaction_timer = asyncio.create_task(self._reaction_deadline_loop(), context=contextvars.Context())

    def stop_reaction_timer(self):
        task = getattr(self, '_reaction_timer', None)
        if task is not None and not task.done():
            task.cancel()

    async def _reaction_deadline_loop(self):
        from service.combat_engine import CombatEngine
        while self._combat_client_ids():
            state = CombatEngine.get_state(self._get_session_code())
            pending = getattr(state, 'pending_movement', None)
            if not isinstance(pending, dict):
                return
            self._reaction_changed.clear()
            try:
                await asyncio.wait_for(self._reaction_changed.wait(), max(1.0, pending['expires_at'] - time.time()))
                continue
            except asyncio.TimeoutError:
                pass
            try:
                # Reuse admission recovery and cancellation shielding under the
                # same ownership as websocket commands. No socket may forge this.
                async with self._mutation_lock:
                    await self._invoke_handler(Message(MessageType.COMBAT_STATE_REQUEST, {}), '__reaction_timer__')
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception('Reaction deadline could not settle')
                await asyncio.sleep(1)

    async def _expire_reactions(self, msg, client_id, state):
        from service.combat_engine import CombatEngine
        pending = getattr(state, 'pending_movement', None)
        if not isinstance(pending, dict) or pending['expires_at'] > time.time():
            return
        service = CombatCommandService(persistence=self._get_combat_persistence_service())
        envelope = service.parse_envelope({'sequence_id': secrets.randbits(53), 'commands': [{
            'type': 'expire_opportunity_attacks', 'actor_id': pending['actor_id']}]})
        result = await self._apply_combat_envelope(service, envelope, msg, client_id, internal_expiry=True)
        if not result.accepted:
            raise RuntimeError('Reaction expiry could not be persisted')
        state = CombatEngine.get_state(self._get_session_code())
        await self._broadcast_combat_state(state, MessageType.COMBAT_STATE, '', None)

    async def _move_sprite_for_combat_command(
        self,
        table_id: str,
        sprite_id: str,
        old_position: dict[str, float],
        new_position: dict[str, float],
        session_id: int | None,
        actor_role: str = "player",
        draft: CombatMovementDraft | None = None,
    ) -> dict[str, Any]:
        if session_id is None:
            return {"success": False, "message": "Authenticated session identity required"}
        from core_table.session_rules import SessionRules
        from service.canvas_persistence_service import load_movement_policy
        from utils.blocking import run_blocking
        session_code = self._get_session_code()
        cached = self._rules_cache.get(session_code)
        rules, mode = cached if cached else await run_blocking(load_movement_policy, session_code)
        rules = rules or SessionRules.defaults(session_code or "default")
        if session_code:
            self._rules_cache[session_code] = (rules, mode)
        if draft is not None:
            return await draft.move(table_id, sprite_id, old_position, new_position, session_code,
                                    allow_out_of_bounds=rules.allows_out_of_bounds(is_dm=is_dm(actor_role)))
        result = await self.actions.move_sprite(
            table_id=table_id,
            sprite_id=sprite_id,
            old_position=old_position,
            new_position=new_position,
            session_id=session_id,
            allow_out_of_bounds=rules.allows_out_of_bounds(is_dm=is_dm(actor_role)),
        )
        return {"success": result.success, "message": result.message}

    def _validate_move_for_combat_command(
        self,
        table_id: str,
        sprite_id: str,
        old_position: dict[str, float],
        new_position: dict[str, float],
        path: list[Any],
        combatant: Any,
        *, actor_role: str = "player", draft: CombatMovementDraft | None = None,
    ) -> dict[str, Any]:
        table = draft.lookup(table_id) if draft is not None else self._get_table_by_id(table_id)
        if table is None:
            return {"success": False, "message": "Table not found"}

        session_code = self._get_session_code()
        rules = None
        mode_str = "free_roam"
        cached = self._rules_cache.get(session_code) if session_code else None
        if cached:
            rules = cached[0]
            mode_str = cached[1]
        elif session_code:
            db = SessionLocal()
            try:
                rules_json = get_session_rules_json(db, session_code)
                mode_str = get_game_mode(db, session_code) or "free_roam"
                if rules_json and rules_json != "{}":
                    rules_data = json.loads(rules_json)
                    rules_data.setdefault("session_id", session_code)
                    rules = SessionRules.from_dict(rules_data)
                    self._rules_cache[session_code] = (rules, mode_str)
            finally:
                db.close()
        rules = rules or SessionRules.defaults(session_code or "default")
        if session_code:
            self._rules_cache[session_code] = (rules, mode_str)

        from service.combat_engine import CombatEngine
        from service.movement_validator import MovementValidator

        validator = MovementValidator(rules, is_dm=is_dm(actor_role), integer_destination=draft is not None)
        tier = getattr(rules, "server_validation_tier", "lightweight")
        from_pos = (float(old_position.get("x", 0)), float(old_position.get("y", 0)))
        to_pos = (float(new_position.get("x", 0)), float(new_position.get("y", 0)))
        if tier != "full":
            result = validator.validate_lightweight(
                sprite_id,
                from_pos,
                to_pos,
                table,
                combatant=combatant,
                client_path=path,
            )
        else:
            result = validator.validate(
                sprite_id,
                from_pos,
                to_pos,
                table,
                combatant=combatant,
                client_path=path,
            )
        if not result.valid:
            return {"success": False, "message": result.reason}

        validated_from = result.valid_path[0] if result.valid_path else from_pos
        validated_to = result.valid_path[-1] if result.valid_path else to_pos
        triggers = []
        if mode_str == "fight":
            triggers = validator.check_opportunity_attacks(
                sprite_id,
                validated_from,
                table,
                CombatEngine.get_state(session_code),
                to_pos=validated_to,
            )
        return {
            "success": True,
            "message": "ok",
            "movement_cost": result.movement_cost,
            "path": result.valid_path,
            "opportunity_attack_triggers": triggers,
            "opportunity_attacks_enabled": mode_str == "fight" and rules.opportunity_attacks_enabled,
            "enforce_cover": rules.enforce_cover is not False,
            "reaction_timeout_seconds": rules.opportunity_attack_timeout_sec,
        }

    async def handle_cover_zones_sync(self, msg: Message, client_id: str) -> Message:
        try:
            request = CoverZonesSyncRequest.model_validate(msg.data)
        except ValidationError:
            return Message(MessageType.ERROR, {'error': 'Invalid cover zone sync request'})
        table = self._get_table_by_id(request.table_id)
        zones = [z.to_dict() for z in getattr(table, 'cover_zones', [])] if table else []
        return Message(MessageType.COVER_ZONES_SYNC, {'zones': zones})

    async def handle_attack_preview(self, msg: Message, client_id: str) -> Message:
        if not is_dm(self._get_client_role(client_id)):
            return Message(MessageType.ERROR, {'error': 'DMs only'})
        from service.attack_resolver import AttackResolver
        from service.combat_engine import CombatEngine
        try:
            request = AttackPreviewRequest.model_validate(msg.data)
        except ValidationError:
            return Message(MessageType.ERROR, {'error': 'Invalid attack preview input'})
        session_code = self._get_session_code()
        state = CombatEngine.get_state(session_code)
        if not state:
            return Message(MessageType.ERROR, {'error': 'No active combat'})
        atk = next((c for c in state.combatants if c.combatant_id == request.attacker_id), None)
        tgt = next((c for c in state.combatants if c.combatant_id == request.target_id), None)
        if not atk or not tgt:
            return Message(MessageType.ERROR, {'error': 'Combatant not found'})
        if request.table_id is not None and request.table_id != state.table_id:
            return Message(MessageType.ERROR, {'error': 'Attack previews must use the encounter table'})
        table = self._get_table_by_id(state.table_id)
        if not isinstance(table, VirtualTable):
            return Message(MessageType.ERROR, {'error': 'Encounter table is unavailable'})
        try:
            feet_per_pixel(table)
        except ValueError as exc:
            return Message(MessageType.ERROR, {'error': str(exc)})
        start = combat_token_position(table, atk.entity_id)
        end = combat_token_position(table, tgt.entity_id)
        if start is None or end is None:
            return Message(MessageType.ERROR, {'error': 'Combat token geometry is unavailable'})
        if not has_clear_sight(table, start, end, atk.entity_id):
            return Message(MessageType.ERROR, {'error': 'Action line of sight is blocked'})
        rules = replace(await self._combat_session_rules(session_code),
                        critical_hit_rule=state.settings.critical_hit_rule)
        resolver = AttackResolver(rules)
        result = resolver.resolve_attack(
            atk, tgt, attack_bonus=request.attack_bonus,
            damage_formula=request.damage_formula, damage_type=request.damage_type,
            attack_type=request.attack_type, table=table, combat=state,
        )
        return Message(MessageType.ATTACK_PREVIEW_RESULT, {
            'hit': result.hit, 'is_critical': result.is_critical,
            'attack_roll': result.attack_roll.total if result.attack_roll else None,
            'damage_dealt': result.damage_dealt, 'reason': result.reason,
            'cover': result.cover,
            'effective_ac': result.effective_ac,
        })

