from __future__ import annotations

from copy import deepcopy
from typing import Any

from core_table.session_rules import SessionRules
from service.combat_actions import available_combat_actions
from utils.roles import SessionRole, is_dm


class CombatStatePresenter:
    _DAMAGE_TRAIT_FIELDS = frozenset({'damage_immunities', 'damage_resistances', 'damage_vulnerabilities'})
    _NPC_CONDITION_FIELDS = frozenset({'conditions', 'concentration_spell', 'surprised'})
    _NPC_CONDITION_RESULT_FIELDS = _NPC_CONDITION_FIELDS | frozenset({
        'concentration_broken', 'concentration_roll', 'concentration_saved',
        'conditions_applied', 'conditions_removed',
    })
    _PRIVATE_RESULT_FIELDS = frozenset({
        'ai_behavior', 'ai_enabled', 'new_hp', 'spell_slots_remaining', 'state_before', 'temp_hp',
    })
    _NPC_PRIVATE_FIELDS = _DAMAGE_TRAIT_FIELDS | {
        'ai_enabled',
        'ai_behavior',
        'actor_actions',
        'attacks_per_action',
        'attacks_used_this_action',
        'constitution_modifier',
        'controlled_by',
        'initiative_modifier',
        'save_modifiers',
        'spell_attack_bonus',
        'spell_save_dc',
        'spell_slots',
        'spell_slots_max',
    }

    @staticmethod
    def for_client(
        state: Any,
        role: str | None,
        user_id: int | None = None,
        *,
        session_rules: SessionRules | None = None,
    ) -> dict | None:
        if state is None:
            return None
        if is_dm(role):
            view = state.to_dict()
            CombatStatePresenter._attach_available_actions(view, state, role, user_id)
            CombatStatePresenter._attach_reactions(view, state, role, user_id)
            return view

        settings = getattr(state, 'settings', None)
        if session_rules is None:
            visibility = CombatStatePresenter._npc_hp_visibility(
                getattr(settings, 'show_npc_hp_to_players', 'descriptor'))
            show_npc_ac = getattr(settings, 'show_npc_ac_to_players', False) is True
        else:
            value = session_rules.show_npc_hp_to_players
            visibility = value if value in ('exact', 'descriptor', 'none') else 'none'
            show_npc_ac = session_rules.show_npc_ac_to_players is True
        show_npc_conditions = session_rules is None or session_rules.show_npc_conditions is True
        view = state.to_dict_for_player(visibility)
        if session_rules is not None and 'settings' in view:
            view['settings']['show_npc_hp_to_players'] = visibility
            view['settings']['show_npc_ac_to_players'] = show_npc_ac
        skip_defeated = getattr(settings, 'skip_defeated', True) is not False
        source_active = [item for item in view.get('combatants', []) if not skip_defeated or not item.get('is_defeated')]
        current_index = view.get('current_turn_index', 0)
        current_id = (source_active[current_index % len(source_active)].get('combatant_id')
                      if source_active else None)
        view['combatants'] = [
            CombatStatePresenter._sanitize_combatant(
                combatant,
                role,
                user_id,
                show_npc_ac,
                show_npc_conditions,
            )
            for combatant in view.get('combatants', [])
            if not CombatStatePresenter._is_hidden_npc(combatant)
        ]
        visible_combatants = {
            str(combatant['combatant_id']): combatant
            for combatant in view['combatants']
            if combatant.get('combatant_id') is not None
        }
        visible_active = [item for item in view['combatants'] if not skip_defeated or not item.get('is_defeated')]
        # A hidden actor's turn must not become a visible actor's turn after filtering.
        view['current_turn_index'] = next((index for index, item in enumerate(visible_active)
                                           if item.get('combatant_id') == current_id), -1)
        view['action_log'] = CombatStatePresenter._sanitize_action_log(
            view.get('action_log', []),
            visible_combatants,
            show_npc_conditions,
        )
        CombatStatePresenter._attach_available_actions(view, state, role, user_id)
        CombatStatePresenter._attach_reactions(view, state, role, user_id)
        return view

    @staticmethod
    def _attach_reactions(view, state, role, user_id) -> None:
        pending = getattr(state, 'pending_movement', None)
        view.pop('pending_movement', None)
        view.pop('reaction_prompts', None)
        if not isinstance(pending, dict):
            return
        view['pending_movement'] = {key: pending[key] for key in ('movement_id', 'expires_at')}
        mover_actor = next((actor for actor in state.combatants if actor.combatant_id == pending['actor_id']), None)
        if is_dm(role) or (mover_actor and user_id is not None and str(user_id) in mover_actor.controlled_by):
            view['pending_movement']['actor_id'] = pending['actor_id']
        trigger = next((item for item in pending['triggers'] if item['status'] == 'pending'), None)
        if trigger is None:
            return
        actor = next((actor for actor in state.combatants if actor.combatant_id == trigger['attacker_id']), None)
        owns = (actor is not None and not actor.is_npc and role != SessionRole.SPECTATOR.value
                and user_id is not None and str(user_id) in actor.controlled_by)
        if actor is None or not (owns or is_dm(role)):
            return
        mover = next((item for item in view['combatants'] if item['combatant_id'] == pending['actor_id']), None)
        view['reaction_prompts'] = [{'trigger_id': trigger['trigger_id'],
            'attacker_combatant_id': actor.combatant_id, 'target_combatant_id': pending['actor_id'],
            'target_name': mover['name'] if mover else 'A moving combatant',
            'expires_at': pending['expires_at'], 'action_ids': trigger['action_ids']}]

    @staticmethod
    def _attach_available_actions(view, state, role, user_id) -> None:
        actors = {actor.combatant_id: actor for actor in state.combatants}
        for item in view.get('combatants', []):
            actor = actors.get(item.get('combatant_id'))
            owns = (actor is not None and role != SessionRole.SPECTATOR.value and not getattr(actor, 'is_npc', True)
                    and user_id is not None and str(user_id) in getattr(actor, 'controlled_by', []))
            if actor is not None and (is_dm(role) or owns):
                item['available_actions'] = [action.to_public() for action in available_combat_actions(actor)]
            elif not is_dm(role):
                item.pop('actor_actions', None)
                item.pop('available_actions', None)

    @staticmethod
    def message_for_client(
        state: Any,
        role: str | None,
        user_id: int | None,
        context: dict[str, Any] | None = None,
        *,
        session_rules: SessionRules | None = None,
    ) -> dict[str, Any]:
        combat = CombatStatePresenter.for_client(state, role, user_id, session_rules=session_rules)
        data = deepcopy(context or {})
        data.pop('combat', None)
        if is_dm(role):
            data['combat'] = combat
            return data

        visible_combatants = {
            str(combatant['combatant_id']): combatant
            for combatant in (combat or {}).get('combatants', [])
            if combatant.get('combatant_id') is not None
        }
        CombatStatePresenter._sanitize_event_context(
            data, visible_combatants,
            show_npc_conditions=session_rules is None or session_rules.show_npc_conditions is True,
        )
        data['combat'] = combat
        return data

    @staticmethod
    def _npc_hp_visibility(value: Any) -> str:
        if value is True:
            return 'full'
        if value is False:
            return 'none'
        return value if value in ('exact', 'full', 'descriptor', 'none') else 'descriptor'

    @staticmethod
    def _is_hidden_npc(combatant: dict[str, Any]) -> bool:
        return bool(combatant.get('is_hidden') and combatant.get('is_npc'))

    @staticmethod
    def _sanitize_combatant(
        combatant: dict[str, Any],
        role: str | None,
        user_id: int | None,
        show_npc_ac: bool,
        show_npc_conditions: bool,
    ) -> dict[str, Any]:
        sanitized = dict(combatant)
        if sanitized.get('is_npc'):
            for field in CombatStatePresenter._NPC_PRIVATE_FIELDS:
                sanitized.pop(field, None)
            if not show_npc_ac:
                sanitized.pop('armor_class', None)
            if not show_npc_conditions:
                for field in CombatStatePresenter._NPC_CONDITION_FIELDS:
                    sanitized.pop(field, None)

        if role == SessionRole.SPECTATOR.value:
            sanitized.pop('controlled_by', None)
            return sanitized

        controlled_by = [str(value) for value in sanitized.get('controlled_by', [])]
        if user_id is None or str(user_id) not in controlled_by:
            sanitized.pop('controlled_by', None)
        return sanitized

    @staticmethod
    def _sanitize_action_log(
        action_log: list[dict[str, Any]],
        visible_combatants: dict[str, dict[str, Any]],
        show_npc_conditions: bool,
    ) -> list[dict[str, Any]]:
        sanitized_actions = []
        for action in action_log:
            actor_id = action.get('actor_id')
            if actor_id is not None and str(actor_id) not in visible_combatants:
                continue

            sanitized = dict(action)
            sanitized.pop('state_before', None)
            sanitized.pop('is_dm_override', None)
            targets = sanitized.get('target_ids', [])
            visible_targets = [target for target in targets if str(target) in visible_combatants]
            hidden_targets = len(visible_targets) != len(targets)
            if hidden_targets:
                sanitized.pop('damage_dealt', None)
                sanitized.pop('rolls', None)
            if sanitized.get('action_type') == 'spell' and any(
                visible_combatants.get(str(target), {}).get('hp') is None for target in targets
            ):
                sanitized.pop('healing_done', None)
            if hidden_targets or (
                not show_npc_conditions and any(
                    visible_combatants.get(str(subject), {}).get('is_npc') for subject in [actor_id, *targets]
                )
            ):
                sanitized.pop('conditions_applied', None)
                sanitized.pop('conditions_removed', None)
            sanitized['target_ids'] = visible_targets
            sanitized_actions.append(sanitized)
        return sanitized_actions

    @staticmethod
    def _sanitize_event_context(
        context: dict[str, Any],
        visible_combatants: dict[str, dict[str, Any]],
        *,
        show_npc_conditions: bool,
    ) -> None:
        applied = context.get('applied')
        if isinstance(applied, list):
            sanitized_applied = []
            for item in applied:
                if not isinstance(item, dict):
                    continue
                actor_id = item.get('actor_id')
                action_type = item.get('action_type')
                if (actor_id is not None and str(actor_id) not in visible_combatants
                        and action_type != 'end_combat'):
                    continue
                sanitized = dict(item)
                result = sanitized.get('result')
                if isinstance(result, dict):
                    result = dict(result)
                    result.pop('combat', None)
                    CombatStatePresenter._sanitize_event_context(
                        result,
                        visible_combatants,
                        show_npc_conditions=show_npc_conditions,
                    )
                    CombatStatePresenter._sanitize_applied_result(
                        result, actor_id, action_type, visible_combatants, show_npc_conditions,
                    )
                    sanitized['result'] = result
                sanitized_applied.append(sanitized)
            context['applied'] = sanitized_applied

        if 'order' in context:
            context['order'] = [
                {
                    'combatant_id': combatant['combatant_id'],
                    'name': combatant.get('name', ''),
                    'initiative': combatant.get('initiative'),
                }
                for combatant in visible_combatants.values()
            ]

        for key in ('combatant', 'current_combatant'):
            value = context.get(key)
            if not isinstance(value, dict):
                continue
            combatant_id = value.get('combatant_id')
            context[key] = visible_combatants.get(str(combatant_id))

        combatant_id = context.get('combatant_id')
        if combatant_id is not None and str(combatant_id) not in visible_combatants:
            for key in ('combatant_id', 'conditions', 'name', 'value'):
                context.pop(key, None)

        context.pop('resistances_update', None)
        context.pop('surprised_update', None)
        context.pop('temp_hp_set', None)
        CombatStatePresenter._remove_result_fields(context, CombatStatePresenter._PRIVATE_RESULT_FIELDS)

    @staticmethod
    def _sanitize_applied_result(result, actor_id, action_type, visible_combatants, show_npc_conditions):
        if action_type in ('attack', 'resolve_opportunity_attack'):
            subject_id = result.get('target_id', result.get('target'))
            if subject_id is not None and str(subject_id) not in visible_combatants:
                result.clear()
                return
        elif action_type == 'cast_spell':
            CombatStatePresenter._sanitize_spell_result(result, visible_combatants, show_npc_conditions)
            if 'spell_slots' not in visible_combatants.get(str(actor_id), {}):
                result.pop('slots_remaining', None)
            subject_id = None
        else:
            subject_id = result.get('combatant_id', actor_id)
        subject = visible_combatants.get(str(subject_id), {})

        if action_type == 'dm_override':
            if 'spell_slots' not in subject:
                result.pop('slots_remaining', None)
            for field in CombatStatePresenter._DAMAGE_TRAIT_FIELDS.difference(subject):
                result.pop(field, None)
        if 'hp' not in subject:
            result.pop('hp', None)
            if action_type == 'roll_death_save':
                for field in ('roll', 'result', 'successes', 'failures'):
                    result.pop(field, None)
        reason = result.get('reason')
        if 'armor_class' not in subject and isinstance(reason, str) and reason.startswith('Miss ('):
            result['reason'] = 'Miss'
        if not show_npc_conditions and action_type != 'cast_spell' and (not subject or subject.get('is_npc')):
            CombatStatePresenter._remove_result_fields(result, CombatStatePresenter._NPC_CONDITION_RESULT_FIELDS)

    @staticmethod
    def _sanitize_spell_result(result, visible_combatants, show_npc_conditions):
        if 'targets_hit' in result:
            result['targets_hit'] = [
                target for target in result['targets_hit'] if str(target) in visible_combatants
            ]
        if 'damage_results' in result:
            result['damage_results'] = [
                entry for entry in result['damage_results']
                if str(entry.get('target_id')) in visible_combatants
            ]
        if 'healing_results' in result:
            result['healing_results'] = [
                entry for entry in result['healing_results']
                if visible_combatants.get(str(entry.get('target_id')), {}).get('hp') is not None
            ]
        if 'concentration_effects' in result:
            effects = []
            for entry in result['concentration_effects']:
                target = visible_combatants.get(str(entry.get('target_id')))
                if target is None:
                    # Older receipts lack a target ID and cannot be projected for players.
                    continue
                if not show_npc_conditions and target.get('is_npc'):
                    CombatStatePresenter._remove_result_fields(entry, CombatStatePresenter._NPC_CONDITION_RESULT_FIELDS)
                effects.append(entry)
            result['concentration_effects'] = effects

    @staticmethod
    def _remove_result_fields(value: Any, fields: frozenset[str]) -> None:
        if isinstance(value, dict):
            for key in fields:
                value.pop(key, None)
            for nested in value.values():
                CombatStatePresenter._remove_result_fields(nested, fields)
        elif isinstance(value, list):
            for nested in value:
                CombatStatePresenter._remove_result_fields(nested, fields)
