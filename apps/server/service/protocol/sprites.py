import copy
import json
import math
import time
import uuid
from typing import Any

from core_table.protocol import Message, MessageType
from core_table.shape_geometry import normalize_world_vertices
from service.canvas_persistence_service import (
    count_controlled_sprites,
    load_movement_policy,
    sprite_identity_exists,
)
from service.character_stat_normalization import compendium_npc_document
from service.movement_validator import MovementValidator
from service.sprite_editor_commands import sprite_command_scope
from service.text_sprite import TextSpriteValidationError, encode_text_metadata, text_metadata
from utils.blocking import run_blocking
from utils.logger import setup_logger
from utils.roles import can_interact, get_sprite_limit, get_visible_layers, is_dm

from ._protocol_base import _ProtocolBase

logger = setup_logger(__name__)
_MAX_SPRITE_DIMENSION = 10_000.0
_MAX_TOKEN_STAT = 1_000_000


def _resolve_compendium_token(monster_name: str, monster_type: str) -> dict:
    # Singleton initialization reads mapping files; token lookup may query SQL.
    # Both happen inside the worker, returning only detached asset metadata.
    from core_table.compendiums.token_resolution_service import get_token_service
    return get_token_service().get_token_info(monster_name, monster_type)


def _get_required_table_id(data: dict[str, object]) -> str | None:
    """Return a normalized table ID, or None when the request omitted it."""
    table_id = data.get('table_id')
    if not isinstance(table_id, str) or not table_id.strip():
        return None
    return table_id.strip()


def _finite_number(value: object) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        number = float(value)
    except OverflowError:
        return None
    return number if math.isfinite(number) else None


def _sprite_dimension(value: object) -> float | None:
    number = _finite_number(value)
    if number is None or number <= 0 or number > _MAX_SPRITE_DIMENSION:
        return None
    return number


def _bounded_integer(value: object, minimum: int, maximum: int) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    return value if minimum <= value <= maximum else None


def _bounded_number(value: object, minimum: float, maximum: float) -> float | None:
    number = _finite_number(value)
    if number is None or not minimum <= number <= maximum:
        return None
    return number


def _decode_metadata(value: object) -> object:
    if not isinstance(value, str):
        return value
    try:
        return json.loads(value)
    except (ValueError, RecursionError):
        return None


def _light_metadata(data: object, *, required: bool) -> str | None:
    """Accept complete point-light settings without opening arbitrary sprite metadata for edits."""
    if not isinstance(data, dict) or data.get("isLight") is not True:
        if required:
            raise ValueError("Light sprites require valid light metadata")
        return None
    if data.keys() - {"isLight", "presetName", "color", "intensity", "radius", "radius_units", "isOn"}:
        raise ValueError("Unexpected light metadata fields")
    if "presetName" in data and (not isinstance(data["presetName"], str) or len(data["presetName"]) > 100):
        raise ValueError("Light preset name must be text up to 100 characters")
    if not isinstance(data.get("isOn"), bool):
        raise ValueError("Light isOn must be a boolean")
    color = data.get("color")
    if not isinstance(color, dict) or set(color) != set("rgba"):
        raise ValueError("Light color requires RGBA channels")
    if any(_bounded_number(channel, 0, 1) is None for channel in color.values()):
        raise ValueError("Light color channels must be between 0 and 1")
    if _bounded_number(data.get("intensity"), 0, 2) is None:
        raise ValueError("Light intensity must be between 0 and 2")
    for field, maximum in (("radius", 1_000_000), ("radius_units", _MAX_SPRITE_DIMENSION)):
        if field == "radius_units" and field not in data:
            continue
        if not _bounded_number(data.get(field), 0, maximum):
            raise ValueError(f"Light {field} must be positive and at most {maximum}")
    return json.dumps(data, allow_nan=False)


def _preview_fields(data, client_id):
    now = time.time() * 1000
    preview_id = data.get('preview_id')
    if preview_id is not None:
        ttl = _bounded_integer(data.get('ttl_ms'), 1, 2000)
        sequence = _bounded_integer(data.get('sequence'), 0, 9_007_199_254_740_991)
        if not isinstance(preview_id, str) or not 0 < len(preview_id) <= 128 or ttl is None or sequence is None:
            return None
        # Lifetimes use receiver-relative leases; sender clocks are irrelevant.
        return {'preview_id': preview_id, 'ttl_ms': ttl, 'expires_at': now + ttl,
            'sequence': sequence, 'source_client_id': client_id}
    expires = _finite_number(data.get('expires_at', now + 1500))
    sequence = data.get('sequence')
    if expires is None or not now < expires <= now + 2000:
        return None
    if sequence is not None and _bounded_integer(sequence, 0, 9_007_199_254_740_991) is None:
        return None
    return {'expires_at': expires, 'source_client_id': client_id,
        **({'sequence': sequence} if sequence is not None else {})}


class _SpritesMixin(_ProtocolBase):
    """Handler methods for sprites domain."""

    def _sprite_layer(self, table_id: str | None, sprite_id: str | None) -> str | None:
        """Resolve visibility from session-owned entities, never client fields."""
        if not isinstance(sprite_id, str) or not sprite_id:
            return None
        tables = [self.table_manager.get_table(table_id)] if table_id else self.table_manager.tables.values()
        for table in tables:
            if table is not None:
                entity = table.find_entity_by_sprite_id(sprite_id)
                if entity is not None:
                    return entity.layer
        return None

    async def _broadcast_sprite_event(self, message: Message, client_id: str, *, layer: str | None = None, request: Message | None = None) -> None:
        data = message.data or {}
        table_id = data.get('table_id')
        sprite_id = data.get('sprite_id') or data.get('id')
        if message.type in {MessageType.SPRITE_MOVE, MessageType.SPRITE_SCALE, MessageType.SPRITE_ROTATE, MessageType.SPRITE_UPDATE}:
            table = self.table_manager.get_table(table_id) if isinstance(table_id, str) else None
            entity = table.find_entity_by_sprite_id(sprite_id) if table is not None else None
            if entity is not None and entity.obstacle_type in {'line', 'polygon'}:
                # World geometry is authoritative. Both sender and peers must
                # replace their derived shape, not apply a second local mapper.
                message = Message(MessageType.SPRITE_UPDATE, {'sprite_id': sprite_id, 'table_id': table_id,
                    'operation': 'create', 'sprite_data': {**entity.to_dict(), 'table_id': table_id}})
                await self.send_to_client(message, client_id)
        preview_id = (request.data or {}).get('preview_id') if request is not None else None
        if isinstance(preview_id, str) and 0 < len(preview_id) <= 128:
            message.data.update(preview_id=preview_id, source_client_id=client_id)
        if layer is None:
            layer = self._sprite_layer(data.get('table_id'), data.get('sprite_id') or data.get('id'))
        if layer is not None:
            await self.broadcast_filtered(message, layer, client_id)

    async def _sprite_quota_error(self, session_id: int | None, user_id: int | None, role: str) -> Message | None:
        if is_dm(role):
            return None
        if session_id is None or user_id is None:
            return Message(MessageType.ERROR, {'error': 'Authenticated session membership is required'})
        # Mutating handlers run under the session lock. Loaded tables therefore
        # include accepted creations/deletions even before their next save.
        tables = list(self.table_manager.tables.values())
        accepted = sum(user_id in entity.controlled_by for table in tables for entity in table.entities.values())
        stored = await run_blocking(
            count_controlled_sprites, int(session_id), int(user_id),
            tuple(str(table.table_id) for table in tables),
        )
        limit = get_sprite_limit(role)
        if accepted + stored >= limit:
            return Message(MessageType.ERROR, {'error': f'Sprite limit of {limit} reached for your role'})
        return None

    async def handle_create_sprite(self, msg: Message, client_id: str) -> Message:
        """Handle create sprite request"""
        logger.debug("Sprite create requested", extra={"event_name": "sprite.create.requested"})
        if not msg.data:
            return Message(MessageType.ERROR, {'error': 'No data provided in create sprite request'})
        sprite_data = msg.data.get('sprite_data')
        if not sprite_data:
            return Message(MessageType.ERROR, {'error': 'No sprite data provided'})
        # Normalize sprite_data to a dict to satisfy static checks and ensure .get works
        if not isinstance(sprite_data, dict):
            try:
                if hasattr(sprite_data, 'to_dict'):
                    sprite_data = sprite_data.to_dict() or {}
                else:
                    sprite_data = dict(sprite_data)
            except Exception:
                sprite_data = {}
        table_id = _get_required_table_id(msg.data)
        if table_id is None:
            return Message(MessageType.ERROR, {'error': 'table_id is required'})

        # Get session_id for database persistence
        session_id = self._get_session_id(msg)

        # Extract canonical character link and normalize controlled_by
        try:
            if isinstance(sprite_data, dict):
                # Enforce canonical `character_id` key (do not accept legacy `id`)
                char_id = msg.data.get('character_id') or sprite_data.get('character_id')
                if char_id:
                    sprite_data['character_id'] = str(char_id)

                # Normalize controlled_by if provided as list -> store as JSON string for DB
                cb = sprite_data.get('controlled_by')
                if isinstance(cb, (list, tuple)):
                    sprite_data['controlled_by'] = json.dumps(cb)
        except Exception:
            # ignore normalization errors but do not silently remap legacy keys
            pass

        # Role-based layer access check
        _dm_layers = {'dungeon_master', 'fog_of_war', 'light', 'height', 'obstacles', 'dm_notes'}
        role = self._get_client_role(client_id)
        layer = sprite_data.get('layer', 'tokens') if isinstance(sprite_data, dict) else 'tokens'
        if not can_interact(role):
            return Message(MessageType.ERROR, {'error': 'Insufficient permissions to create sprites'})
        if layer in _dm_layers and not is_dm(role):
            return Message(MessageType.ERROR, {'error': 'Only DMs can create sprites on this layer'})

        light_texture = sprite_data.get('texture_path') == '__LIGHT__'
        metadata = _decode_metadata(sprite_data.get('metadata'))
        try:
            light = _light_metadata(metadata, required=light_texture)
        except ValueError as exc:
            return Message(MessageType.ERROR, {'error': str(exc)})
        if light is not None:
            if layer != 'light' or not light_texture or sprite_data.get('obstacle_type'):
                return Message(MessageType.ERROR, {'error': 'Light settings require a point light on the light layer'})
            sprite_data['metadata'] = light

        if sprite_data.get('obstacle_type') == 'polygon':
            try:
                geometry = sprite_data.get('obstacle_data')
                if geometry is not None and not isinstance(geometry, dict):
                    raise ValueError('Polygon geometry must be an object')
                vertices = normalize_world_vertices(geometry.get('vertices') if geometry is not None
                    else sprite_data.get('polygon_vertices'), minimum=3)
                xs, ys = [point[0] for point in vertices], [point[1] for point in vertices]
                width, height = max(xs) - min(xs), max(ys) - min(ys)
                if _sprite_dimension(width) is None or _sprite_dimension(height) is None:
                    raise ValueError('Polygon bounds must be positive and at most 10000 per axis')
                origin = vertices[0]
                second = next((point for point in vertices if point != origin), origin)
                if not any((second[0] - origin[0]) * (point[1] - origin[1])
                    != (second[1] - origin[1]) * (point[0] - origin[0]) for point in vertices):
                    raise ValueError('Polygon vertices must not all be collinear')
                for field, expected in (('scale_x', 1), ('scale_y', 1), ('rotation', 0)):
                    if field in sprite_data and _finite_number(sprite_data[field]) != expected:
                        raise ValueError('New polygon geometry must use identity transforms')
                name = sprite_data.get('name', sprite_data.get('label', 'Polygon Obstacle'))
                if not isinstance(name, str) or len(name) > 100:
                    raise ValueError('Polygon name must be text up to 100 characters')
                sprite_data = {**sprite_data, 'obstacle_data': {'vertices': vertices}, 'name': name,
                    'x': min(xs), 'y': min(ys), 'width': max(width, 1), 'height': max(height, 1)}
                # Canonical geometry wins over stale duplicate legacy fields.
                for field in ('polygon_vertices', 'position', 'coord_x', 'coord_y'):
                    sprite_data.pop(field, None)
            except ValueError as exc:
                return Message(MessageType.ERROR, {'error': str(exc)})

        provided_id = sprite_data.get('sprite_id')
        try:
            text = text_metadata(metadata)
        except TextSpriteValidationError as exc:
            return Message(MessageType.ERROR, {'error': str(exc)})
        if text is None and sprite_data.get('texture_path') == '__TEXT__':
            return Message(MessageType.ERROR, {'error': 'Text sprites require valid text metadata'})
        if text is not None:
            if layer not in {'map', 'tokens', 'dungeon_master'} or sprite_data.get('obstacle_type'):
                return Message(MessageType.ERROR, {'error': 'Text sprites require a map, tokens, or DM layer without obstacle geometry'})
            for field in ('width', 'height'):
                dimension = _sprite_dimension(sprite_data.get(field))
                if dimension is None or dimension > 4096:
                    return Message(MessageType.ERROR, {'error': 'Text sprite dimensions must be between 0 and 4096'})
            if any(_bounded_number(sprite_data.get(field), -1_000_000, 1_000_000) is None for field in ('x', 'y')):
                return Message(MessageType.ERROR, {'error': 'Text sprite position must be finite and bounded'})
            text['text_revision'] = 1
            sprite_data['metadata'] = encode_text_metadata(text)
            sprite_data['texture_path'] = '__TEXT__'
            sprite_data['asset_id'] = None
            sprite_data['asset_xxhash'] = None
            sprite_data['texture_id'] = None
        if provided_id is not None:
            if not isinstance(provided_id, str) or not provided_id.strip() or len(provided_id) > 36:
                return Message(MessageType.ERROR, {'error': 'Invalid sprite ID'})
            if await run_blocking(sprite_identity_exists, provided_id):
                return Message(MessageType.ERROR, {'error': 'Sprite ID already exists'})

        # Get user identity for ownership and limit enforcement
        user_id = self._get_user_id(msg, client_id)

        quota_error = await self._sprite_quota_error(session_id, user_id, role)
        if quota_error is not None:
            return quota_error

        # Set controlled_by based on who is creating the sprite
        if isinstance(sprite_data, dict):
            if is_dm(role):
                # DM sprites are DM-owned; players cannot control them
                sprite_data['controlled_by'] = json.dumps([])
            elif user_id is not None:
                # Player-placed sprite: creator is the only non-DM controller
                sprite_data['controlled_by'] = json.dumps([user_id])

        result = await self.actions.create_sprite(table_id=table_id, sprite_data=sprite_data, session_id=session_id)
        logger.debug(
            "Sprite create completed",
            extra={"event_name": "sprite.create.completed", "outcome": "success" if result.success else "failure"},
        )
        # Safely extract result data
        result_data = result.data or {}
        if not result.success or not result_data or result_data.get('sprite_data') is None:
            return Message(MessageType.ERROR, {'error': 'Failed to create sprite'})
        else:
            # Include both sprite_id and the full sprite_data for client WASM engine
            sprite_data = result_data.get('sprite_data') or {}
            if not isinstance(sprite_data, dict) and hasattr(sprite_data, 'to_dict'):
                try:
                    sprite_data = sprite_data.to_dict() or {}
                except Exception:
                    sprite_data = {}
            # Embed the authoritative table ID for the WASM renderer.
            if isinstance(sprite_data, dict):
                sprite_data['table_id'] = table_id
            response_data = {
                'sprite_id': sprite_data.get('sprite_id') if isinstance(sprite_data, dict) else None,
                'sprite_data': sprite_data
            }

            # Broadcast sprite creation only to clients who can see this layer
            update_message = Message(MessageType.SPRITE_UPDATE, {
                'sprite_id': sprite_data.get('sprite_id'),
                'operation': 'create',
                'sprite_data': sprite_data,
                'table_id': table_id
            })
            await self.broadcast_filtered(update_message, layer, client_id)

            return Message(MessageType.SPRITE_RESPONSE, response_data)

    async def handle_delete_sprite(self, msg: Message, client_id: str) -> Message:
        """Handle delete sprite request"""
        logger.debug("Sprite delete requested", extra={"event_name": "sprite.delete.requested"})
        if not is_dm(self._get_client_role(client_id)):
            return Message(MessageType.ERROR, {'error': 'Only DMs can delete sprites'})
        if not msg.data:
            return Message(MessageType.ERROR, {'error': 'No data provided in delete sprite request'})

        table_id = _get_required_table_id(msg.data)
        if table_id is None:
            return Message(MessageType.ERROR, {'error': 'table_id is required'})
        sprite_id = msg.data.get('sprite_id')

        if not sprite_id:
            return Message(MessageType.ERROR, {'error': 'Sprite ID is required'})

        # Get session_id for database persistence
        session_id = self._get_session_id(msg)

        layer = self._sprite_layer(table_id, sprite_id)
        result = await self.actions.delete_sprite(table_id=table_id, sprite_id=sprite_id, session_id=session_id)
        if result.success:
            # Broadcast sprite deletion to all other clients in the session
            remove_message = Message(MessageType.SPRITE_REMOVE, {
                'sprite_id': sprite_id,
                'operation': 'remove',
                'table_id': table_id
            })
            await self._broadcast_sprite_event(remove_message, client_id, layer=layer)

            return Message(MessageType.SPRITE_RESPONSE, {
                'sprite_id': sprite_id,
                'table_id': table_id,
                'operation': 'remove',
                'success': True
            })
        else:
            return Message(MessageType.ERROR, {'error': f'Failed to delete sprite: {result.message}'})

    async def handle_move_sprite(self, msg: Message, client_id: str) -> Message:
        """Handle move sprite request"""
        logger.debug("Sprite move requested", extra={"event_name": "sprite.move.requested"})
        if not msg.data:
            return Message(MessageType.ERROR, {'error': 'No data provided in move sprite request'})

        table_id = _get_required_table_id(msg.data)
        if table_id is None:
            return Message(MessageType.ERROR, {'error': 'table_id is required'})
        sprite_id = msg.data.get('sprite_id')
        from_pos = msg.data.get('from')
        to_pos = msg.data.get('to')
        action_id = msg.data.get('action_id')  # For confirmation tracking

        if not sprite_id or not from_pos or not to_pos:
            return Message(MessageType.ERROR, {'error': 'Sprite ID, from position, and to position are required'})

        # Role and ownership check
        role = self._get_client_role(client_id)
        if not can_interact(role):
            return Message(MessageType.ERROR, {'error': 'Spectators cannot move sprites'})
        if not is_dm(role):
            user_id_check = self._get_user_id(msg, client_id)
            if not await self._can_control_sprite(table_id, sprite_id, user_id_check):
                return Message(MessageType.ERROR, {'error': 'You do not control this sprite'})

        from service.combat_engine import CombatEngine

        combat_state = CombatEngine.get_state(self._get_session_code())
        is_combat_token = combat_state is not None and any(
            str(combatant.entity_id) == str(sprite_id)
            for combatant in combat_state.combatants
        )
        table_edit_override = is_dm(role) and msg.data.get('table_edit_override') is True
        if is_combat_token and not (is_dm(role) and table_edit_override):
            return Message(MessageType.ACTION_REJECTED, {
                'reason': 'Combat token movement requires combat_command',
                'sprite_id': sprite_id,
                **({'action_id': action_id} if action_id else {}),
            })

        # Movement validation (server-authoritative)
        table = self.table_manager.tables_id.get(table_id) or self.table_manager.tables.get(table_id)
        entity = table.find_entity_by_sprite_id(sprite_id) if table is not None else None
        if entity is not None:
            # Pipelined clients may still name an older confirmed origin.
            # Validate paths and movement costs from authoritative current state.
            from_pos = {'x': entity.position[0], 'y': entity.position[1]}
        allow_out_of_bounds = False
        if table is not None:
            try:
                from core_table.session_rules import SessionRules
                session_code = self._get_session_code()
                rules = None
                game_mode = 'free_roam'
                if session_code:
                    cached = self._rules_cache.get(session_code)
                    if cached:
                        rules, game_mode = cached
                    else:
                        rules, game_mode = await run_blocking(
                            load_movement_policy,
                            session_code,
                        )
                        if rules is not None:
                            self._rules_cache[session_code] = (rules, game_mode)

                if rules is None:
                    rules = SessionRules.defaults(session_code or 'default')
                if session_code:
                    self._rules_cache[session_code] = (rules, game_mode)

                # Normalise positions to pixel tuples
                def to_tuple(pos):
                    if isinstance(pos, dict):
                        return (float(pos.get('x', 0)), float(pos.get('y', 0)))
                    return (float(pos[0]), float(pos[1]))

                allow_out_of_bounds = rules.allows_out_of_bounds(is_dm=is_dm(role))
                validator = MovementValidator(rules, is_dm=is_dm(role))
                if table_edit_override:
                    validator.rules = copy.copy(rules)
                    validator.rules.movement_mode = 'free'
                    validator.rules.walls_block_movement = False
                    validator.rules.obstacles_block_movement = False
                combatant = None
                tier = getattr(rules, 'server_validation_tier', 'lightweight')

                if tier != 'full':
                    mv_result = validator.validate_lightweight(
                        entity_id=sprite_id,
                        from_pos=to_tuple(from_pos),
                        to_pos=to_tuple(to_pos),
                        table=table,
                        combatant=combatant,
                        client_path=msg.data.get('path'),
                    )
                else:
                    mv_result = validator.validate(
                        entity_id=sprite_id,
                        from_pos=to_tuple(from_pos),
                        to_pos=to_tuple(to_pos),
                        table=table,
                        combatant=combatant,
                        client_path=msg.data.get('path'),
                    )

                if mv_result is not None and not mv_result.valid:
                    reject = {'reason': mv_result.reason, 'sprite_id': sprite_id}
                    if action_id:
                        reject['action_id'] = action_id
                    return Message(MessageType.ACTION_REJECTED, reject)

            except Exception:
                logger.exception("Movement validation failed")
                reject = {'reason': 'Movement validation failed', 'sprite_id': sprite_id}
                if action_id:
                    reject['action_id'] = action_id
                return Message(MessageType.ACTION_REJECTED, reject)

        # Get session_id for database persistence
        session_id = self._get_session_id(msg)

        # Use the existing move_sprite method from actions
        result = await self.actions.move_sprite(
            table_id=table_id,
            sprite_id=sprite_id,
            old_position=from_pos,
            new_position=to_pos,
            session_id=session_id,
            allow_out_of_bounds=allow_out_of_bounds,
        )

        if result.success:
            accepted = result.data or {}
            response_data = {
                'sprite_id': sprite_id,
                'table_id': table_id,
                'operation': 'move',
                'to': {'x': accepted.get('x'), 'y': accepted.get('y')},
                'success': True
            }
            # Include action_id for confirmation if provided
            if action_id:
                response_data['action_id'] = action_id

            # Broadcast sprite move to all other clients in the session
            move_message = Message(MessageType.SPRITE_MOVE, {
                'sprite_id': sprite_id,
                'x': accepted.get('x'),
                'y': accepted.get('y'),
                'table_id': table_id
            })
            await self._broadcast_sprite_event(move_message, client_id, request=msg)

            return Message(MessageType.SPRITE_RESPONSE, response_data)
        else:
            error_data = {'error': f'Failed to move sprite: {result.message}'}
            if action_id:
                error_data['action_id'] = action_id
            return Message(MessageType.ERROR, error_data)

    async def handle_scale_sprite(self, msg: Message, client_id: str) -> Message:
        """Handle scale sprite request"""
        logger.debug("Sprite scale requested", extra={"event_name": "sprite.scale.requested"})
        if not msg.data:
            return Message(MessageType.ERROR, {'error': 'No data provided in scale sprite request'})

        table_id = _get_required_table_id(msg.data)
        if table_id is None:
            return Message(MessageType.ERROR, {'error': 'table_id is required'})
        sprite_id = msg.data.get('sprite_id')
        width = _sprite_dimension(msg.data.get('width'))
        height = _sprite_dimension(msg.data.get('height'))
        action_id = msg.data.get('action_id')

        if not sprite_id:
            return Message(MessageType.ERROR, {'error': 'Sprite ID is required'})
        if width is None or height is None:
            return Message(MessageType.ERROR, {
                'error': 'Sprite width and height must be finite numbers between 0 and 10000'
            })
        role = self._get_client_role(client_id)
        if not can_interact(role):
            return Message(MessageType.ERROR, {'error': 'Spectators cannot modify sprites'})
        if not is_dm(role):
            if not await self._can_control_sprite(table_id, sprite_id, self._get_user_id(msg, client_id)):
                return Message(MessageType.ERROR, {'error': 'You do not control this sprite'})
        session_id = self._get_session_id(msg)
        result = await self.actions.update_sprite(table_id, sprite_id, session_id=session_id, width=width, height=height)

        if result.success:
            response_data = {
                'sprite_id': sprite_id,
                'table_id': table_id,
                'operation': 'resize',
                'width': width,
                'height': height,
                'success': True
            }
            if action_id:
                response_data['action_id'] = action_id

            await self._broadcast_sprite_event(
                Message(MessageType.SPRITE_SCALE, {'sprite_id': sprite_id, 'width': width, 'height': height, 'table_id': table_id}),
                client_id, request=msg
            )
            return Message(MessageType.SPRITE_RESPONSE, response_data)
        else:
            error_data = {'error': f'Failed to resize sprite: {result.message}'}
            if action_id:
                error_data['action_id'] = action_id
            return Message(MessageType.ERROR, error_data)

    async def handle_rotate_sprite(self, msg: Message, client_id: str) -> Message:
        """Handle rotate sprite request"""
        logger.debug("Sprite rotation requested", extra={"event_name": "sprite.rotate.requested"})
        if not msg.data:
            return Message(MessageType.ERROR, {'error': 'No data provided in rotate sprite request'})

        table_id = _get_required_table_id(msg.data)
        if table_id is None:
            return Message(MessageType.ERROR, {'error': 'table_id is required'})
        sprite_id = msg.data.get('sprite_id')
        rotation = _finite_number(msg.data.get('rotation'))
        action_id = msg.data.get('action_id')  # For confirmation tracking

        if not sprite_id:
            return Message(MessageType.ERROR, {'error': 'Sprite ID is required'})
        if rotation is None:
            return Message(MessageType.ERROR, {'error': 'Sprite rotation must be a finite number'})
        role = self._get_client_role(client_id)
        if not can_interact(role):
            return Message(MessageType.ERROR, {'error': 'Spectators cannot modify sprites'})
        if not is_dm(role):
            if not await self._can_control_sprite(table_id, sprite_id, self._get_user_id(msg, client_id)):
                return Message(MessageType.ERROR, {'error': 'You do not control this sprite'})
        session_id = self._get_session_id(msg)
        result = await self.actions.rotate_sprite(
            table_id=table_id,
            sprite_id=sprite_id,
            angle=rotation,
            session_id=session_id
        )
        if result.success:
            response_data = {
                'sprite_id': sprite_id,
                'table_id': table_id,
                'operation': 'rotate',
                'rotation': rotation,
                'success': True
            }
            # Include action_id for confirmation if provided
            if action_id:
                response_data['action_id'] = action_id

            await self._broadcast_sprite_event(
                Message(MessageType.SPRITE_ROTATE, {
                    'sprite_id': sprite_id,
                    'rotation': rotation,
                    'table_id': table_id
                }),
                client_id, request=msg
            )

            return Message(MessageType.SPRITE_RESPONSE, response_data)
        else:
            error_data = {'error': f'Failed to rotate sprite: {result.message}'}
            if action_id:
                error_data['action_id'] = action_id
            return Message(MessageType.ERROR, error_data)

    async def handle_sprite_drag_preview(self, msg: Message, client_id: str) -> None:
        """Broadcast live drag position — no DB write, no confirmation."""
        data = msg.data
        if not data:
            return
        sprite_id = data.get('id') or data.get('sprite_id')
        x, y = _finite_number(data.get('x')), _finite_number(data.get('y'))
        if not sprite_id or x is None or y is None:
            return
        table_id = _get_required_table_id(data)
        if table_id is None:
            return
        role = self._get_client_role(client_id)
        if not is_dm(role):
            user_id = self._get_user_id(msg, client_id)
            if not await self._can_control_sprite(table_id, sprite_id, user_id):
                return  # silently drop — player doesn't own this sprite
        preview = _preview_fields(data, client_id)
        if preview is None:
            return
        await self._broadcast_sprite_event(
            Message(MessageType.SPRITE_DRAG_PREVIEW, {'id': sprite_id, 'x': x, 'y': y, 'table_id': table_id, **preview}),
            client_id
        )

    async def handle_sprite_resize_preview(self, msg: Message, client_id: str) -> None:
        """Broadcast live resize preview — no DB write, no confirmation."""
        data = msg.data
        if not data:
            return
        sprite_id = data.get('id') or data.get('sprite_id')
        width = _sprite_dimension(data.get('width'))
        height = _sprite_dimension(data.get('height'))
        if not sprite_id or width is None or height is None:
            return
        table_id = _get_required_table_id(data)
        if table_id is None:
            return
        role = self._get_client_role(client_id)
        if not is_dm(role):
            user_id = self._get_user_id(msg, client_id)
            if not await self._can_control_sprite(table_id, sprite_id, user_id):
                return
        preview = _preview_fields(data, client_id)
        if preview is None:
            return
        await self._broadcast_sprite_event(
            Message(MessageType.SPRITE_RESIZE_PREVIEW, {'id': sprite_id, 'width': width, 'height': height, 'table_id': table_id, **preview}),
            client_id
        )

    async def handle_sprite_rotate_preview(self, msg: Message, client_id: str) -> None:
        """Broadcast live rotate preview — no DB write, no confirmation."""
        data = msg.data
        if not data:
            return
        sprite_id = data.get('id') or data.get('sprite_id')
        rotation = _finite_number(data.get('rotation'))
        if not sprite_id or rotation is None:
            return
        table_id = _get_required_table_id(data)
        if table_id is None:
            return
        role = self._get_client_role(client_id)
        if not is_dm(role):
            user_id = self._get_user_id(msg, client_id)
            if not await self._can_control_sprite(table_id, sprite_id, user_id):
                return
        preview = _preview_fields(data, client_id)
        if preview is None:
            return
        await self._broadcast_sprite_event(
            Message(MessageType.SPRITE_ROTATE_PREVIEW, {'id': sprite_id, 'rotation': rotation, 'table_id': table_id, **preview}),
            client_id
        )

    async def handle_sprite_update(self, msg: Message, client_id: str) -> Message:
        """Handle sprite update message with character binding and token stats support"""
        logger.info("Sprite update requested", extra={"event_name": "sprite.update.requested"})
        if not msg.data:
            logger.error(f"No data provided in sprite update from {client_id}")
            return Message(MessageType.ERROR, {'error': 'No data provided in sprite update'})

        if msg.data.get('type') and isinstance(msg.data.get('data'), dict):
            return Message(MessageType.ERROR, {
                'error': 'Nested sprite operations are no longer supported; use dedicated sprite messages',
            })

        update_data = msg.data

        # Extract sprite_id and table_id for permission checks
        sprite_id = update_data.get('sprite_id') or msg.data.get('sprite_id')
        table_id = _get_required_table_id(update_data)
        if table_id is None:
            return Message(MessageType.ERROR, {'error': 'table_id is required'})

        if not sprite_id:
            return Message(MessageType.ERROR, {'error': 'Missing sprite_id'})

        # Permission validation — DMs can always update any sprite
        role = self._get_client_role(client_id)
        user_id = self._get_user_id(msg, client_id)
        if not can_interact(role):
            return Message(MessageType.ERROR, {'error': 'Spectators cannot modify sprites'})
        if not is_dm(role) and not await self._can_control_sprite(table_id, sprite_id, user_id):
            logger.warning(f"User {user_id} attempted to update sprite {sprite_id} without permission")
            return Message(MessageType.ERROR, {'error': 'Permission denied: you cannot control this sprite'})

        # Extract character binding updates
        updates: dict[str, Any] = {}
        text = None
        entity = None
        if 'metadata' in update_data:
            table = self.table_manager.get_table(table_id)
            entity = table.find_entity_by_sprite_id(sprite_id) if table is not None else None
            is_light = entity is not None and entity.texture_path == '__LIGHT__' and entity.layer == 'light'
            try:
                metadata = _decode_metadata(update_data['metadata'])
                light = _light_metadata(metadata, required=is_light)
                text = text_metadata(metadata)
            except ValueError as exc:
                return Message(MessageType.ERROR, {'error': str(exc)})
            if light is not None:
                if not is_light or not is_dm(role):
                    return Message(MessageType.ERROR, {'error': 'Only DMs can edit existing point lights'})
                updates['metadata'] = light
        if text is not None:
            if entity is None:
                return Message(MessageType.ERROR, {'error': 'Text sprite not found'})
            try:
                previous = text_metadata(entity.metadata, required=True)
            except TextSpriteValidationError:
                return Message(MessageType.ERROR, {'error': 'Only existing text sprites can be edited as text'})
            if entity.layer not in {'map', 'tokens', 'dungeon_master'} or entity.obstacle_type:
                return Message(MessageType.ERROR, {'error': 'This sprite cannot contain text'})
            revision = previous.get('text_revision', 1)
            expected = update_data.get('expected_text_revision')
            if _bounded_integer(expected, 1, 2_147_483_646) != revision:
                return Message(MessageType.ERROR, {'error': 'Text changed since this editor opened. Reload the saved text before editing again.',
                    'code': 'text_version_conflict', 'sprite_id': sprite_id, 'table_id': table_id,
                    'current_text_revision': revision})
            text['text_revision'] = revision + 1
            updates['metadata'] = encode_text_metadata(text)
            for field in ('width', 'height'):
                dimension = _sprite_dimension(update_data.get(field))
                if dimension is None or dimension > 4096:
                    return Message(MessageType.ERROR, {'error': 'Text sprite dimensions must be between 0 and 4096'})
                updates[field] = dimension
        if 'character_id' in update_data:
            character_id = update_data['character_id']
            if character_id is not None and (
                not isinstance(character_id, str)
                or not character_id.strip()
                or len(character_id) > 64
            ):
                return Message(MessageType.ERROR, {'error': 'character_id must be null or non-empty text up to 64 characters'})
            updates['character_id'] = character_id.strip() if isinstance(character_id, str) else None
        if 'controlled_by' in update_data:
            if not is_dm(role):
                logger.warning(f"Non-DM user {user_id} tried to change controlled_by — ignored")
            else:
                cb = update_data['controlled_by']
                # Normalize to list of ints for the in-memory entity
                if isinstance(cb, str):
                    try:
                        cb = json.loads(cb)
                    except (TypeError, ValueError):
                        return Message(MessageType.ERROR, {'error': 'controlled_by must be a list of positive user IDs'})
                if not isinstance(cb, list) or len(cb) > 100:
                    return Message(MessageType.ERROR, {'error': 'controlled_by must be a list of up to 100 positive user IDs'})
                controllers = []
                for controller_id in cb:
                    parsed_id = _bounded_integer(controller_id, 1, 2_147_483_647)
                    if parsed_id is None:
                        return Message(MessageType.ERROR, {'error': 'controlled_by must contain positive integer user IDs'})
                    if parsed_id not in controllers:
                        controllers.append(parsed_id)
                updates['controlled_by'] = controllers

        # Extract token stat updates
        value: int | float | None
        for field, maximum in (('hp', _MAX_TOKEN_STAT), ('max_hp', _MAX_TOKEN_STAT), ('ac', 100)):
            if field in update_data:
                value = _bounded_integer(update_data[field], 0, maximum)
                if value is None:
                    return Message(MessageType.ERROR, {'error': f'{field} must be a whole number between 0 and {maximum}'})
                updates[field] = value
        if 'aura_radius' in update_data:
            value = _bounded_number(update_data['aura_radius'], 0, _MAX_SPRITE_DIMENSION)
            if value is None:
                return Message(MessageType.ERROR, {'error': 'aura_radius must be a finite number between 0 and 10000'})
            updates['aura_radius'] = value
        if 'aura_color' in update_data:
            aura_color = update_data['aura_color']
            if not isinstance(aura_color, str) or len(aura_color) > 32:
                return Message(MessageType.ERROR, {'error': 'aura_color must be text up to 32 characters'})
            updates['aura_color'] = aura_color
        if 'aura_radius_units' in update_data:
            value = _bounded_number(update_data['aura_radius_units'], 0, _MAX_SPRITE_DIMENSION)
            if value is None:
                return Message(MessageType.ERROR, {'error': 'aura_radius_units must be a finite number between 0 and 10000'})
            updates['aura_radius_units'] = value
        for field in ('scale_x', 'scale_y'):
            if field in update_data:
                value = _sprite_dimension(update_data[field])
                if value is None:
                    return Message(MessageType.ERROR, {'error': f'{field} must be a finite number between 0 and 10000'})
                updates[field] = value
        # Vision fields (DM-settable per token)
        for field in ('vision_radius', 'darkvision_radius', 'vision_radius_units', 'darkvision_radius_units'):
            if field in update_data and is_dm(role):
                value = _bounded_number(update_data[field], 0, _MAX_SPRITE_DIMENSION)
                if value is None:
                    return Message(MessageType.ERROR, {'error': f'{field} must be a finite number between 0 and 10000'})
                updates[field] = value
        if 'has_darkvision' in update_data and is_dm(role):
            val = update_data['has_darkvision']
            if not isinstance(val, bool):
                return Message(MessageType.ERROR, {'error': 'has_darkvision must be a boolean'})
            updates['has_darkvision'] = val

        # Apply updates via actions
        if updates:
            session_id = self._get_session_id(msg)
            result = await self.actions.update_sprite(table_id, sprite_id, session_id=session_id, **updates)
            if not result.success:
                return Message(MessageType.ERROR, {'error': f'Failed to update sprite: {result.message}'})
            if isinstance(result.data, dict):
                updates.update(result.data)

        # Only broadcast if there were actual field changes
        if updates:
            broadcast_msg = Message(MessageType.SPRITE_UPDATE, {
                'sprite_id': sprite_id,
                'table_id': table_id,
                'updates': updates,
                'operation': 'update'
            })
            await self._broadcast_sprite_event(broadcast_msg, client_id)

        response = Message(MessageType.SUCCESS, {
            'table_id': table_id,
            'sprite_id': sprite_id,
            'message': 'Sprite updated successfully',
            'updates': updates,
        })
        return response

    async def handle_compendium_sprite_add(self, msg: Message, client_id: str) -> Message:
        """Create character + sprite from compendium monster data.

        Expected msg.data: {
            'table_id': str,
            'sprite_data': { x, y, layer, name, client_temp_id, ... },
            'monster_data': { name, type, challenge_rating, raw: {...} },  # optional
            session and user identity are taken from the authenticated connection
        }
        """
        logger.debug(
            "Compendium sprite add requested",
            extra={"event_name": "compendium.sprite.add.requested"},
        )
        if not msg.data:
            return Message(MessageType.ERROR, {'error': 'No data provided in compendium sprite add'})

        table_id = _get_required_table_id(msg.data)
        if table_id is None:
            return Message(MessageType.ERROR, {'error': 'table_id is required'})
        sprite_data = msg.data.get('sprite_data')
        monster_data = msg.data.get('monster_data')
        user_id = self._get_user_id(msg, client_id) or 0

        role = self._get_client_role(client_id)
        if not can_interact(role):
            return Message(MessageType.ERROR, {'error': 'Insufficient permissions'})

        if not isinstance(sprite_data, dict) or not sprite_data:
            return Message(MessageType.ERROR, {'error': 'No sprite_data provided for compendium add'})
        if monster_data is not None and not isinstance(monster_data, dict):
            return Message(MessageType.ERROR, {'error': 'monster_data must be an object'})

        layer = sprite_data.get('layer', 'tokens') if isinstance(sprite_data, dict) else 'tokens'
        _dm_layers = {'dungeon_master', 'fog_of_war', 'light', 'height', 'obstacles', 'dm_notes'}
        if layer in _dm_layers and not is_dm(role):
            return Message(MessageType.ERROR, {'error': 'Only DMs can create sprites on this layer'})

        quota_error = await self._sprite_quota_error(self._get_session_id(msg), user_id, role)
        if quota_error is not None:
            return quota_error

        # --- Step 1: resolve monster token asset ---
        asset_id = sprite_data.get('asset_id') or ''
        if monster_data and not asset_id:
            try:
                token_info = await run_blocking(
                    _resolve_compendium_token,
                    str(monster_data.get('name') or ''),
                    str(monster_data.get('type') or monster_data.get('monsterType') or ''),
                )
                if token_info.get('asset_id'):
                    asset_id = token_info['asset_id']
                    logger.info("Compendium token resolved", extra={"event_name": "compendium.token.resolved"})
            except Exception as e:
                logger.warning(f"Token resolution failed: {e}")

        # Prepare a source for the same transaction as the token and receipt.
        character_id = sprite_data.get('character_id') or ''
        if monster_data and not character_id:
            scope = sprite_command_scope.get()
            if scope is None:
                return Message(MessageType.ERROR, {'error': 'NPC placement requires authenticated persistent command context'})
            try:
                character_id = str(uuid.uuid5(uuid.UUID(scope.operation_id), 'character'))
                scope.new_character.update(compendium_npc_document(monster_data, character_id=character_id))
            except ValueError as exc:
                return Message(MessageType.ERROR, {'error': str(exc)})

        # --- Step 3: build sprite and create it ---
        sprite_data_with_table = dict(sprite_data)
        sprite_data_with_table['table_id'] = table_id
        if asset_id:
            sprite_data_with_table['asset_id'] = asset_id
        if character_id:
            sprite_data_with_table['character_id'] = str(character_id)

        if is_dm(role):
            sprite_data_with_table['controlled_by'] = json.dumps([])
        elif user_id:
            sprite_data_with_table['controlled_by'] = json.dumps([user_id])

        try:
            result = await self.actions.create_sprite(table_id, sprite_data_with_table, session_id=self._get_session_id(msg))
            if not result.success:
                logger.error("Compendium sprite creation rejected")
                return Message(MessageType.ERROR, {'error': f'Failed to create sprite: {result.message}'})

            created_sprite = (result.data or {}).get('sprite_data') or sprite_data_with_table

            # Broadcast to all other clients
            broadcast_data = {
                'sprite_id': created_sprite.get('sprite_id', created_sprite.get('entity_id')),
                'table_id': table_id,
                'sprite_data': created_sprite,
                'operation': 'create',
                'client_temp_id': sprite_data.get('client_temp_id')
            }
            await self._broadcast_sprite_event(Message(MessageType.SPRITE_UPDATE, broadcast_data), client_id)

            return Message(MessageType.SPRITE_RESPONSE, {
                'sprite_id': created_sprite.get('sprite_id', created_sprite.get('entity_id')),
                'table_id': table_id,
                'sprite_data': created_sprite,
                'character_id': character_id or None,
                'client_temp_id': sprite_data.get('client_temp_id'),
                'operation': 'create'
            })

        except Exception:
            logger.exception("Compendium sprite creation failed")
            return Message(MessageType.ERROR, {'error': 'Internal server error'})

    async def handle_compendium_sprite_update(self, msg: Message, client_id: str) -> Message:
        data = msg.data or {}
        sprite_data = data.get('sprite_data')
        if not isinstance(sprite_data, dict):
            return Message(MessageType.ERROR, {'error': 'sprite_data is required'})
        return await self.handle_sprite_update(Message(
            MessageType.SPRITE_UPDATE, {**sprite_data, 'table_id': data.get('table_id')},
        ), client_id)

    async def handle_compendium_sprite_remove(self, msg: Message, client_id: str) -> Message:
        return await self.handle_delete_sprite(msg, client_id)

    async def handle_sprite_request(self, msg: Message, client_id: str) -> Message:
        """Handle sprite data request"""
        try:
            if not msg.data:
                return Message(MessageType.ERROR, {'error': 'No data provided'})

            sprite_id = msg.data.get('sprite_id')
            table_id = msg.data.get('table_id')

            if not sprite_id or not table_id:
                return Message(MessageType.ERROR, {'error': 'sprite_id and table_id are required'})

            # Get sprite data from table manager
            table_data = self.table_manager.get_table(table_id)
            if not table_data:
                return Message(MessageType.ERROR, {'error': 'Table not found'})

            entity = table_data.find_entity_by_sprite_id(sprite_id)
            role = self._get_client_role(client_id)
            if entity is not None and entity.layer in get_visible_layers(role):
                sprite_data = entity.to_dict()
                return Message(MessageType.SPRITE_DATA, {
                    'sprite_id': sprite_id,
                    'table_id': table_id,
                    'sprite_data': sprite_data
                })
            else:
                return Message(MessageType.ERROR, {'error': 'Sprite not found'})

        except Exception:
            logger.exception("Sprite request failed")
            return Message(MessageType.ERROR, {'error': 'Internal server error'})
