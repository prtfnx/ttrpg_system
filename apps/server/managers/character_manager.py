#!/usr/bin/env python3
"""
Server Character Manager - Session-scoped character storage
Handles character persistence in the database for game sessions
"""

import json
import uuid
from contextlib import nullcontext
from copy import deepcopy
from dataclasses import asdict
from datetime import datetime, timezone
from typing import Any, Dict, Optional

from database.database import SessionLocal
from database.models import (
    CharacterLog,
    CharacterPermission,
    ChatMessage,
    Entity,
    GamePlayer,
    GameSession,
    SessionCharacter,
    User,
)
from service.character_protocol_persistence_service import stage_character_token_stats
from service.character_rules import multiclass_prerequisites
from service.character_schema import CharacterStats, validate_character_document
from service.character_stat_reconciliation import inspect_stat_reconciliation, public_stat_report
from service.character_update_recovery import (
    CharacterUpdateOutcomeUnknown,
    CharacterUpdateRecovery,
    PendingCharacterUpdate,
    character_update_request_id,
)
from service.character_update_service import (
    CharacterUpdateIntent,
    CharacterUpdateService,
    StagedCharacterUpdateRejected,
    character_actor_can_edit,
)
from service.combat_hp_offers import review_combat_hp
from service.multiclass_service import MulticlassService
from sqlalchemy import and_, or_
from utils.logger import setup_logger
from utils.time import utc_now

logger = setup_logger(__name__)
MAX_CHARACTER_BYTES = 512 * 1024


def _linked_stat_patch(updates: dict[str, Any], merged: dict[str, Any]) -> dict[str, object]:
    """Validate projections and reject ambiguous legacy/nested stat values."""
    data = updates.get('data') or {}
    nested = data.get('stats') or {}
    root = updates.get('stats') or {}
    source = {**root, **nested, **updates}
    patch = {key: source[key] for key in ('hp', 'maxHp', 'ac') if key in source}
    if 'maxHp' not in patch and 'max_hp' in source:
        patch['maxHp'] = source['max_hp']
    if 'stats' in data and data['stats'] is None:
        patch = {'hp': None, 'maxHp': None, 'ac': None, **patch}
    if any(isinstance(value, bool) for value in patch.values()):
        raise ValueError('Character token stats must be numbers or null')
    normalized = CharacterStats.model_validate(patch).model_dump(by_alias=True, exclude_unset=True)
    canonical_stats = (merged.get('data') or {}).get('stats') or {}
    canonical = {key: canonical_stats[key] for key in ('hp', 'maxHp', 'ac') if key in canonical_stats}
    # An explicit nested null is meaningful even though Merge Patch removed
    # that key from the resulting document.
    canonical.update({key: nested[key] for key in ('hp', 'maxHp', 'ac') if key in nested})
    canonical = CharacterStats.model_validate(canonical).model_dump(by_alias=True, exclude_unset=True)
    if any(key in canonical and canonical[key] != value for key, value in normalized.items()):
        raise ValueError('Conflicting character stat locations; update data.stats')
    return {('max_hp' if key == 'maxHp' else key): value for key, value in normalized.items()}


def apply_json_merge_patch(target: Any, patch: Any) -> Any:
    """Apply RFC 7396 merge-patch semantics without mutating the inputs."""
    if not isinstance(patch, dict):
        return deepcopy(patch)
    result = deepcopy(target) if isinstance(target, dict) else {}
    for key, value in patch.items():
        if value is None:
            result.pop(key, None)
        else:
            result[key] = apply_json_merge_patch(result.get(key), value)
    return result


_ADVANCEMENT_FIELDS = (
    'class',
    'classes',
    'experience',
    'currentXP',
    'level',
    'pending_level_up',
    'proficiencyBonus',
)


def _advancement_state(document: dict[str, Any]) -> dict[str, Any]:
    data = document.get('data', document)
    if not isinstance(data, dict):
        return {}
    return {field: deepcopy(data.get(field)) for field in _ADVANCEMENT_FIELDS}


def _serialize_character(character: dict) -> str:
    if not isinstance(character, dict):
        raise ValueError("Character payload must be an object")
    name = character.get("name")
    if name is not None and (not isinstance(name, str) or len(name) > 100):
        raise ValueError("Character name must be a string of at most 100 characters")
    serialized = json.dumps(character, separators=(",", ":"))
    if len(serialized.encode("utf-8")) > MAX_CHARACTER_BYTES:
        raise ValueError("Character payload exceeds the 512 KiB limit")
    return serialized


class ServerCharacterManager:
    """Server-side character management with database persistence"""

    def __init__(self):
        logger.info("ServerCharacterManager initialized")
        self.update_recovery = CharacterUpdateRecovery(lambda: SessionLocal())
        self.update_operations = CharacterUpdateService(lambda: SessionLocal(), self.stage_character_update, self.update_recovery)
        self.multiclass_operations = MulticlassService(lambda: SessionLocal(), self.stage_character_update,
            self.update_recovery, self.validate_multiclass)
        # No need to manually create table - SQLAlchemy migrations handle this

    def _settle_failed_update(self, attempt: PendingCharacterUpdate, error: Exception) -> dict[str, Any]:
        self.update_recovery.remember(attempt)
        resolved = self.update_recovery.resolve(attempt.session_id)
        if resolved is None:
            raise CharacterUpdateOutcomeUnknown("Character recovery attempt disappeared")
        # Immediate resolution still runs under caller-owned session/table locks.
        self.update_recovery.complete(resolved)
        if resolved.committed:
            return deepcopy(attempt.result)
        return {'success': False, 'error': f'Character update did not commit: {error}',
                'current_version': attempt.before_version}

    @staticmethod
    def _can_view(db: Any, character: SessionCharacter, user_id: int, bypass: bool = False) -> bool:
        if bypass or int(character.owner_user_id) == int(user_id):
            return True
        return db.query(CharacterPermission.id).filter(
            CharacterPermission.character_id == character.character_id,
            CharacterPermission.session_id == character.session_id,
            CharacterPermission.user_id == user_id,
            CharacterPermission.can_view.is_(True),
        ).first() is not None

    @staticmethod
    def _can_edit(db: Any, character: SessionCharacter, user_id: int, bypass: bool = False) -> bool:
        if bypass or int(character.owner_user_id) == int(user_id):
            return True
        return db.query(CharacterPermission.id).filter(
            CharacterPermission.character_id == character.character_id,
            CharacterPermission.session_id == character.session_id,
            CharacterPermission.user_id == user_id,
            CharacterPermission.can_edit.is_(True),
        ).first() is not None

    @staticmethod
    def _sync_controlled_by(
        db: Any,
        character: SessionCharacter,
        controlled_by: Any,
        granted_by: int,
    ) -> Optional[str]:
        if not isinstance(controlled_by, list):
            return "controlledBy must be an array of session user ids"
        try:
            requested = {int(user_id) for user_id in controlled_by}
        except (TypeError, ValueError):
            return "controlledBy contains an invalid user id"
        requested.discard(int(character.owner_user_id))
        if requested:
            members = {
                row[0]
                for row in db.query(GamePlayer.user_id).filter(
                    GamePlayer.session_id == character.session_id,
                    GamePlayer.user_id.in_(requested),
                ).all()
            }
            if members != requested:
                return "Every character controller must be a member of this session"
        db.query(CharacterPermission).filter(
            CharacterPermission.character_id == character.character_id,
        ).delete(synchronize_session=False)
        for user_id in requested:
            db.add(CharacterPermission(
                character_id=character.character_id,
                session_id=character.session_id,
                user_id=user_id,
                can_view=True,
                can_edit=True,
                can_control=True,
                granted_by=granted_by,
            ))
        return None

    def can_view_character(
        self,
        session_id: int,
        character_id: str,
        user_id: int,
        bypass_owner_check: bool = False,
    ) -> bool:
        with SessionLocal() as db:
            character = db.query(SessionCharacter).filter(
                SessionCharacter.session_id == session_id,
                SessionCharacter.character_id == character_id,
                SessionCharacter.archived_at.is_(None),
            ).first()
            return bool(
                character
                and self._can_view(db, character, user_id, bypass_owner_check)
            )

    def save_character(self, session_id: int, character_data: Dict[str, Any],
                      user_id: int) -> Dict[str, Any]:
        """Save a character to the database"""
        try:
            with SessionLocal() as db:
                # Validate session exists
                session = db.query(GameSession).filter(GameSession.id == session_id).first()
                if not session:
                    return {
                        'success': False,
                        'error': f'Session {session_id} not found'
                    }

                # Generate or use existing character ID (canonical key: 'character_id')
                # Do NOT accept legacy 'id' fallback - callers must use `character_id`.
                character_id = character_data.get('character_id') or str(uuid.uuid4())
                character_data = validate_character_document({
                    **character_data,
                    'character_id': character_id,
                })
                character_name = character_data['name']

                # Serialize character data
                character_json = _serialize_character(character_data)

                # Check if character already exists
                existing = db.query(SessionCharacter).filter(
                    SessionCharacter.character_id == character_id,
                    SessionCharacter.session_id == session_id,
                ).first()

                new_version = 1
                if existing:
                    if existing.archived_at is not None:
                        return {
                            'success': False,
                            'error': 'Character is archived and cannot be overwritten',
                        }
                    # Update existing character (only if owned by user)
                    if str(getattr(existing, 'owner_user_id', '')) != str(user_id):  # type: ignore
                        return {
                            'success': False,
                            'error': f'Permission denied: Character belongs to user {existing.owner_user_id}'
                        }
                    return {
                        'success': False,
                        'error': 'Character already exists; use the versioned update command',
                    }
                else:
                    # Insert new character
                    new_character = SessionCharacter(
                        session_id=session_id,
                        character_id=character_id,
                        character_name=character_name,
                        character_data=character_json,
                        owner_user_id=user_id
                    )
                    db.add(new_character)
                    db.flush()
                    logger.info(f"Created character {character_name} (ID: {character_id})")

                if 'controlledBy' in character_data:
                    permission_error = self._sync_controlled_by(
                        db,
                        existing or new_character,
                        character_data.get('controlledBy'),
                        user_id,
                    )
                    if permission_error:
                        db.rollback()
                        return {'success': False, 'error': permission_error}

                db.commit()

                return {
                    'success': True,
                    'character_id': character_id,
                    'message': f'Character {character_name} saved successfully',
                    'version': new_version
                }

        except ValueError as e:
            return {'success': False, 'error': str(e)}
        except Exception as e:
            logger.error(f"Error saving character: {e}")
            return {
                'success': False,
                'error': f'Database error: {str(e)}'
            }

    def _validate_spell_slots(self, current_json: dict, updates: dict) -> Optional[str]:
        """Return error string if spell slot usage exceeds total, else None."""
        new_data = updates.get('data', {})
        if not new_data:
            return None
        used_map = new_data.get('spellSlotsUsed')
        if not used_map:
            return None
        slot_totals = (current_json.get('data') or {}).get('spellSlots') or {}
        for level_str, used in used_map.items():
            total_entry = slot_totals.get(str(level_str)) or {}
            total = total_entry.get('total', 0) if isinstance(total_entry, dict) else 0
            # Treat missing/zero totals as a hard cap of 0 — you cannot use slots you don't have
            if int(used) > total:
                return f'Cannot use more spell slots than available at level {level_str} (max {total})'
        return None

    def preview_stat_reconciliation(self, session_id: int, character_id: str, user_id: int) -> dict:
        with SessionLocal() as db:
            return public_stat_report(inspect_stat_reconciliation(db, session_id, character_id, user_id))

    def preview_combat_hp(self, session_id: int, character_id: str, user_id: int) -> dict | None:
        with SessionLocal() as db:
            game = db.get(GameSession, session_id)
            source = db.query(SessionCharacter).filter_by(session_id=session_id, character_id=character_id,
                owner_user_id=user_id, archived_at=None).one_or_none()
            if game is None or source is None or not character_actor_can_edit(db, game, source, user_id):
                return None
            return review_combat_hp(db, source, validate_character_document(json.loads(source.character_data)))

    def stage_character_update(self, db, *args, **kwargs) -> dict[str, Any]:
        """Validate and flush under borrowed ownership; caller commits acceptance."""
        result = self.update_character(*args, **kwargs, _transaction=db)
        if not result.get('success'):
            raise StagedCharacterUpdateRejected(result)
        return result

    def update_character(
        self,
        session_id: int,
        character_id: str,
        updates: Dict[str, Any],
        user_id: int,
        expected_version: Optional[int] = None,
        bypass_owner_check: bool = False,
        allow_advancement_updates: bool = False,
        stat_reconciliation_digest: str | None = None,
        combat_hp_encounter_id: str | None = None,
        *, _transaction=None,
    ) -> Dict[str, Any]:
        """Perform a versioned update of a character's JSON data in a single DB transaction.
        Merges JSON if appropriate and enforces optimistic concurrency if expected_version provided.
        bypass_owner_check=True allows DM-initiated updates (e.g. token HP sync).
        """
        attempt = None
        try:
            if self.update_recovery.has_pending(session_id):
                raise CharacterUpdateOutcomeUnknown('Resolve the pending character update first')
            request_id = character_update_request_id.get()
            if _transaction is None and request_id is not None and not allow_advancement_updates:
                try:
                    intent = CharacterUpdateIntent.create(session_id, user_id, request_id, character_id,
                        updates, expected_version, stat_reconciliation_digest, combat_hp_encounter_id)
                except ValueError as exc:
                    return {'success': False, 'error': str(exc), 'code': 'invalid_payload'}
                return self.update_operations.execute(intent)
            if combat_hp_encounter_id is not None:
                return {'success': False, 'error': 'Saving combat HP requires an original request identity'}
            with (SessionLocal() if _transaction is None else nullcontext(_transaction)) as db:
                # Validate session and character presence
                session = db.query(GameSession).filter(GameSession.id == session_id).with_for_update().first()
                if not session:
                    return {'success': False, 'error': f'Session {session_id} not found'}
                if self.update_recovery.has_pending(session_id):
                    raise CharacterUpdateOutcomeUnknown('Resolve the pending character update first')

                existing = db.query(SessionCharacter).filter(
                    SessionCharacter.character_id == character_id,
                    SessionCharacter.session_id == session_id,
                    SessionCharacter.archived_at.is_(None),
                ).with_for_update().first()

                if not existing:
                    return {'success': False, 'error': 'Character not found'}

                is_owner = int(existing.owner_user_id) == int(user_id)
                if not self._can_edit(db, existing, user_id, bypass_owner_check):
                    return {'success': False, 'error': 'Permission denied'}
                if 'controlledBy' in updates and not (is_owner or bypass_owner_check):
                    return {'success': False, 'error': 'Only the owner or a DM can change sharing'}

                # Version check
                current_version = getattr(existing, 'version', 1) or 1
                if expected_version is not None and int(expected_version) != int(current_version):
                    try:
                        current_character = json.loads(str(existing.character_data or '{}'))
                    except (TypeError, json.JSONDecodeError):
                        current_character = None
                    return {
                        'success': False,
                        'error': 'Version conflict',
                        'current_version': current_version,
                        'character_data': current_character,
                    }

                if stat_reconciliation_digest is not None:
                    report = inspect_stat_reconciliation(db, session_id, character_id, user_id, lock_tokens=True)
                    if report['expected_digest'] != stat_reconciliation_digest:
                        raise ValueError('Reconciliation plan changed; request a fresh dry run')
                    if report['status'] == 'blocked':
                        raise ValueError('; '.join(report['blocked_reasons']))
                    if report['status'] == 'clean':
                        return {'success': True, 'character_id': character_id, 'version': current_version,
                                'character_data': json.loads(existing.character_data),
                                'token_updates': [], 'token_stats': {}, 'applied_updates': {}}
                    updates = report['_updates']

                # Merge JSON
                try:
                    char_payload = getattr(existing, 'character_data', None) or '{}'
                    current_json = json.loads(str(char_payload)) if char_payload else {}
                except Exception:
                    current_json = {}

                merged = validate_character_document(
                    apply_json_merge_patch(current_json, updates)
                )
                if (
                    not allow_advancement_updates
                    and _advancement_state(merged) != _advancement_state(current_json)
                ):
                    return {
                        'success': False,
                        'error': 'XP, level, class, and proficiency changes require an advancement command',
                    }
                merged_json = _serialize_character(merged)
                projection_updates = updates
                if stat_reconciliation_digest is not None:
                    stats = (merged.get('data') or {}).get('stats') or {}
                    projection_updates = {'data': {'stats': {field: stats.get(field) for field in ('hp', 'maxHp', 'ac')}}}
                token_stats = _linked_stat_patch(projection_updates, merged)

                # Spell slot validation
                slot_error = self._validate_spell_slots(current_json, updates)
                if slot_error:
                    return {'success': False, 'error': slot_error}

                new_version = int(current_version) + 1

                affected = db.query(SessionCharacter).filter(
                    SessionCharacter.character_id == character_id,
                    SessionCharacter.session_id == session_id,
                    SessionCharacter.version == current_version,
                    SessionCharacter.archived_at.is_(None),
                ).update({
                    SessionCharacter.character_data: merged_json,
                    SessionCharacter.updated_at: utc_now(),
                    SessionCharacter.version: new_version,
                    SessionCharacter.last_modified_by: user_id
                }, synchronize_session=False)

                if affected != 1:
                    if _transaction is None:
                        db.rollback()
                    latest_version = db.query(SessionCharacter.version).filter(
                        SessionCharacter.character_id == character_id,
                        SessionCharacter.session_id == session_id,
                        SessionCharacter.archived_at.is_(None),
                    ).scalar()
                    return {
                        'success': False,
                        'error': 'Version conflict',
                        'current_version': latest_version,
                    }

                if 'controlledBy' in updates:
                    permission_error = self._sync_controlled_by(
                        db,
                        existing,
                        merged.get('controlledBy', []),
                        user_id,
                    )
                    if permission_error:
                        if _transaction is None:
                            db.rollback()
                        return {'success': False, 'error': permission_error}

                # Auto-log key character changes
                if stat_reconciliation_digest is not None:
                    db.add(CharacterLog(character_id=character_id, session_id=session_id, user_id=user_id,
                        action_type='stat_reconciliation', description='Reconciled canonical stats and linked tokens'))
                else:
                    self._detect_and_log(db, character_id, session_id, user_id, current_json, updates)

                token_updates = stage_character_token_stats(db, session_id, character_id, token_stats)

                result = {
                    'success': True,
                    'character_id': character_id,
                    'version': new_version,
                    'character_data': merged,
                    'token_updates': [asdict(update) for update in token_updates],
                    'token_stats': token_stats,
                }
                if stat_reconciliation_digest is not None:
                    result['applied_updates'] = deepcopy(updates)
                if _transaction is None:
                    attempt = PendingCharacterUpdate(
                        session_id, character_id, user_id, character_update_request_id.get(),
                        int(current_version), str(char_payload), merged_json, deepcopy(result), deepcopy(updates),
                        reconciliation_digest=stat_reconciliation_digest,
                    )
                    db.commit()
            return result

        except CharacterUpdateOutcomeUnknown:
            raise
        except ValueError as e:
            if attempt is not None:
                return self._settle_failed_update(attempt, e)
            return {'success': False, 'error': str(e)}

        except Exception as e:
            if _transaction is not None:
                raise
            if attempt is not None:
                return self._settle_failed_update(attempt, e)
            logger.error(f"Error updating character: {e}")
            return {'success': False, 'error': f'Database error: {str(e)}'}

    def load_character(self, session_id: int, character_id: str,
                      user_id: int, bypass_owner_check: bool = False) -> Dict[str, Any]:
        """Load a character from the database"""
        try:
            with SessionLocal() as db:
                # Query character
                character = db.query(SessionCharacter).filter(
                    and_(
                        SessionCharacter.character_id == character_id,
                        SessionCharacter.session_id == session_id,
                        SessionCharacter.archived_at.is_(None),
                    )
                ).first()

                if not character or not self._can_view(
                    db, character, user_id, bypass_owner_check
                ):
                    return {
                        'success': False,
                        'error': f'Character {character_id} not found or access denied'
                    }

                # Deserialize character data
                try:
                    character_data = validate_character_document(
                        json.loads(character.character_data)  # type: ignore
                    )
                except (json.JSONDecodeError, AttributeError) as e:
                    logger.error(f"Error deserializing character data: {e}")
                    return {
                        'success': False,
                        'error': 'Character data corrupted'
                    }

                logger.info(f"Loaded character {character_data.get('name', 'unnamed')} (ID: {character_id})")

                return {
                    'success': True,
                    'character_data': character_data,
                    'version': character.version,
                }

        except Exception as e:
            logger.error(f"Error loading character: {e}")
            return {
                'success': False,
                'error': f'Database error: {str(e)}'
            }

    def list_characters(
        self,
        session_id: int,
        user_id: int,
        bypass_owner_check: bool = False,
    ) -> Dict[str, Any]:
        """List only characters visible under the server sharing policy."""
        try:
            with SessionLocal() as db:
                query = db.query(SessionCharacter).filter(
                    SessionCharacter.session_id == session_id,
                    SessionCharacter.archived_at.is_(None),
                )
                if not bypass_owner_check:
                    query = query.outerjoin(
                        CharacterPermission,
                        and_(
                            CharacterPermission.character_id == SessionCharacter.character_id,
                            CharacterPermission.user_id == user_id,
                            CharacterPermission.can_view.is_(True),
                        ),
                    ).filter(or_(
                        SessionCharacter.owner_user_id == user_id,
                        CharacterPermission.id.is_not(None),
                    ))
                characters = query.order_by(SessionCharacter.updated_at.desc()).all()

                character_list = []
                for char in characters:
                    character_list.append({
                        'character_id': char.character_id,
                        'character_name': char.character_name,
                        'owner_user_id': char.owner_user_id,
                        'character_data': validate_character_document(
                            json.loads(char.character_data)
                        ) if char.character_data else {},
                        'version': char.version,
                        'created_at': char.created_at.isoformat() if char.created_at else None,
                        'updated_at': char.updated_at.isoformat() if char.updated_at else None
                    })

                logger.info(f"Listed {len(character_list)} characters for session {session_id}, user {user_id}")

                return {
                    'success': True,
                    'characters': character_list
                }

        except Exception as e:
            logger.error(f"Error listing characters: {e}")
            return {
                'success': False,
                'error': f'Database error: {str(e)}'
            }

    def delete_character(self, session_id: int, character_id: str,
                        user_id: int, bypass_owner_check: bool = False) -> Dict[str, Any]:
        """Archive a character, unlink its tokens, and preserve its audit log."""
        try:
            with SessionLocal() as db:
                character = db.query(SessionCharacter).filter(
                    and_(
                        SessionCharacter.character_id == character_id,
                        SessionCharacter.session_id == session_id,
                    )
                ).first()

                if not character or not (
                    bypass_owner_check or int(character.owner_user_id) == int(user_id)
                ):
                    return {
                        'success': False,
                        'error': f'Character {character_id} not found or access denied'
                    }

                if character.archived_at is not None:
                    return {
                        'success': True,
                        'archived': True,
                        'already_archived': True,
                        'unlinked_tokens': 0,
                        'message': f'Character {character.character_name} is already archived',
                    }

                character_name = character.character_name
                unlinked_tokens = db.query(Entity).filter(
                    Entity.character_id == character_id,
                ).update(
                    {Entity.character_id: None},
                    synchronize_session=False,
                )
                db.query(CharacterPermission).filter(
                    CharacterPermission.character_id == character_id,
                ).delete(synchronize_session=False)

                archived_at = utc_now()
                character.archived_at = archived_at
                character.archived_by = user_id
                character.last_modified_by = user_id
                character.updated_at = archived_at
                character.version = int(character.version or 1) + 1
                self._log(
                    db,
                    character_id,
                    session_id,
                    user_id,
                    'character_archived',
                    f'Character archived; unlinked {unlinked_tokens} token(s)',
                )
                db.commit()

                logger.info(
                    f"Archived character {character_name} (ID: {character_id}); "
                    f"unlinked {unlinked_tokens} token(s)"
                )

                return {
                    'success': True,
                    'archived': True,
                    'already_archived': False,
                    'unlinked_tokens': unlinked_tokens,
                    'message': f'Character {character_name} archived successfully',
                }

        except Exception as e:
            logger.error(f"Error deleting character: {e}")
            return {
                'success': False,
                'error': f'Database error: {str(e)}'
            }

    # ------------------------------------------------------------------
    # Character log helpers
    # ------------------------------------------------------------------

    def _log(self, db: Any, character_id: str, session_id: int, user_id: int, action_type: str, description: str) -> None:
        """Write a log entry within an existing db session (no commit)."""
        try:
            entry = CharacterLog(
                character_id=character_id,
                session_id=session_id,
                user_id=user_id,
                action_type=action_type,
                description=description,
            )
            db.add(entry)
        except Exception as e:
            logger.error(f"Failed to write character log entry: {e}")

    def log_event(self, character_id: str, session_id: int, user_id: int, action_type: str, description: str) -> None:
        """Public helper for logging outside an existing transaction."""
        try:
            with SessionLocal() as db:
                self._log(db, character_id, session_id, user_id, action_type, description)
                db.commit()
        except Exception as e:
            logger.error(f"log_event failed: {e}")

    def persist_character_roll(
        self,
        character_id: str,
        session_id: int,
        user_id: int,
        roll_data: Dict[str, Any],
        *,
        expected_version: int,
        death_saves: Optional[Dict[str, int]] = None,
        bypass_owner_check: bool = False,
    ) -> Dict[str, Any]:
        """Atomically persist roll state, activity log, and typed public chat."""
        try:
            with SessionLocal() as db:
                character = db.query(SessionCharacter).filter(
                    SessionCharacter.character_id == character_id,
                    SessionCharacter.session_id == session_id,
                    SessionCharacter.archived_at.is_(None),
                ).with_for_update().first()
                if not character or not self._can_view(
                    db, character, user_id, bypass_owner_check
                ):
                    return {'success': False, 'error': 'Character not found or access denied'}
                if int(character.version or 1) != int(expected_version):
                    return {'success': False, 'error': 'Character changed before roll persistence'}

                actor = db.query(User).filter(User.id == user_id).first()
                if not actor:
                    return {'success': False, 'error': 'Roll actor not found'}

                if death_saves is not None:
                    document = validate_character_document(json.loads(character.character_data))
                    inner = document.get('data', document)
                    if not isinstance(inner, dict):
                        return {'success': False, 'error': 'Character data is invalid'}
                    updated_inner = {
                        **inner,
                        'stats': {
                            **(inner.get('stats') or {}),
                            'deathSaves': death_saves,
                        },
                    }
                    if isinstance(document.get('data'), dict):
                        document = {**document, 'data': updated_inner}
                    else:
                        document = updated_inner
                    document = validate_character_document(document)
                    character.character_data = _serialize_character(document)
                    character.updated_at = utc_now()
                    character.last_modified_by = user_id
                    character.version = int(character.version or 1) + 1

                description = str(roll_data.get('description') or 'Character roll')
                self._log(
                    db,
                    character_id,
                    session_id,
                    user_id,
                    'skill_roll',
                    description,
                )

                message_id = str(uuid.uuid4())
                operation_id = f'system.roll.{uuid.uuid4()}'
                timestamp_ms = int(datetime.now(timezone.utc).timestamp() * 1000)
                message_text = f"{character.character_name} — {description}"
                message_payload = {
                    'id': message_id,
                    'client_operation_id': operation_id,
                    'user': 'System',
                    'text': message_text,
                    'timestamp': timestamp_ms,
                    'channel': 'public',
                    'kind': 'system',
                    'system_event': {
                        'schemaVersion': 1,
                        'type': 'character_roll',
                        'actor': {
                            'user_id': user_id,
                            'username': actor.username,
                        },
                        'payload': dict(roll_data),
                    },
                }
                chat_message = ChatMessage(
                    message_id=message_id,
                    client_operation_id=operation_id,
                    session_id=session_id,
                    user_id=user_id,
                    username='System',
                    channel='public',
                    recipient_user_id=None,
                    text=message_text,
                    message_json=json.dumps(message_payload, separators=(",", ":")),
                    system_event_json=json.dumps(message_payload["system_event"], separators=(",", ":")),
                    client_timestamp=float(timestamp_ms),
                )
                db.add(chat_message)
                db.commit()
                db.refresh(chat_message)
                return {
                    'success': True,
                    'chat_message': chat_message.to_dict(),
                    'version': character.version,
                }
        except (TypeError, ValueError, json.JSONDecodeError) as e:
            return {'success': False, 'error': str(e)}
        except Exception as e:
            logger.error(f"persist_character_roll failed: {e}")
            return {'success': False, 'error': 'Roll could not be persisted'}

    def _detect_and_log(self, db: Any, character_id: str, session_id: int, user_id: int,
                        old_json: dict, updates: dict) -> None:
        """Detect what changed in updates vs old_json and write log entries."""
        new_char = updates.get('data', {})
        old_char = old_json.get('data', {})

        # HP change
        new_hp = (new_char.get('stats') or {}).get('hp')
        old_hp = (old_char.get('stats') or {}).get('hp')
        if new_hp is not None and old_hp is not None and new_hp != old_hp:
            delta = int(new_hp) - int(old_hp)
            sign = '+' if delta > 0 else ''
            self._log(db, character_id, session_id, user_id, 'hp_change',
                      f"HP: {old_hp} \u2192 {new_hp} ({sign}{delta})")

        # Spell slot usage
        new_slots = new_char.get('spellSlotsUsed')
        old_slots = old_char.get('spellSlotsUsed', {})
        if new_slots is not None and new_slots != old_slots:
            if not any(new_slots.values()):
                self._log(db, character_id, session_id, user_id, 'long_rest', 'Long rest — spell slots restored')
            else:
                for level, count in new_slots.items():
                    old_count = old_slots.get(str(level), old_slots.get(level, 0))
                    if count > old_count:
                        self._log(db, character_id, session_id, user_id, 'spell_cast',
                                  f"Level {level} slot used ({old_count}\u2192{count})")
                    elif count < old_count:
                        self._log(db, character_id, session_id, user_id, 'slot_recovered',
                                  f"Level {level} slot recovered ({old_count}\u2192{count})")

        # Inventory change (item count differs)
        new_items = new_char.get('equipment', {}).get('items')
        old_items = old_char.get('equipment', {}).get('items')
        if new_items is not None and old_items is not None:
            if len(new_items) > len(old_items):
                added = [i['equipment']['name'] for i in new_items[len(old_items):]]
                self._log(db, character_id, session_id, user_id, 'item_change',
                          f"Added: {', '.join(added)}")
            elif len(new_items) < len(old_items):
                self._log(db, character_id, session_id, user_id, 'item_change',
                          f"Removed {len(old_items) - len(new_items)} item(s)")

    def get_character_logs(
        self,
        character_id: str,
        session_id: int,
        user_id: int,
        limit: int = 50,
        bypass_owner_check: bool = False,
    ) -> Dict[str, Any]:
        """Return recent log entries for a character."""
        try:
            with SessionLocal() as db:
                character = db.query(SessionCharacter).filter(
                    SessionCharacter.character_id == character_id,
                    SessionCharacter.session_id == session_id,
                ).first()
                if not character or not self._can_view(
                    db, character, user_id, bypass_owner_check
                ):
                    return {'success': False, 'error': 'Character not found or access denied'}
                entries = (
                    db.query(CharacterLog)
                    .filter(CharacterLog.character_id == character_id,
                            CharacterLog.session_id == session_id)
                    .order_by(CharacterLog.created_at.desc())
                    .limit(limit)
                    .all()
                )
                return {
                    'success': True,
                    'logs': [
                        {
                            'id': e.id,
                            'action_type': e.action_type,
                            'description': e.description,
                            'created_at': e.created_at.isoformat() if e.created_at else None,
                        }
                        for e in entries
                    ],
                }
        except Exception as e:
            logger.error(f"get_character_logs failed: {e}")
            return {'success': False, 'error': str(e)}

    def get_session_id_from_code(self, session_code: str) -> Optional[int]:
        """Get session ID from session code"""
        try:
            with SessionLocal() as db:
                session = db.query(GameSession).filter(
                    GameSession.session_code == session_code
                ).first()

                if session:
                    return session.id  # type: ignore
                return None

        except Exception as e:
            logger.error(f"Error getting session ID: {e}")
            return None

    def validate_multiclass(self, character_data: dict, new_class: str) -> tuple:
        """Validate D&D 5e multiclass prerequisites. Returns (valid, error_message)."""
        new_class_lower = new_class.lower()
        prereqs = multiclass_prerequisites(new_class_lower)
        if prereqs is None:
            return False, f"Unknown class: {new_class}"

        data = character_data.get('data', character_data)

        # Total level cap
        classes = data.get('classes', [])
        total_level = sum(int(c.get('level', 1)) for c in classes) if classes else int(data.get('level', 1))
        if total_level >= 20:
            return False, "Cannot multiclass: already at maximum level (20)"

        # Already has this class
        if any(c.get('name', '').lower() == new_class_lower for c in classes):
            return False, f"Already has {new_class} class"

        # Ability score prerequisites
        ability_map = {
            'strength': 'str', 'dexterity': 'dex', 'constitution': 'con',
            'intelligence': 'int', 'wisdom': 'wis', 'charisma': 'cha',
        }
        scores = data.get('abilityScores', data.get('ability_scores', {}))
        # Fighter uses OR logic for Strength/Dexterity; other classes use AND logic for listed prerequisites
        if new_class_lower == 'fighter':
            str_val = int((scores.get('strength') or scores.get('str') or {}).get('score', 0) if isinstance(scores.get('strength') or scores.get('str'), dict) else scores.get('strength') or scores.get('str') or 0)
            dex_val = int((scores.get('dexterity') or scores.get('dex') or {}).get('score', 0) if isinstance(scores.get('dexterity') or scores.get('dex'), dict) else scores.get('dexterity') or scores.get('dex') or 0)
            if str_val < 13 and dex_val < 13:
                return False, "Fighter multiclass requires Strength 13 OR Dexterity 13"
            return True, ""

        for ability, minimum in prereqs.items():
            short = ability_map.get(ability, ability[:3])
            raw = scores.get(ability) or scores.get(short)
            score = int(raw.get('score', 0) if isinstance(raw, dict) else raw or 0)
            if score < minimum:
                return False, f"{new_class.capitalize()} multiclass requires {ability.capitalize()} {minimum} (have {score})"

        return True, ""


# Global instance
_server_character_manager = None

def get_server_character_manager() -> ServerCharacterManager:
    """Get the global server character manager instance"""
    global _server_character_manager
    if _server_character_manager is None:
        _server_character_manager = ServerCharacterManager()
    return _server_character_manager
