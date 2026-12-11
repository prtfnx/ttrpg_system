from contextlib import AsyncExitStack

from core_table.protocol import Message, MessageType
from service.character_protocol_persistence_service import (
    TokenStatUpdate,
    persist_character_token_stats,
)
from service.character_update_recovery import CharacterUpdateOutcomeUnknown, character_update_request_id
from service.session_operation_receipts import OperationOutcomeUnknown, OperationRejected
from service.xp_award_service import XPAwardIntent, XPAwardService
from utils.blocking import run_blocking
from utils.logger import setup_logger
from utils.roles import is_dm

from .character_outcomes import _CharacterOutcomesMixin

logger = setup_logger(__name__)


class _CharactersMixin(_CharacterOutcomesMixin):
    """Handler methods for characters domain."""

    def _has_pending_character_update(self) -> bool:
        session_id = getattr(getattr(self, 'session_manager', None), 'game_session_db_id', None)
        if not isinstance(session_id, int) or isinstance(session_id, bool):
            return False
        from managers.character_manager import get_server_character_manager
        return get_server_character_manager().update_recovery.has_pending(session_id)

    async def _recover_pending_character_update(self, request: Message, client_id: str, *, tables_owned=False) -> Message | None:
        if not self._has_pending_character_update():
            return None
        from managers.character_manager import get_server_character_manager
        manager = get_server_character_manager()
        session_id = self._get_session_id(request)
        assert session_id is not None
        try:
            resolved = await run_blocking(manager.update_recovery.resolve, session_id)
        except CharacterUpdateOutcomeUnknown:
            logger.exception('Character outcome lookup is unavailable or ambiguous')
            return self._character_uncertain_response()
        if resolved is None:
            return None
        if resolved.attempt.operation is not None:
            return await self._finish_durable_character_recovery(resolved, request, client_id, tables_owned=tables_owned)
        attempt = resolved.attempt
        if resolved.committed:
            async with AsyncExitStack() as ownership:
                for table_id in sorted(self.table_manager.tables):
                    await ownership.enter_async_context(self.table_manager.table_write_lock(table_id))
                await self._sync_character_stats_to_tokens(
                    session_id, attempt.character_id, attempt.updates,
                    committed_updates=attempt.result['token_updates'], committed_stats=attempt.result['token_stats'],
                )
        manager.update_recovery.complete(resolved)
        if resolved.committed:
            try:
                await self._broadcast_character_event(Message(MessageType.CHARACTER_UPDATE, {
                    'character_id': attempt.character_id, 'updates': attempt.updates,
                    'version': attempt.result['version'], 'source': 'recovery', 'resync_required': True,
                }), session_id, attempt.character_id)
            except Exception:
                logger.exception('Committed character recovery notification failed')
        outcome = {'success': resolved.committed, 'character_id': attempt.character_id, 'resync_required': True}
        if resolved.committed:
            outcome['version'] = attempt.result['version']
        else:
            outcome['error'] = 'Character update did not commit'
            outcome['current_version'] = attempt.before_version
        matching_request = request.message_id == attempt.request_id and self._get_user_id(request, client_id) == attempt.user_id
        payload = request.data if isinstance(request.data, dict) else {}
        matching_payload = (request.type == MessageType.CHARACTER_UPDATE
                            and payload.get('character_id') == attempt.character_id
                            and (payload.get('updates') or payload.get('character_data')) == attempt.updates)
        if attempt.reconciliation_digest is not None:
            matching_payload = (request.type == MessageType.CHARACTER_UPDATE
                and set(payload) == {'character_id', 'stat_reconciliation'}
                and payload.get('character_id') == attempt.character_id
                and payload.get('stat_reconciliation') == {'mode': 'apply', 'expected_digest': attempt.reconciliation_digest})
        # Reply only to the original actor and original message identity. Other
        # viewers receive the separately authorized character event above.
        if attempt.request_id is not None:
            for recipient, info in list(getattr(self.session_manager, 'client_info', {}).items()):
                if info.get('user_id') != attempt.user_id or matching_request and recipient == client_id:
                    continue
                try:
                    await self.send_to_client(Message(MessageType.CHARACTER_UPDATE_RESPONSE, dict(outcome),
                        correlation_id=attempt.request_id, causation_id=attempt.request_id), recipient)
                except Exception:
                    logger.exception('Character recovery receipt delivery failed')
        if matching_request and not matching_payload:
            return Message(MessageType.ERROR, {'code': 'operation_id_conflict',
                'error': 'The recovered request identity belongs to different character updates'})
        return Message(MessageType.CHARACTER_UPDATE_RESPONSE, outcome) if matching_request else None

    async def _character_client_ids(
        self,
        session_id: int,
        character_id: str,
        exclude_client: str | None = None,
    ) -> list[str]:
        client_info = getattr(self.session_manager, 'client_info', None)
        if not isinstance(client_info, dict):
            return []
        from managers.character_manager import get_server_character_manager

        manager = get_server_character_manager()
        candidates = [
            (target_client_id, int(info['user_id']), is_dm(info.get('role')))
            for target_client_id, info in client_info.items()
            if target_client_id != exclude_client and info.get('user_id') is not None
        ]

        def resolve_allowed() -> list[str]:
            return [
                target_client_id
                for target_client_id, user_id, bypass in candidates
                if manager.can_view_character(
                    session_id,
                    character_id,
                    user_id,
                    bypass_owner_check=bypass,
                )
            ]

        return await run_blocking(resolve_allowed)

    async def _broadcast_character_event(
        self,
        message: Message,
        session_id: int,
        character_id: str,
        exclude_client: str | None = None,
        target_clients: list[str] | None = None,
    ) -> None:
        targets = target_clients
        if targets is None:
            targets = await self._character_client_ids(session_id, character_id, exclude_client)
        for target_client_id in targets:
            await self.send_to_client(message, target_client_id)

    async def _draft_client_ids(
        self,
        session_id: int,
        draft_id: str,
        exclude_client: str | None = None,
    ) -> list[str]:
        client_info = getattr(self.session_manager, 'client_info', None)
        if not isinstance(client_info, dict):
            return []
        from managers.character_draft_manager import get_character_draft_manager

        manager = get_character_draft_manager()
        candidates = [
            (target_client_id, int(info['user_id']), is_dm(info.get('role')))
            for target_client_id, info in client_info.items()
            if target_client_id != exclude_client and info.get('user_id') is not None
        ]

        def resolve_allowed() -> list[str]:
            return [
                target_client_id
                for target_client_id, user_id, bypass in candidates
                if manager.can_view_draft(
                    session_id,
                    draft_id,
                    user_id,
                    bypass_owner_check=bypass,
                )
            ]

        return await run_blocking(resolve_allowed)

    async def _broadcast_draft_event(
        self,
        message: Message,
        session_id: int,
        draft_id: str,
        exclude_client: str | None = None,
    ) -> None:
        for target_client_id in await self._draft_client_ids(
            session_id, draft_id, exclude_client
        ):
            await self.send_to_client(message, target_client_id)

    @staticmethod
    def _draft_error(message_type: MessageType, error: str, **extra) -> Message:
        return Message(message_type, {'success': False, 'error': error, **extra})

    async def handle_character_draft_create(self, msg: Message, client_id: str) -> Message:
        from managers.character_draft_manager import get_character_draft_manager

        session_id = self._get_session_id(msg)
        user_id = self._get_user_id(msg, client_id)
        data = msg.data or {}
        if not session_id or user_id is None or not isinstance(data.get('draft_data'), dict):
            return self._draft_error(
                MessageType.CHARACTER_DRAFT_CREATE_RESPONSE,
                'Authenticated session and draft_data are required',
            )
        manager = get_character_draft_manager()
        result = await run_blocking(
            manager.create_draft,
            session_id,
            user_id,
            data['draft_data'],
            data.get('current_step', 0),
        )
        if not result.get('success'):
            return self._draft_error(
                MessageType.CHARACTER_DRAFT_CREATE_RESPONSE, result['error']
            )
        draft = result['draft']
        await self._broadcast_draft_event(
            Message(MessageType.CHARACTER_DRAFT_UPDATED, {
                'operation': 'created', 'draft': draft,
            }),
            session_id,
            draft['draft_id'],
            client_id,
        )
        return Message(MessageType.CHARACTER_DRAFT_CREATE_RESPONSE, {
            'success': True, 'draft': draft,
        })

    async def handle_character_draft_list(self, msg: Message, client_id: str) -> Message:
        from managers.character_draft_manager import get_character_draft_manager

        session_id = self._get_session_id(msg)
        user_id = self._get_user_id(msg, client_id)
        if not session_id or user_id is None:
            return self._draft_error(
                MessageType.CHARACTER_DRAFT_LIST_RESPONSE, 'Authenticated session is required'
            )
        manager = get_character_draft_manager()
        result = await run_blocking(
            manager.list_drafts,
            session_id,
            user_id,
            is_dm(self._get_client_role(client_id)),
        )
        if not result.get('success'):
            return self._draft_error(MessageType.CHARACTER_DRAFT_LIST_RESPONSE, result['error'])
        return Message(MessageType.CHARACTER_DRAFT_LIST_RESPONSE, {
            'success': True, 'drafts': result['drafts'],
        })

    async def handle_character_draft_load(self, msg: Message, client_id: str) -> Message:
        from managers.character_draft_manager import get_character_draft_manager

        session_id = self._get_session_id(msg)
        user_id = self._get_user_id(msg, client_id)
        draft_id = (msg.data or {}).get('draft_id')
        if not session_id or user_id is None or not draft_id:
            return self._draft_error(
                MessageType.CHARACTER_DRAFT_LOAD_RESPONSE, 'draft_id is required'
            )
        manager = get_character_draft_manager()
        result = await run_blocking(
            manager.load_draft,
            session_id,
            str(draft_id),
            user_id,
            is_dm(self._get_client_role(client_id)),
        )
        if not result.get('success'):
            return self._draft_error(MessageType.CHARACTER_DRAFT_LOAD_RESPONSE, result['error'])
        return Message(MessageType.CHARACTER_DRAFT_LOAD_RESPONSE, {
            'success': True, 'draft': result['draft'],
        })

    async def handle_character_draft_update(self, msg: Message, client_id: str) -> Message:
        from managers.character_draft_manager import get_character_draft_manager

        session_id = self._get_session_id(msg)
        user_id = self._get_user_id(msg, client_id)
        data = msg.data or {}
        if (
            not session_id or user_id is None or not data.get('draft_id')
            or not isinstance(data.get('draft_data'), dict)
            or not isinstance(data.get('expected_version'), int)
        ):
            return self._draft_error(
                MessageType.CHARACTER_DRAFT_UPDATE_RESPONSE,
                'draft_id, draft_data, and expected_version are required',
            )
        manager = get_character_draft_manager()
        result = await run_blocking(
            manager.update_draft,
            session_id,
            str(data['draft_id']),
            user_id,
            data['draft_data'],
            data.get('current_step', 0),
            data['expected_version'],
        )
        if not result.get('success'):
            return self._draft_error(
                MessageType.CHARACTER_DRAFT_UPDATE_RESPONSE,
                result['error'],
                current_draft=result.get('current_draft'),
            )
        draft = result['draft']
        await self._broadcast_draft_event(
            Message(MessageType.CHARACTER_DRAFT_UPDATED, {
                'operation': 'updated', 'draft': draft,
            }),
            session_id,
            draft['draft_id'],
            client_id,
        )
        return Message(MessageType.CHARACTER_DRAFT_UPDATE_RESPONSE, {
            'success': True, 'draft': draft,
        })

    async def handle_character_draft_finalize(self, msg: Message, client_id: str) -> Message:
        from managers.character_draft_manager import get_character_draft_manager

        session_id = self._get_session_id(msg)
        user_id = self._get_user_id(msg, client_id)
        data = msg.data or {}
        if (
            not session_id or user_id is None or not data.get('draft_id')
            or not isinstance(data.get('character_data'), dict)
            or not isinstance(data.get('expected_version'), int)
        ):
            return self._draft_error(
                MessageType.CHARACTER_DRAFT_FINALIZE_RESPONSE,
                'draft_id, character_data, and expected_version are required',
            )
        manager = get_character_draft_manager()
        result = await run_blocking(
            manager.finalize_draft,
            session_id,
            str(data['draft_id']),
            user_id,
            data['expected_version'],
            data['character_data'],
        )
        if not result.get('success'):
            return self._draft_error(
                MessageType.CHARACTER_DRAFT_FINALIZE_RESPONSE,
                result['error'],
                current_draft=result.get('current_draft'),
            )
        await self._broadcast_draft_event(
            Message(MessageType.CHARACTER_DRAFT_UPDATED, {
                'operation': 'converted',
                'draft_id': data['draft_id'],
                'character_id': result['character_id'],
            }),
            session_id,
            str(data['draft_id']),
            client_id,
        )
        await self._broadcast_character_event(
            Message(MessageType.CHARACTER_UPDATE, {
                'operation': 'create',
                'character_id': result['character_id'],
                'character_data': result['character_data'],
                'version': result['version'],
            }),
            session_id,
            result['character_id'],
            client_id,
        )
        return Message(MessageType.CHARACTER_DRAFT_FINALIZE_RESPONSE, result)

    async def handle_character_draft_abandon(self, msg: Message, client_id: str) -> Message:
        from managers.character_draft_manager import get_character_draft_manager

        session_id = self._get_session_id(msg)
        user_id = self._get_user_id(msg, client_id)
        data = msg.data or {}
        if (
            not session_id or user_id is None or not data.get('draft_id')
            or not isinstance(data.get('expected_version'), int)
        ):
            return self._draft_error(
                MessageType.CHARACTER_DRAFT_ABANDON_RESPONSE,
                'draft_id and expected_version are required',
            )
        manager = get_character_draft_manager()
        result = await run_blocking(
            manager.abandon_draft,
            session_id,
            str(data['draft_id']),
            user_id,
            data['expected_version'],
        )
        if not result.get('success'):
            return self._draft_error(
                MessageType.CHARACTER_DRAFT_ABANDON_RESPONSE, result['error']
            )
        await self._broadcast_draft_event(
            Message(MessageType.CHARACTER_DRAFT_UPDATED, {
                'operation': 'abandoned', 'draft_id': data['draft_id'],
            }),
            session_id,
            str(data['draft_id']),
            client_id,
        )
        return Message(MessageType.CHARACTER_DRAFT_ABANDON_RESPONSE, result)

    async def handle_character_save_request(self, msg: Message, client_id: str) -> Message:
        """Handle character save request"""
        logger.debug("Character save requested", extra={"event_name": "character.save.requested"})
        if not msg.data:
            return Message(MessageType.CHARACTER_SAVE_RESPONSE, {
                'success': False,
                'error': 'No character data provided'
            })

        character_data = msg.data.get('character_data')
        session_code = self._get_session_code()
        user_id = self._get_user_id(msg, client_id)

        if user_id is None or not session_code:
            return Message(MessageType.CHARACTER_SAVE_RESPONSE, {
                'success': False, 'error': 'Authentication and session context required'
            })
        if not character_data:
            return Message(MessageType.CHARACTER_SAVE_RESPONSE, {
                'success': False,
                'error': 'Character data is required'
            })

        # Get session_id from session_code
        session_id = self._get_session_id(msg)
        if not session_id:
            return Message(MessageType.CHARACTER_SAVE_RESPONSE, {
                'success': False,
                'error': f'Session {session_code} not found'
            })

        result = await self.actions.save_character(session_id, character_data, user_id)

        if result.success:
            resdata = result.data or {}
            character_id_saved = resdata.get('character_id')
            if not isinstance(character_id_saved, str) or not character_id_saved:
                return Message(MessageType.CHARACTER_SAVE_RESPONSE, {
                    'success': False,
                    'error': 'Character save returned an invalid identifier',
                })
            version_saved = resdata.get('version', 1)
            # Broadcast full character data so other clients can update their state
            char_for_broadcast = dict(character_data)
            char_for_broadcast['character_id'] = character_id_saved
            await self._broadcast_character_event(Message(MessageType.CHARACTER_UPDATE, {
                'operation': 'save',
                'character_id': character_id_saved,
                'character_data': char_for_broadcast,
                'version': version_saved,
            }), session_id, character_id_saved, client_id)

            return Message(MessageType.CHARACTER_SAVE_RESPONSE, {
                'success': True,
                'character_id': character_id_saved,
                'version': version_saved,
                'message': result.message
            })
        else:
            return Message(MessageType.CHARACTER_SAVE_RESPONSE, {
                'success': False,
                'error': result.message
            })

    async def handle_character_load_request(self, msg: Message, client_id: str) -> Message:
        """Handle character load request"""
        logger.debug("Character load requested", extra={"event_name": "character.load.requested"})
        if not msg.data:
            return Message(MessageType.CHARACTER_LOAD_RESPONSE, {
                'success': False,
                'error': 'No character ID provided'
            })

        character_id = msg.data.get('character_id')
        session_code = self._get_session_code()
        user_id = self._get_user_id(msg, client_id)

        if user_id is None or not session_code:
            return Message(MessageType.CHARACTER_LOAD_RESPONSE, {
                'success': False, 'error': 'Authentication and session context required'
            })
        if not character_id:
            return Message(MessageType.CHARACTER_LOAD_RESPONSE, {
                'success': False,
                'error': 'Character ID is required'
            })

        # Get session_id from session_code
        session_id = self._get_session_id(msg)
        if not session_id:
            return Message(MessageType.CHARACTER_LOAD_RESPONSE, {
                'success': False,
                'error': f'Session {session_code} not found'
            })

        if msg.data.get('combat_hp_review') is True:
            from managers.character_manager import get_server_character_manager
            try:
                Message.from_dict(msg.to_dict())
                review = await run_blocking(get_server_character_manager().preview_combat_hp,
                    session_id, character_id, user_id)
                return Message(MessageType.CHARACTER_LOAD_RESPONSE,
                    {'success': True, 'character_id': character_id, 'combat_hp_review': review})
            except Exception:
                logger.exception('Combat HP review could not be loaded')
                return Message(MessageType.CHARACTER_LOAD_RESPONSE, {'success': False, 'character_id': character_id,
                    'combat_hp_review': None, 'error': 'Combat HP review unavailable'})

        result = await self.actions.load_character(
            session_id,
            character_id,
            user_id,
            bypass_owner_check=is_dm(self._get_client_role(client_id)),
        )

        if result.success:
            resdata = result.data or {}
            return Message(MessageType.CHARACTER_LOAD_RESPONSE, {
                'success': True,
                'character_data': resdata.get('character_data'),
                'version': resdata.get('version'),
                'message': result.message
            })
        else:
            return Message(MessageType.CHARACTER_LOAD_RESPONSE, {
                'success': False,
                'error': result.message
            })

    async def handle_character_list_request(self, msg: Message, client_id: str) -> Message:
        """Handle character list request"""
        logger.debug("Character list requested", extra={"event_name": "character.list.requested"})
        if not msg.data:
            return Message(MessageType.CHARACTER_LIST_RESPONSE, {
                'success': False,
                'error': 'No session data provided'
            })

        session_code = self._get_session_code()
        user_id = self._get_user_id(msg, client_id)

        if user_id is None or not session_code:
            return Message(MessageType.CHARACTER_LIST_RESPONSE, {
                'success': False, 'error': 'Authentication and session context required'
            })

        # Get session_id from session_code
        session_id = self._get_session_id(msg)
        if not session_id:
            return Message(MessageType.CHARACTER_LIST_RESPONSE, {
                'success': False,
                'error': f'Session {session_code} not found'
            })

        role = self._get_client_role(client_id)
        result = await self.actions.list_characters(
            session_id, user_id, bypass_owner_check=is_dm(role)
        )

        if result.success:
            resdata = result.data or {}
            return Message(MessageType.CHARACTER_LIST_RESPONSE, {
                'success': True,
                'characters': resdata.get('characters', []),
                'session_code': session_code,
                'message': result.message
            })
        else:
            return Message(MessageType.CHARACTER_LIST_RESPONSE, {
                'success': False,
                'error': result.message
            })

    async def handle_character_delete_request(self, msg: Message, client_id: str) -> Message:
        """Handle character delete request"""
        logger.debug("Character delete requested", extra={"event_name": "character.delete.requested"})
        if not msg.data:
            return Message(MessageType.CHARACTER_DELETE_RESPONSE, {
                'success': False,
                'error': 'No character ID provided'
            })

        character_id = msg.data.get('character_id')
        session_code = self._get_session_code()
        user_id = self._get_user_id(msg, client_id)

        if user_id is None or not session_code:
            return Message(MessageType.CHARACTER_DELETE_RESPONSE, {
                'success': False, 'error': 'Authentication and session context required'
            })
        if not character_id:
            return Message(MessageType.CHARACTER_DELETE_RESPONSE, {
                'success': False,
                'error': 'Character ID is required'
            })

        # Get session_id from session_code
        session_id = self._get_session_id(msg)
        if not session_id:
            return Message(MessageType.CHARACTER_DELETE_RESPONSE, {
                'success': False,
                'error': f'Session {session_code} not found'
            })

        target_clients = await self._character_client_ids(
            session_id,
            character_id,
            client_id,
        )
        result = await self.actions.delete_character(
            session_id,
            character_id,
            user_id,
            bypass_owner_check=is_dm(self._get_client_role(client_id)),
        )

        if result.success:
            await self._broadcast_character_event(Message(MessageType.CHARACTER_UPDATE, {
                'operation': 'delete',
                'character_id': character_id,
            }), session_id, character_id, client_id, target_clients)

            return Message(MessageType.CHARACTER_DELETE_RESPONSE, {
                'success': True,
                'character_id': character_id,
                'message': result.message
            })
        else:
            return Message(MessageType.CHARACTER_DELETE_RESPONSE, {
                'success': False,
                'error': result.message
            })

    async def handle_character_update(self, msg: Message, client_id: str) -> Message:
        # A background snapshot must not capture old live token stats between
        # source/projection commit and installation. Lock loaded tables in one
        # stable order; unloaded tables have no live snapshot writer.
        async with AsyncExitStack() as ownership:
            for table_id in sorted(self.table_manager.tables):
                await ownership.enter_async_context(self.table_manager.table_write_lock(table_id))
            return await self._apply_character_update(msg, client_id)

    async def _apply_character_update(self, msg: Message, client_id: str) -> Message:
        """Handle partial character updates (delta) with optimistic version checking"""
        logger.debug("Character update requested", extra={"event_name": "character.update.requested"})
        if not msg.data:
            return Message(MessageType.CHARACTER_UPDATE_RESPONSE, {'success': False, 'error': 'No data provided'})

        character_id = msg.data.get('character_id')
        updates = msg.data.get('updates') or msg.data.get('character_data')
        version = msg.data.get('version')
        user_id = self._get_user_id(msg, client_id) or 0
        session_id = self._get_session_id(msg)

        reconciliation_digest = None
        combat_hp_encounter_id = None
        if 'combat_hp_encounter_id' in msg.data:
            try:
                Message.from_dict(msg.to_dict())
            except ValueError:
                return Message(MessageType.CHARACTER_UPDATE_RESPONSE, {'success': False, 'character_id': character_id,
                    'error': 'Saving combat HP requires an encounter and the reviewed character version'})
            combat_hp_encounter_id = msg.data['combat_hp_encounter_id']
            updates = {}
        if 'stat_reconciliation' in msg.data:
            try:
                Message.from_dict(msg.to_dict())  # Also protect direct handler callers.
                if not isinstance(character_id, str):
                    raise ValueError('character_id is required')
                if not session_id or not is_dm(self._get_client_role(client_id)):
                    raise ValueError('Session DM authority is required for stat reconciliation')
                options = msg.data['stat_reconciliation']
                if options['mode'] == 'dry_run':
                    from managers.character_manager import get_server_character_manager
                    report = await run_blocking(get_server_character_manager().preview_stat_reconciliation,
                        session_id, character_id, user_id)
                    return Message(MessageType.CHARACTER_UPDATE_RESPONSE,
                        {'success': True, 'character_id': character_id, 'report': report})
                reconciliation_digest = options['expected_digest']
                updates = {}
            except ValueError as exc:
                return Message(MessageType.CHARACTER_UPDATE_RESPONSE, {'success': False, 'character_id': character_id, 'error': str(exc)})
            except Exception:
                logger.exception('Stat reconciliation preview failed')
                return Message(MessageType.CHARACTER_UPDATE_RESPONSE, {'success': False, 'character_id': character_id,
                    'error': 'Stat reconciliation preview unavailable'})

        if not character_id or not updates and reconciliation_digest is None and combat_hp_encounter_id is None:
            return Message(MessageType.CHARACTER_UPDATE_RESPONSE, {'success': False, 'error': 'character_id and updates are required'})

        if not session_id:
            return Message(MessageType.CHARACTER_UPDATE_RESPONSE, {'success': False, 'error': 'Session not found'})

        if not isinstance(updates, dict):
            return Message(MessageType.CHARACTER_UPDATE_RESPONSE, {'success': False, 'error': 'Character updates must be an object'})

        # Require specialized update method in ActionsCore (no fallback)
        try:
            if not hasattr(self.actions, 'update_character'):
                return Message(MessageType.CHARACTER_UPDATE_RESPONSE, {'success': False, 'error': 'Server does not support character delta updates'})

            request_scope = character_update_request_id.set(msg.message_id)
            try:
                result = await self.actions.update_character(
                    session_id=session_id, character_id=character_id, updates=updates, user_id=user_id,
                    expected_version=version, bypass_owner_check=is_dm(self._get_client_role(client_id)),
                    **({'stat_reconciliation_digest': reconciliation_digest} if reconciliation_digest is not None else {}),
                    **({'combat_hp_encounter_id': combat_hp_encounter_id} if combat_hp_encounter_id is not None else {}),
                )
            finally:
                character_update_request_id.reset(request_scope)

            result_data = result.data if isinstance(result.data, dict) else {}
            if result_data.get('recovery_required'):
                recovered = await self._recover_pending_character_update(msg, client_id, tables_owned=True)
                return recovered or self._character_uncertain_response(character_id)
            if result.success and result_data.get('operation_id'):
                applied = result_data.get('applied_updates', updates)
                return await self._accept_durable_character_result(msg, client_id, result_data, applied, session_id, user_id)

            if result.success:
                # New managers return projections committed with the source.
                # Compatibility callers without that receipt use the old helper.
                result_data = result.data if isinstance(result.data, dict) else {}
                if reconciliation_digest is not None:
                    updates = dict(result_data['applied_updates'])
                    if not updates:
                        return Message(MessageType.CHARACTER_UPDATE_RESPONSE,
                            {'success': True, 'character_id': character_id, 'version': result_data['version']})
                resync_required = await self._sync_character_stats_to_tokens(
                    session_id, character_id, updates,
                    committed_updates=result_data.get('token_updates'),
                    committed_stats=result_data.get('token_stats'),
                )

                # Broadcast to session that character updated
                returned_version = None
                if isinstance(result.data, dict):
                    returned_version = result.data.get('version')

                broadcast = Message(MessageType.CHARACTER_UPDATE, {
                    'character_id': character_id,
                    'updates': updates,
                    'version': returned_version if returned_version is not None else version
                })
                try:
                    await self._broadcast_character_event(broadcast, session_id, character_id, client_id)
                except Exception:
                    logger.exception("Committed character update notification failed")
                    resync_required = True

                response = {'success': True, 'character_id': character_id, 'message': result.message if hasattr(result, 'message') else 'updated', 'version': returned_version}
                if resync_required:
                    response['resync_required'] = True
                return Message(MessageType.CHARACTER_UPDATE_RESPONSE, response)
            else:
                result_data = result.data if isinstance(result.data, dict) else {}
                return Message(MessageType.CHARACTER_UPDATE_RESPONSE, {
                    'success': False,
                    'error': result.message,
                    'character_id': character_id,
                    'current_version': result_data.get('current_version'),
                    'character_data': result_data.get('character_data'),
                    **{key: result_data[key] for key in ('operation_id', 'not_accepted', 'code') if key in result_data},
                })

        except CharacterUpdateOutcomeUnknown:
            return self._character_uncertain_response(character_id)
        except Exception:
            logger.exception("Character update request failed")
            return Message(
                MessageType.CHARACTER_UPDATE_RESPONSE,
                {"success": False, "error": "Character update failed"},
            )

    async def handle_character_log_request(self, msg: Message, client_id: str) -> Message:
        """Return character action log entries."""
        if not msg.data:
            return Message(MessageType.CHARACTER_LOG_RESPONSE, {'success': False, 'error': 'No data'})
        character_id = msg.data.get('character_id')
        session_id = self._get_session_id(msg)
        user_id = self._get_user_id(msg, client_id) or 0
        if not character_id or not session_id:
            return Message(MessageType.CHARACTER_LOG_RESPONSE, {'success': False, 'error': 'character_id and session required'})
        limit = msg.data.get('limit', 50)
        if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= 100:
            return Message(MessageType.CHARACTER_LOG_RESPONSE, {
                'success': False,
                'error': 'limit must be an integer between 1 and 100',
            })
        result = await self.actions.get_character_log(
            session_id,
            character_id,
            user_id,
            limit,
            bypass_owner_check=is_dm(self._get_client_role(client_id)),
        )
        if result.success:
            return Message(MessageType.CHARACTER_LOG_RESPONSE, {
                'success': True, 'character_id': character_id,
                'logs': result.data.get('logs', [])
            })
        return Message(MessageType.CHARACTER_LOG_RESPONSE, {'success': False, 'error': result.message})

    async def handle_character_roll(self, msg: Message, client_id: str) -> Message:
        """Roll d20 server-side and broadcast result to session."""
        if not msg.data:
            return Message(MessageType.ERROR, {'error': 'No data'})
        session_id = self._get_session_id(msg)
        if not session_id:
            return Message(MessageType.ERROR, {'error': 'No active session'})
        user_id = self._get_user_id(msg, client_id) or 0
        d = msg.data
        # The client names the intent only. Modifier and roll mode are resolved
        # from the authorized canonical character sheet by ActionsCore.
        result = await self.actions.character_roll(
            session_id=session_id, user_id=user_id,
            character_id=d.get('character_id', ''),
            roll_type=d.get('roll_type', 'skill_check'),
            skill=d.get('skill', ''),
            modifier=0,
            advantage=False,
            disadvantage=False,
            bypass_owner_check=is_dm(self._get_client_role(client_id)),
        )
        if not result.success:
            return Message(MessageType.ERROR, {'error': result.message})
        chat_message = result.data.get('chat_message')
        if not isinstance(chat_message, dict):
            return Message(MessageType.ERROR, {'error': 'Persisted roll chat message is missing'})
        roll_data = {
            key: value
            for key, value in result.data.items()
            if key != 'chat_message'
        }
        # CHAT is durable history; CHARACTER_ROLL_RESULT drives live activity UI.
        await self.broadcast_to_session(
            Message(MessageType.CHAT, {'message': chat_message}),
            '',
        )
        await self.broadcast_to_session(
            Message(MessageType.CHARACTER_ROLL_RESULT, roll_data),
            '',
        )
        return Message(MessageType.SUCCESS, {'message': 'Roll completed'})

    async def handle_xp_award(self, msg: Message, client_id: str) -> Message:
        """DM awards XP to a character. Checks for level-up automatically."""
        if not is_dm(self._get_client_role(client_id)):
            return Message(MessageType.XP_AWARD_RESPONSE, {'success': False, 'error': 'Only DMs can award XP'})
        if not msg.data:
            return Message(MessageType.XP_AWARD_RESPONSE, {'success': False, 'error': 'No data provided'})

        session_id = self._get_session_id(msg)
        if not session_id:
            return Message(MessageType.XP_AWARD_RESPONSE, {'success': False, 'error': 'Session not found'})
        try:
            intent = XPAwardIntent.create(session_id, self._get_user_id(msg, client_id) or 0,
                                         msg.message_id, msg.data)
            result = await run_blocking(XPAwardService().execute, intent)
        except OperationRejected as exc:
            return Message(MessageType.XP_AWARD_RESPONSE, {
                'success': False, 'code': exc.code, 'error': str(exc)})
        except OperationOutcomeUnknown:
            return Message(MessageType.XP_AWARD_RESPONSE, {
                'success': False, 'code': 'outcome_unknown', 'outcome': 'unknown',
                'character_id': msg.data.get('character_id'), 'operation_id': msg.message_id,
                'resync_required': True,
                'error': 'XP outcome is unknown. Retry only the original request identity and input.',
            })
        # Replays return original outcome metadata only; never rebroadcast an
        # old character snapshot over later accepted edits.
        if not result.get('replayed'):
            try:
                await self._broadcast_character_event(Message(MessageType.XP_AWARD_RESPONSE, result),
                    session_id, intent.character_id, client_id)
            except Exception:
                logger.exception('XP event publication failed after acceptance')
                result = {**result, 'resync_required': True}
        return Message(MessageType.XP_AWARD_RESPONSE, result)

    async def handle_multiclass_request(self, msg: Message, client_id: str) -> Message:
        from managers.character_manager import get_server_character_manager
        from service.multiclass_service import MulticlassIntent

        data = msg.data if isinstance(msg.data, dict) else {}
        character_id = data.get('character_id')
        session_id, user_id = self._get_session_id(msg), self._get_user_id(msg, client_id)
        if not session_id or user_id is None:
            return Message(MessageType.MULTICLASS_RESPONSE, {'success': False, 'error': 'Session not found'})
        try:
            Message.from_dict(msg.to_dict())
            intent = MulticlassIntent.from_request(session_id, user_id, msg.message_id, data)
        except (ValueError, TypeError) as exc:
            return Message(MessageType.MULTICLASS_RESPONSE, {'success': False, 'character_id': character_id,
                'operation_id': msg.message_id, 'error': str(exc), 'code': 'invalid_payload'})
        manager = get_server_character_manager()
        try:
            async with AsyncExitStack() as ownership:
                for table_id in sorted(self.table_manager.tables):
                    await ownership.enter_async_context(self.table_manager.table_write_lock(table_id))
                result = await run_blocking(manager.multiclass_operations.execute, intent)
                if result.get('recovery_required'):
                    response = await self._recover_pending_character_update(msg, client_id, tables_owned=True)
                elif result.get('success'):
                    response = await self._accept_durable_character_result(msg, client_id, result,
                        result.get('applied_updates', {}), session_id, user_id,
                        message_type=MessageType.MULTICLASS_RESPONSE)
                else:
                    return Message(MessageType.MULTICLASS_RESPONSE, {'success': False, 'character_id': character_id,
                        **{key: result[key] for key in ('operation_id', 'error', 'code', 'not_accepted', 'current_version')
                           if key in result}})
                if response is not None and response.type != MessageType.ERROR:
                    return response
                if response is not None and response.data.get('code') != 'character_outcome_unknown':
                    return response
        except CharacterUpdateOutcomeUnknown:
            pass
        return Message(MessageType.MULTICLASS_RESPONSE, {'success': False, 'character_id': character_id,
            'operation_id': msg.message_id, 'outcome': 'unknown', 'code': 'character_outcome_unknown',
            'resync_required': True, 'error': 'Multiclass outcome is uncertain. Check the original request before retrying.'})

    async def _sync_character_stats_to_tokens(
        self, session_id: int, character_id: str, updates: dict,
        *, committed_updates=None, committed_stats=None,
        strict_install=False, publish=True,
    ):
        """
        Sync character stat changes (HP, max HP, AC) to all tokens linked to this character.
        Called after character updates to keep token stats in sync.
        """
        try:
            nested_stats = (updates.get('data') or {}).get('stats') or {}
            root_stats = updates.get('stats') or {}
            source_stats = {**root_stats, **nested_stats, **updates}
            updated_stats = {}
            if 'hp' in source_stats:
                updated_stats['hp'] = source_stats['hp']
            if 'maxHp' in source_stats:
                updated_stats['max_hp'] = source_stats['maxHp']
            elif 'max_hp' in source_stats:
                updated_stats['max_hp'] = source_stats['max_hp']
            if 'ac' in source_stats:
                updated_stats['ac'] = source_stats['ac']
            if committed_stats is not None:
                updated_stats = committed_stats

            if not updated_stats and not any(update.get('stats') for update in committed_updates or []):
                return  # No stats to sync

            logger.debug(
                "Character stats synchronization started",
                extra={"event_name": "character.stats_sync.started"},
            )

            token_updates = ([TokenStatUpdate(**update) for update in committed_updates]
                             if committed_updates is not None else None)
            if token_updates is None:
                token_updates = await run_blocking(
                    persist_character_token_stats, session_id, character_id, updated_stats,
                )
            events = []
            for token_update in token_updates:
                token_stats = token_update.stats if token_update.stats is not None else updated_stats
                layer = token_update.layer
                table = self.table_manager.tables.get(token_update.table_id)
                if table:
                    entity_id = table.sprite_to_entity.get(token_update.sprite_id)
                    in_memory_entity = table.entities.get(entity_id)
                    if in_memory_entity:
                        layer = in_memory_entity.layer
                        for field, value in token_stats.items():
                            setattr(in_memory_entity, field, value)

                # Unloaded tables retain the transaction's authoritative layer;
                # loaded tokens use their current live layer under session ownership.
                events.append((Message(MessageType.SPRITE_UPDATE, {
                    'sprite_id': token_update.sprite_id,
                    'table_id': token_update.table_id,
                    'updates': token_stats,
                    'operation': 'update',
                    'source': 'character_sync',
                }), layer))
            # Install every committed projection before any transport await.
            # One failed peer notification must not leave later live tokens old.
            resync_required = False
            for event, layer in events:
                if not publish:
                    continue
                try:
                    await self.broadcast_filtered(event, layer, '')
                except Exception:
                    logger.exception("Committed character stat notification failed")
                    resync_required = True

            logger.info(
                "Synchronized character stats to linked tokens",
                extra={
                    "event_name": "character.stats_sync.completed",
                    "token_count": len(token_updates),
                },
            )
            return resync_required

        except Exception:
            logger.exception("Character-to-token synchronization failed")
            if strict_install:
                raise
            return True
