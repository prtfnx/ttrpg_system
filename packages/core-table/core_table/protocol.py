import enum
import json
import time
import uuid
from dataclasses import dataclass, field
from functools import lru_cache
from importlib.resources import files
from typing import Any, Dict, Optional

from jsonschema import Draft202012Validator, FormatChecker
from jsonschema.exceptions import ValidationError


@lru_cache(maxsize=1)
def _message_validator() -> Draft202012Validator:
    """Load and compile the packaged canonical message schema once."""
    schema_resource = files("core_table").joinpath("message.schema.generated.json")
    schema = json.loads(schema_resource.read_text(encoding="utf-8"))
    Draft202012Validator.check_schema(schema)
    return Draft202012Validator(schema, format_checker=FormatChecker())


@lru_cache(maxsize=3)
def _payload_validator(definition: str) -> Draft202012Validator:
    return _message_validator().evolve(schema={"$ref": f"#/$defs/{definition}"})


def is_character_roll_event(value: object) -> bool:
    return _payload_validator("characterRollSystemEvent").is_valid(value)


def is_chat_submission(value: object) -> bool:
    return _payload_validator("chatSubmissionData").is_valid(value)


def is_chat_history_request(value: object) -> bool:
    return _payload_validator("chatHistoryRequestData").is_valid(value)


# BEGIN GENERATED MESSAGE TYPES - run packages/core-table/scripts/generate_protocol_types.py
class MessageType(enum.Enum):
    PING = "ping"
    PONG = "pong"
    ERROR = "error"
    SUCCESS = "success"
    WELCOME = "welcome"
    NEW_TABLE_REQUEST = "new_table_request"
    NEW_TABLE_RESPONSE = "new_table_response"
    TABLE_REQUEST = "table_request"
    TABLE_RESPONSE = "table_response"
    TABLE_DATA = "table_data"
    TABLE_UPDATE_REQUEST = "table_update_request"
    TABLE_UPDATE = "table_update"
    TABLE_SCALE = "table_scale"
    TABLE_MOVE = "table_move"
    TABLE_LIST_REQUEST = "table_list_request"
    TABLE_LIST_RESPONSE = "table_list_response"
    TABLE_DELETE = "table_delete"
    TABLE_ACTIVE_REQUEST = "table_active_request"
    TABLE_ACTIVE_RESPONSE = "table_active_response"
    TABLE_ACTIVE_SET = "table_active_set"
    TABLE_ACTIVE_SET_ALL = "table_active_set_all"
    TABLE_ACTIVE_SET_ALL_RESPONSE = "table_active_set_all_response"
    PLAYER_LEFT = "player_left"
    PLAYER_JOINED = "player_joined"
    PLAYER_READY = "player_ready"
    PLAYER_UNREADY = "player_unready"
    PLAYER_STATUS_REQUEST = "player_status_request"
    PLAYER_STATUS_RESPONSE = "player_status_response"
    PLAYER_STATUS_CHANGED = "player_status_changed"
    PLAYER_LIST_REQUEST = "player_list_request"
    PLAYER_LIST_RESPONSE = "player_list_response"
    PLAYER_KICK_REQUEST = "player_kick_request"
    PLAYER_BAN_REQUEST = "player_ban_request"
    PLAYER_KICK_RESPONSE = "player_kick_response"
    PLAYER_BAN_RESPONSE = "player_ban_response"
    PLAYER_ROLE_CHANGED = "player_role_changed"
    SPRITE_REQUEST = "sprite_request"
    SPRITE_RESPONSE = "sprite_response"
    SPRITE_DATA = "sprite_data"
    SPRITE_UPDATE = "sprite_update"
    SPRITE_REMOVE = "sprite_remove"
    SPRITE_CREATE = "sprite_create"
    SPRITE_MOVE = "sprite_move"
    SPRITE_SCALE = "sprite_scale"
    SPRITE_ROTATE = "sprite_rotate"
    SPRITE_DRAG_PREVIEW = "sprite_drag_preview"
    SPRITE_RESIZE_PREVIEW = "sprite_resize_preview"
    SPRITE_ROTATE_PREVIEW = "sprite_rotate_preview"
    ASSET_UPLOAD_REQUEST = "asset_upload_request"
    ASSET_UPLOAD_RESPONSE = "asset_upload_response"
    ASSET_DOWNLOAD_REQUEST = "asset_download_request"
    ASSET_DOWNLOAD_RESPONSE = "asset_download_response"
    ASSET_LIST_REQUEST = "asset_list_request"
    ASSET_LIST_RESPONSE = "asset_list_response"
    ASSET_UPLOAD_CONFIRM = "asset_upload_confirm"
    ASSET_DELETE_REQUEST = "asset_delete_request"
    ASSET_DELETE_RESPONSE = "asset_delete_response"
    ASSET_HASH_CHECK = "asset_hash_check"
    COMPENDIUM_SPRITE_ADD = "compendium_sprite_add"
    COMPENDIUM_SPRITE_UPDATE = "compendium_sprite_update"
    COMPENDIUM_SPRITE_REMOVE = "compendium_sprite_remove"
    CHARACTER_SAVE_REQUEST = "character_save_request"
    CHARACTER_SAVE_RESPONSE = "character_save_response"
    GAME_MODE_CHANGE = "game_mode_change"
    GAME_MODE_STATE = "game_mode_state"
    SESSION_RULES_UPDATE = "session_rules_update"
    SESSION_RULES_CHANGED = "session_rules_changed"
    SESSION_RULES_REQUEST = "session_rules_request"
    PLAN_START = "plan_start"
    PLAN_ACK = "plan_ack"
    COMBAT_COMMAND = "combat_command"
    ACTION_RESULT = "action_result"
    ACTION_REJECTED = "action_rejected"
    STATE_SYNC_REQUEST = "state_sync_request"
    STATE_SYNC_RESPONSE = "state_sync_response"
    COMBAT_STATE = "combat_state"
    COMBAT_STATE_REQUEST = "combat_state_request"
    INITIATIVE_ROLL_RESULT = "initiative_roll_result"
    INITIATIVE_ORDER = "initiative_order"
    TURN_START = "turn_start"
    ROUND_START = "round_start"
    ROUND_END = "round_end"
    EXPLORE_SUBMIT = "explore_submit"
    EXPLORE_ROUND_RESOLVE = "explore_round_resolve"
    EXPLORE_ROUND_RESULT = "explore_round_result"
    CONDITION_UPDATE = "condition_update"
    CONDITIONS_SYNC = "conditions_sync"
    DM_OVERRIDE = "dm_override"
    DM_MODIFY_ROLL = "dm_modify_roll"
    AI_ACTION = "ai_action"
    AI_SUGGESTION = "ai_suggestion"
    AI_CONFIG = "ai_config"
    ENCOUNTER_START = "encounter_start"
    ENCOUNTER_END = "encounter_end"
    ENCOUNTER_CHOICE = "encounter_choice"
    ENCOUNTER_ROLL = "encounter_roll"
    ENCOUNTER_RESULT = "encounter_result"
    ENCOUNTER_STATE = "encounter_state"
    CONCENTRATION_BROKEN = "concentration_broken"
    TERRAIN_ZONE_ADD = "terrain_zone_add"
    TERRAIN_ZONE_REMOVE = "terrain_zone_remove"
    TERRAIN_ZONE_UPDATE = "terrain_zone_update"
    TERRAIN_ZONES_SYNC = "terrain_zones_sync"
    COVER_ZONES_SYNC = "cover_zones_sync"
    COMBAT_ABILITY = "combat_ability"
    COMBAT_READY = "combat_ready"
    READY_TRIGGER_FIRE = "ready_trigger_fire"
    CONCENTRATION_SAVED = "concentration_saved"
    OPPORTUNITY_ATTACK_WARNING = "opportunity_attack_warning"
    OPPORTUNITY_ATTACK_PROMPT = "opportunity_attack_prompt"
    ATTACK_PREVIEW = "attack_preview"
    ATTACK_PREVIEW_RESULT = "attack_preview_result"
    TURN_SKIPPED = "turn_skipped"
    SPELL_SLOT_USE = "spell_slot_use"
    RESOURCE_UPDATE = "resource_update"
    REST_SHORT = "rest_short"
    REST_LONG = "rest_long"
    CHARACTER_LOAD_REQUEST = "character_load_request"
    CHARACTER_LOAD_RESPONSE = "character_load_response"
    CHARACTER_LIST_REQUEST = "character_list_request"
    CHARACTER_LIST_RESPONSE = "character_list_response"
    CHARACTER_DELETE_REQUEST = "character_delete_request"
    CHARACTER_DELETE_RESPONSE = "character_delete_response"
    CHARACTER_UPDATE = "character_update"
    CHARACTER_UPDATE_RESPONSE = "character_update_response"
    CHARACTER_LOG_REQUEST = "character_log_request"
    CHARACTER_LOG_RESPONSE = "character_log_response"
    CHARACTER_ROLL = "character_roll"
    CHARACTER_ROLL_RESULT = "character_roll_result"
    CHARACTER_DRAFT_CREATE_REQUEST = "character_draft_create_request"
    CHARACTER_DRAFT_CREATE_RESPONSE = "character_draft_create_response"
    CHARACTER_DRAFT_LIST_REQUEST = "character_draft_list_request"
    CHARACTER_DRAFT_LIST_RESPONSE = "character_draft_list_response"
    CHARACTER_DRAFT_LOAD_REQUEST = "character_draft_load_request"
    CHARACTER_DRAFT_LOAD_RESPONSE = "character_draft_load_response"
    CHARACTER_DRAFT_UPDATE_REQUEST = "character_draft_update_request"
    CHARACTER_DRAFT_UPDATE_RESPONSE = "character_draft_update_response"
    CHARACTER_DRAFT_FINALIZE_REQUEST = "character_draft_finalize_request"
    CHARACTER_DRAFT_FINALIZE_RESPONSE = "character_draft_finalize_response"
    CHARACTER_DRAFT_ABANDON_REQUEST = "character_draft_abandon_request"
    CHARACTER_DRAFT_ABANDON_RESPONSE = "character_draft_abandon_response"
    CHARACTER_DRAFT_UPDATED = "character_draft_updated"
    XP_AWARD = "xp_award"
    XP_AWARD_RESPONSE = "xp_award_response"
    MULTICLASS_REQUEST = "multiclass_request"
    MULTICLASS_RESPONSE = "multiclass_response"
    BATCH_REQUEST = "batch_request"
    BATCH_RESPONSE = "batch_response"
    CANVAS_COMMAND = "canvas_command"
    CANVAS_COMMAND_RESULT = "canvas_command_result"
    CANVAS_HISTORY_REQUEST = "canvas_history_request"
    CANVAS_HISTORY_STATE = "canvas_history_state"
    TABLE_SETTINGS_UPDATE = "table_settings_update"
    TABLE_SETTINGS_CHANGED = "table_settings_changed"
    WALL_CREATE = "wall_create"
    WALL_UPDATE = "wall_update"
    WALL_REMOVE = "wall_remove"
    WALL_DATA = "wall_data"
    DOOR_TOGGLE = "door_toggle"
    PAINT_OBJECT_CREATE = "paint_object_create"
    PAINT_OBJECT_UPDATE = "paint_object_update"
    PAINT_OBJECT_DELETE = "paint_object_delete"
    PAINT_OBJECT_EVENT = "paint_object_event"
    PAINT_SNAPSHOT_REQUEST = "paint_snapshot_request"
    PAINT_SNAPSHOT_CHUNK = "paint_snapshot_chunk"
    PAINT_PREVIEW = "paint_preview"
    PAINT_PREVIEW_CANCEL = "paint_preview_cancel"
    MEASUREMENT_UPSERT = "measurement_upsert"
    MEASUREMENT_DELETE = "measurement_delete"
    MEASUREMENT_CLEAR = "measurement_clear"
    MEASUREMENT_SYNC = "measurement_sync"
    LAYER_SETTINGS_UPDATE = "layer_settings_update"
    CHAT = "chat"
    CHAT_CONFIRMATION = "chat_confirmation"
    CHAT_REQUEST = "chat_request"
    CHAT_MODERATE = "chat_moderate"
    CHAT_MODERATION = "chat_moderation"
    CUSTOM = "custom"
# END GENERATED MESSAGE TYPES

@dataclass
class Message:
    type: MessageType
    data: Dict[str, Any] = field(default_factory=dict)
    client_id: Optional[str] = None
    timestamp: Optional[float] = None
    version: str = "0.1"
    priority: int = 5     # Message priority (5=normal, 2=high, 0=critical)
    sequence_id: Optional[int] = None  # For message ordering and deduplication
    message_id: str = field(default_factory=lambda: uuid.uuid4().hex)
    correlation_id: Optional[str] = None
    causation_id: Optional[str] = None

    def __post_init__(self):
        if self.timestamp is None:
            self.timestamp = time.time()

    def to_dict(self) -> Dict[str, Any]:
        """Return the complete JSON-compatible wire representation."""
        return {
            'type': self.type.value,
            'data': self.data or {},
            'client_id': self.client_id,
            'timestamp': self.timestamp,
            'version': self.version,
            'priority': self.priority,
            'sequence_id': self.sequence_id,
            'message_id': self.message_id,
            'correlation_id': self.correlation_id,
            'causation_id': self.causation_id,
        }

    def to_json(self) -> str:
        # Use the same compact UTF-8 representation as payload/frame budgets.
        return json.dumps(self.to_dict(), ensure_ascii=False, allow_nan=False, separators=(',', ':'))

    @classmethod
    def from_json(cls, json_str: str) -> 'Message':
        return cls.from_dict(json.loads(json_str))

    @classmethod
    def from_dict(cls, data: object) -> 'Message':
        """Validate and construct a message from a decoded JSON object."""
        if not isinstance(data, dict):
            raise ValueError("Invalid protocol message at message: expected an object")
        try:
            _message_validator().validate(data)
        except ValidationError as exc:
            location = ".".join(str(part) for part in exc.absolute_path) or "message"
            raise ValueError(
                f"Invalid protocol message at {location}: {exc.message}"
            ) from exc
        return cls(
            type=MessageType(data['type']),
            data=data.get('data', {}),
            client_id=data.get('client_id'),
            timestamp=data.get('timestamp'),
            version=data.get('version', '0.1'),
            priority=data.get('priority', 5),
            sequence_id=data.get('sequence_id'),
            message_id=data.get('message_id') or uuid.uuid4().hex,
            correlation_id=data.get('correlation_id'),
            causation_id=data.get('causation_id'),
        )

# Protocol handlers interface for extension
class ProtocolHandler:
    async def handle_message(self, message: Message, sender=None) -> Optional[Message]:
        """Override this method to handle custom message types"""
        pass

@dataclass(order=True)
class PrioritizedItem:
    priority: int
    item: Any=field(compare=False)
