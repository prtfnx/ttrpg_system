from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING, Any, Dict, Optional

from core_table.protocol import Message

if TYPE_CHECKING:
    import asyncio

    from service.combat_persistence_service import CombatPersistenceService


class _ProtocolBase:
    """Shared type interface for all ServerProtocol mixin classes.

    Declares the attributes and helper methods that mixins rely on.
    Concrete implementations are provided by _HelpersMixin, _PlayersMixin,
    and ServerProtocol.__init__ via Python's MRO at runtime.
    """

    if TYPE_CHECKING:
        _mutation_lock: asyncio.Lock
        _occlusion_cache: dict[str, Any]

        async def _invoke_handler(self, msg: Message, client_id: str) -> Any: ...

    # Shared dispatch supplied by the concrete table-edit mixin.
    def _durable_table_edits(self) -> bool:
        raise NotImplementedError

    async def _execute_table_edit(self, request: Message, client_id: str) -> Message:
        raise NotImplementedError

    async def _publish_combat_visibility(self) -> None:
        raise NotImplementedError

    # Set by ServerProtocol.__init__
    table_manager: Any
    session_manager: Any
    actions: Any
    clients: Dict[str, Any]
    _rules_cache: Dict[str, Any]
    _transport_send: Callable[[Message, str], Awaitable[None]] | None
    _snapshot_send: Callable[[list[Message], str], Awaitable[None]] | None
    combat_persistence_service: CombatPersistenceService | None
    # ── transport ────────────────────────────────────────────────────────────
    async def send_to_client(self, message: Message, client_id: str) -> None:
        raise NotImplementedError

    async def broadcast_to_session(self, message: Message, client_id: str) -> None:
        raise NotImplementedError

    async def broadcast_filtered(self, message: Message, layer: str, client_id: str) -> None:
        raise NotImplementedError

    async def _broadcast_error(self, client_id: str, error_message: str) -> None:
        raise NotImplementedError

    # ── session resolution ────────────────────────────────────────────────────
    def _get_session_code(self, msg: Optional[Message] = None) -> str:
        raise NotImplementedError

    def _get_session_id(self, msg: Message) -> Optional[int]:
        raise NotImplementedError

    # ── client metadata ───────────────────────────────────────────────────────
    def _get_user_id(self, msg: Message, client_id: Optional[str] = None) -> Optional[int]:
        raise NotImplementedError

    def _get_client_info(self, client_id: str) -> dict:
        raise NotImplementedError

    def _get_client_role(self, client_id: str) -> str:
        raise NotImplementedError

    def _has_kick_permission(self, client_info: dict) -> bool:
        raise NotImplementedError

    def _has_ban_permission(self, client_info: dict) -> bool:
        raise NotImplementedError

    # ── object lookup ─────────────────────────────────────────────────────────
    async def _can_control_sprite(self, table_id: str, sprite_id: str, user_id: Optional[int]) -> bool:
        raise NotImplementedError

    # ── cross-mixin: assets ───────────────────────────────────────────────────
    async def ensure_assets_in_r2(self, table_data: dict, session_code: str, user_id: int) -> dict:
        raise NotImplementedError

    async def add_asset_hashes_to_table(self, table_data: dict, session_code: str, user_id: int) -> dict:
        raise NotImplementedError

    # ── cross-mixin: session ──────────────────────────────────────────────────
    async def _get_player_active_table(self, user_id: int, session_code: str) -> Optional[str]:
        raise NotImplementedError

    async def _set_player_active_table(self, user_id: int, session_code: str, table_id: Optional[str]) -> bool:
        raise NotImplementedError

    # ── cross-mixin: characters ──────────────────────────────────────────────
    async def _broadcast_character_event(
        self,
        message: Message,
        session_id: int,
        character_id: str,
        exclude_client: Optional[str] = None,
        target_clients: Optional[list[str]] = None,
    ) -> None:
        raise NotImplementedError
