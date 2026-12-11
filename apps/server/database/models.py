"""
Database models for TTRPG server
"""
import json
import math
import os
import uuid
from datetime import UTC, datetime
from typing import Optional

from sqlalchemy import (
    JSON,
    BigInteger,
    Boolean,
    CheckConstraint,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    LargeBinary,
    MetaData,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import DeclarativeBase, Mapped, deferred, mapped_column, relationship
from utils.time import utc_now

NAMING_CONVENTION = {
    "ix": "ix_%(column_0_label)s",
    "uq": "uq_%(table_name)s_%(column_0_name)s",
    "ck": "ck_%(table_name)s_%(constraint_name)s",
    "fk": "fk_%(table_name)s_%(column_0_name)s_%(referred_table_name)s",
    "pk": "pk_%(table_name)s",
}

JSON_DOCUMENT = JSON().with_variant(JSONB(), "postgresql")

class Base(DeclarativeBase):
    """Typed SQLAlchemy declarative base for all application models."""

    metadata = MetaData(naming_convention=NAMING_CONVENTION)

class ApplicationWriterState(Base):
    __tablename__ = "application_writer_state"
    __table_args__ = (CheckConstraint("id = 1", name="singleton"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    owner_token: Mapped[Optional[str]] = mapped_column(String(36), nullable=True)
    generation: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default="0")


class User(Base):
    __tablename__ = "users"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    username: Mapped[str] = mapped_column(String(50), unique=True, index=True, nullable=False)
    email: Mapped[Optional[str]] = mapped_column(String(100), unique=True, index=True, nullable=True)  # Allow NULL for unique constraint
    full_name: Mapped[Optional[str]] = mapped_column(String(100), nullable=True)
    hashed_password: Mapped[str] = mapped_column(String(255), nullable=False)
    disabled: Mapped[bool] = mapped_column(Boolean, default=False)
    is_verified: Mapped[bool] = mapped_column(Boolean, default=False, index=True)
    google_id: Mapped[Optional[str]] = mapped_column(String(255), unique=True, nullable=True, index=True)
    created_at: Mapped[Optional[datetime]] = mapped_column(DateTime, default=utc_now)
    password_set_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)  # NULL = OAuth-only user who never set a password
    session_version: Mapped[int] = mapped_column(Integer, default=0, nullable=False)  # Bump to invalidate all JWTs

    # Non-null only for ephemeral demo principals; normal authentication rejects them.
    guest_expires_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True, index=True)

    # Relationships
    game_sessions = relationship("GameSession", back_populates="owner")

class GameSession(Base):
    __tablename__ = "game_sessions"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    name: Mapped[str] = mapped_column(String(100), nullable=False)
    session_code: Mapped[str] = mapped_column(String(20), unique=True, index=True, nullable=False)
    owner_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id"), nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    is_demo: Mapped[bool] = mapped_column(Boolean, default=False, index=True)
    created_at: Mapped[Optional[datetime]] = mapped_column(DateTime, default=utc_now)
    game_data: Mapped[Optional[str]] = mapped_column(Text)  # JSON data for game state
    ban_list: Mapped[Optional[str]] = mapped_column(Text, default='[]')  # JSON array of ban records (player_id, reason, etc.)
    session_rules_json: Mapped[Optional[str]] = mapped_column(Text, default='{}')  # JSON blob of SessionRules
    game_mode: Mapped[Optional[str]] = mapped_column(String(20), default='free_roam')

    # Relationships
    owner = relationship("User", back_populates="game_sessions")
    players = relationship("GamePlayer", back_populates="session")
    tables = relationship("VirtualTable", back_populates="session")
    invitations = relationship("SessionInvitation", back_populates="session")
    chat_messages = relationship("ChatMessage", back_populates="session", cascade="all, delete-orphan")
    assets = relationship("SessionAsset", back_populates="session", cascade="all, delete-orphan")
    paint_templates = relationship("PaintTemplate", back_populates="session", cascade="all, delete-orphan")


class GamePlayer(Base):
    __tablename__ = "game_players"
    __table_args__ = (UniqueConstraint("session_id", "user_id", name="uq_gameplayer_session_user"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    session_id: Mapped[int] = mapped_column(Integer, ForeignKey("game_sessions.id"), nullable=False)
    user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id"), nullable=False)
    character_name: Mapped[Optional[str]] = mapped_column(String(100))
    role: Mapped[Optional[str]] = mapped_column(String(20), default="player")  # owner, co_dm, trusted_player, player, spectator
    joined_at: Mapped[Optional[datetime]] = mapped_column(DateTime, default=utc_now)
    is_connected: Mapped[bool] = mapped_column(Boolean, default=False)
    active_table_id: Mapped[Optional[str]] = mapped_column(String(36), nullable=True)  # UUID of user's active table
    selection_mode: Mapped[str] = mapped_column(String(16), nullable=False, default="separate", server_default="separate")

    # Relationships
    session = relationship("GameSession", back_populates="players")
    user = relationship("User")

TABLE_SETTINGS_FIELDS = (
    'dynamic_lighting_enabled', 'fog_exploration_mode', 'ambient_light_level',
    'grid_cell_px', 'cell_distance', 'distance_unit', 'grid_enabled', 'snap_to_grid',
    'grid_color_hex', 'background_color_hex',
)


class VirtualTable(Base):
    __tablename__ = "virtual_tables"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    table_id: Mapped[str] = mapped_column(String(36), unique=True, index=True, nullable=False)  # UUID
    name: Mapped[str] = mapped_column(String(100), nullable=False)  # display_name - keeping for backward compatibility
    width: Mapped[int] = mapped_column(Integer, nullable=False)
    height: Mapped[int] = mapped_column(Integer, nullable=False)
    session_id: Mapped[int] = mapped_column(Integer, ForeignKey("game_sessions.id"), nullable=False)

    # Table properties
    position_x: Mapped[float] = mapped_column(Float, default=0.0)
    position_y: Mapped[float] = mapped_column(Float, default=0.0)
    scale_x: Mapped[float] = mapped_column(Float, default=1.0)
    scale_y: Mapped[float] = mapped_column(Float, default=1.0)

    # Layer visibility (JSON string)
    layer_visibility: Mapped[Optional[str]] = mapped_column(Text)  # JSON: {"map": true, "tokens": true, ...}
    # Per-layer settings (JSON string) — persistent opacity, tint, inactive_opacity per layer
    layer_settings: Mapped[Optional[str]] = mapped_column(Text, nullable=True)  # JSON: {"tokens": {"opacity": 1.0, "tint_color": [...], ...}}

    # Dynamic lighting (per-table, DM-controlled)
    settings_revision: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0, server_default="0")
    dynamic_lighting_enabled: Mapped[bool] = mapped_column(Boolean, default=False)
    fog_exploration_mode: Mapped[Optional[str]] = mapped_column(String(20), default='current_only')
    ambient_light_level: Mapped[float] = mapped_column(Float, default=1.0)

    # Grid & coordinate system
    grid_cell_px: Mapped[float] = mapped_column(Float, default=50.0)       # pixels per grid cell
    cell_distance: Mapped[float] = mapped_column(Float, default=5.0)       # game units per cell
    distance_unit: Mapped[Optional[str]] = mapped_column(String(10), default='ft') # "ft" or "m"
    grid_enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    snap_to_grid: Mapped[bool] = mapped_column(Boolean, default=True)
    grid_color_hex: Mapped[Optional[str]] = mapped_column(String(9), default='#ffffff')
    background_color_hex: Mapped[Optional[str]] = mapped_column(String(9), default='#2a3441')
    difficult_terrain_json: Mapped[Optional[str]] = mapped_column(Text, default="[]")
    cover_zones_json: Mapped[Optional[str]] = mapped_column(Text, default="[]")

    # Derived DM-only table preview. Defer the blob so normal table hydration and
    # list queries never pull image bytes into memory.
    preview_image: Mapped[Optional[bytes]] = deferred(mapped_column(LargeBinary, nullable=True))
    preview_etag: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)
    preview_updated_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)

    created_at: Mapped[Optional[datetime]] = mapped_column(DateTime, default=utc_now)
    updated_at: Mapped[Optional[datetime]] = mapped_column(DateTime, default=utc_now, onupdate=utc_now)

    # Relationships
    session = relationship("GameSession", back_populates="tables")
    entities = relationship("Entity", back_populates="table", cascade="all, delete-orphan")
    walls = relationship("Wall", back_populates="table", cascade="all, delete-orphan", foreign_keys="Wall.table_id", primaryjoin="VirtualTable.table_id==Wall.table_id")
    paint_strokes = relationship("PaintStroke", back_populates="table", cascade="all, delete-orphan", foreign_keys="PaintStroke.table_id")
    paint_state = relationship("PaintState", back_populates="table", cascade="all, delete-orphan", uselist=False)
    paint_objects = relationship("PaintObject", back_populates="table", cascade="all, delete-orphan")
    paint_operation_results = relationship("PaintOperationResult", back_populates="table", cascade="all, delete-orphan")
    shared_measurements = relationship("SharedMeasurement", back_populates="table", cascade="all, delete-orphan")

class Entity(Base):
    __tablename__ = "entities"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    entity_id: Mapped[int] = mapped_column(Integer, nullable=False)  # Entity ID within the table
    sprite_id: Mapped[str] = mapped_column(String(36), unique=True, index=True, nullable=False)  # UUID
    table_id: Mapped[int] = mapped_column(Integer, ForeignKey("virtual_tables.id"), nullable=False)

    # Entity properties
    name: Mapped[str] = mapped_column(String(100), nullable=False)
    position_x: Mapped[int] = mapped_column(Integer, nullable=False)
    position_y: Mapped[int] = mapped_column(Integer, nullable=False)
    layer: Mapped[str] = mapped_column(String(50), nullable=False)
    texture_path: Mapped[Optional[str]] = mapped_column(String(500))
    asset_id: Mapped[Optional[str]] = mapped_column(String(100), nullable=True)  # R2/CDN asset hash used as texture identifier
    width: Mapped[float] = mapped_column(Float, default=0.0)
    height: Mapped[float] = mapped_column(Float, default=0.0)
    # Link to persistent character (nullable)
    character_id: Mapped[Optional[str]] = mapped_column(String(36), ForeignKey("session_characters.character_id"), nullable=True)
    # JSON array of user ids who can control this token (nullable)
    controlled_by: Mapped[Optional[str]] = mapped_column(Text, nullable=True)

    # Transform properties
    scale_x: Mapped[float] = mapped_column(Float, default=1.0)
    scale_y: Mapped[float] = mapped_column(Float, default=1.0)
    rotation: Mapped[float] = mapped_column(Float, default=0.0)

    # Obstacle metadata (for client-side lighting/collision)
    obstacle_type: Mapped[Optional[str]] = mapped_column(String(20), nullable=True)  # "rectangle", "circle", "polygon", "line", None
    obstacle_data: Mapped[Optional[str]] = mapped_column(Text, nullable=True)  # JSON: shape-specific data

    # Generic metadata (JSON string — used by lights and other special entities, opaque to server)
    entity_metadata: Mapped[Optional[str]] = mapped_column('metadata', Text, nullable=True)

    # Token stats (for gameplay)
    hp: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    max_hp: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    ac: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    aura_radius: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    aura_color: Mapped[Optional[str]] = mapped_column(String(7), nullable=True)  # hex color e.g. '#ffaa00'

    # Vision fields (for dynamic lighting, client-enforced)
    vision_radius: Mapped[Optional[float]] = mapped_column(Float, nullable=True)       # pixels (legacy)
    has_darkvision: Mapped[bool] = mapped_column(Boolean, default=False)
    darkvision_radius: Mapped[Optional[float]] = mapped_column(Float, nullable=True)   # pixels (legacy)
    aura_radius_units: Mapped[Optional[float]] = mapped_column(Float, nullable=True)   # game units (ft/m)
    vision_radius_units: Mapped[Optional[float]] = mapped_column(Float, nullable=True)       # game units (ft/m)
    darkvision_radius_units: Mapped[Optional[float]] = mapped_column(Float, nullable=True)   # game units (ft/m)

    created_at: Mapped[Optional[datetime]] = mapped_column(DateTime, default=utc_now)
    updated_at: Mapped[Optional[datetime]] = mapped_column(DateTime, default=utc_now, onupdate=utc_now)

    # Relationships
    table = relationship("VirtualTable", back_populates="entities")
    # Backref to SessionCharacter (nullable)
    character = relationship("SessionCharacter", back_populates="tokens", primaryjoin="Entity.character_id==SessionCharacter.character_id")

class Asset(Base):
    __tablename__ = "assets"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    asset_name: Mapped[str] = mapped_column(String(255), index=True, nullable=False)  # Stored/display filename
    r2_asset_id: Mapped[str] = mapped_column(String(100), unique=True, index=True, nullable=False)  # R2 asset ID
    content_type: Mapped[str] = mapped_column(String(100), nullable=False)  # MIME type
    file_size: Mapped[int] = mapped_column(Integer, nullable=False)  # Size in bytes
    xxhash: Mapped[Optional[str]] = mapped_column(String(32), nullable=True)     # xxHash for fast verification

    # Metadata
    uploaded_by: Mapped[int] = mapped_column(Integer, ForeignKey("users.id"), nullable=False)

    # Timestamps
    created_at: Mapped[Optional[datetime]] = mapped_column(DateTime, default=utc_now)
    updated_at: Mapped[Optional[datetime]] = mapped_column(DateTime, default=utc_now, onupdate=utc_now)
    last_accessed: Mapped[Optional[datetime]] = mapped_column(DateTime, default=utc_now)

    # R2 specific metadata
    r2_key: Mapped[str] = mapped_column(String(500), nullable=False)  # R2 object key
    r2_bucket: Mapped[str] = mapped_column(String(100), nullable=False)  # R2 bucket name

    # Relationships
    uploader = relationship("User")
    session_links = relationship("SessionAsset", back_populates="asset", cascade="all, delete-orphan")


class SessionAsset(Base):
    """Session-visible asset link.

    The binary object remains globally identified by content hash/R2 key, while
    this table controls which sessions can list or download it.
    """
    __tablename__ = "session_assets"
    __table_args__ = (
        UniqueConstraint("session_id", "asset_id", name="uq_session_asset"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    session_id: Mapped[int] = mapped_column(Integer, ForeignKey("game_sessions.id"), nullable=False, index=True)
    asset_id: Mapped[int] = mapped_column(Integer, ForeignKey("assets.id"), nullable=False, index=True)
    display_name: Mapped[str] = mapped_column(String(255), nullable=False)
    added_by: Mapped[int] = mapped_column(Integer, ForeignKey("users.id"), nullable=False)
    created_at: Mapped[Optional[datetime]] = mapped_column(DateTime, default=utc_now)
    last_accessed: Mapped[Optional[datetime]] = mapped_column(DateTime, default=utc_now)

    session = relationship("GameSession", back_populates="assets")
    asset = relationship("Asset", back_populates="session_links")
    added_by_user = relationship("User", foreign_keys=[added_by])


class AssetRateLimitBucket(Base):
    """Durable token bucket shared by every server worker."""

    __tablename__ = "asset_rate_limit_buckets"
    __table_args__ = (
        UniqueConstraint(
            "user_id",
            "operation",
            "window_seconds",
            name="uq_asset_rate_limit_bucket",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    user_id: Mapped[int] = mapped_column(
        Integer,
        ForeignKey("users.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    operation: Mapped[str] = mapped_column(String(20), nullable=False)
    window_seconds: Mapped[int] = mapped_column(Integer, nullable=False)
    tokens: Mapped[float] = mapped_column(Float, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    expires_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, index=True)


class AssetQuotaState(Base):
    """Singleton row used to serialize plan-wide asset quota reservations."""

    __tablename__ = "asset_quota_state"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime,
        nullable=False,
        default=utc_now,
        onupdate=utc_now,
    )


class AssetDeletionJob(Base):
    """Durable outbox entry for deleting an unreferenced object from R2."""

    __tablename__ = "asset_deletion_jobs"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    asset_id: Mapped[int] = mapped_column(
        Integer,
        ForeignKey("assets.id"),
        nullable=False,
        unique=True,
        index=True,
    )
    r2_asset_id: Mapped[str] = mapped_column(String(100), nullable=False)
    r2_key: Mapped[str] = mapped_column(String(500), nullable=False)
    session_code: Mapped[Optional[str]] = mapped_column(String(20), nullable=True)
    requested_by: Mapped[Optional[int]] = mapped_column(
        Integer,
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
    )
    status: Mapped[str] = mapped_column(
        String(20),
        nullable=False,
        default="pending",
        index=True,
    )
    attempts: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    last_error: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    next_attempt_at: Mapped[Optional[datetime]] = mapped_column(
        DateTime,
        nullable=True,
        index=True,
    )
    created_at: Mapped[Optional[datetime]] = mapped_column(
        DateTime,
        nullable=True,
        default=utc_now,
    )
    updated_at: Mapped[Optional[datetime]] = mapped_column(
        DateTime,
        nullable=True,
        default=utc_now,
        onupdate=utc_now,
    )


class AssetUploadIntent(Base):
    """Durable upload transaction created before a presigned R2 PUT is issued."""
    __tablename__ = "asset_upload_intents"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    asset_id: Mapped[str] = mapped_column(String(100), nullable=False, index=True)
    filename: Mapped[str] = mapped_column(String(255), nullable=False)
    r2_key: Mapped[str] = mapped_column(String(500), nullable=False)
    session_id: Mapped[Optional[int]] = mapped_column(Integer, ForeignKey("game_sessions.id"), nullable=True, index=True)
    session_code: Mapped[str] = mapped_column(String(20), nullable=False, index=True)
    uploaded_by: Mapped[int] = mapped_column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    content_type: Mapped[Optional[str]] = mapped_column(String(100), nullable=True)
    file_size: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    xxhash: Mapped[Optional[str]] = mapped_column(String(32), nullable=True, index=True)
    status: Mapped[str] = mapped_column(String(20), nullable=False, default="awaiting_upload", index=True)
    error_message: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    created_at: Mapped[Optional[datetime]] = mapped_column(DateTime, default=utc_now)
    expires_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True, index=True)
    confirmed_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    cleanup_attempts: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    cleanup_next_attempt_at: Mapped[Optional[datetime]] = mapped_column(
        DateTime,
        nullable=True,
        index=True,
    )

    uploader = relationship("User", foreign_keys=[uploaded_by])
    session = relationship("GameSession")

class SessionCharacter(Base):
    __tablename__ = "session_characters"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    character_id: Mapped[str] = mapped_column(String(36), unique=True, index=True, nullable=False)  # UUID
    session_id: Mapped[int] = mapped_column(Integer, ForeignKey("game_sessions.id"), nullable=False)
    character_name: Mapped[str] = mapped_column(String(255), nullable=False)
    character_data: Mapped[str] = mapped_column(Text, nullable=False)  # JSON blob of character data
    owner_user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id"), nullable=False)
    combat_hp_offer: Mapped[dict | None] = mapped_column(JSON(none_as_null=True), nullable=True)

    # Timestamps
    created_at: Mapped[Optional[datetime]] = mapped_column(DateTime, default=utc_now)
    updated_at: Mapped[Optional[datetime]] = mapped_column(DateTime, default=utc_now, onupdate=utc_now)
    # Versioning for optimistic concurrency
    version: Mapped[int] = mapped_column(Integer, default=1)
    last_modified_by: Mapped[Optional[int]] = mapped_column(Integer, ForeignKey("users.id"), nullable=True)
    archived_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True, index=True)
    archived_by: Mapped[Optional[int]] = mapped_column(
        Integer,
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
    )

    # Relationships
    session = relationship("GameSession")
    owner = relationship("User", foreign_keys=[owner_user_id])
    # Tokens (entities) that reference this character
    tokens = relationship("Entity", back_populates="character")

    # Explicit relationship for last modifier to avoid FK ambiguity
    last_modified_by_user = relationship("User", foreign_keys=[last_modified_by])
    archived_by_user = relationship("User", foreign_keys=[archived_by])
    permissions = relationship(
        "CharacterPermission",
        back_populates="character",
        cascade="all, delete-orphan",
    )


class CharacterPermission(Base):
    """Normalized per-character sharing policy for one session member."""
    __tablename__ = "character_permissions"
    __table_args__ = (
        UniqueConstraint("character_id", "user_id", name="uq_character_permission_user"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    character_id: Mapped[str] = mapped_column(
        String(36),
        ForeignKey("session_characters.character_id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    session_id: Mapped[int] = mapped_column(
        Integer,
        ForeignKey("game_sessions.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    user_id: Mapped[int] = mapped_column(
        Integer,
        ForeignKey("users.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    can_view: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    can_edit: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    can_control: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    granted_by: Mapped[int] = mapped_column(Integer, ForeignKey("users.id"), nullable=False)
    created_at: Mapped[Optional[datetime]] = mapped_column(DateTime, default=utc_now)

    character = relationship("SessionCharacter", back_populates="permissions")
    user = relationship("User", foreign_keys=[user_id])
    grantor = relationship("User", foreign_keys=[granted_by])


class CharacterDraft(Base):
    """Server-authoritative, resumable character-wizard work in progress."""
    __tablename__ = "character_drafts"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    draft_id: Mapped[str] = mapped_column(String(36), unique=True, nullable=False, index=True)
    session_id: Mapped[int] = mapped_column(
        Integer,
        ForeignKey("game_sessions.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    owner_user_id: Mapped[int] = mapped_column(
        Integer,
        ForeignKey("users.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    draft_data: Mapped[str] = mapped_column(Text, nullable=False)
    schema_version: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    current_step: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    version: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    status: Mapped[str] = mapped_column(String(20), nullable=False, default="active", index=True)
    converted_character_id: Mapped[Optional[str]] = mapped_column(
        String(36),
        ForeignKey("session_characters.character_id", ondelete="SET NULL"),
        nullable=True,
    )
    created_at: Mapped[Optional[datetime]] = mapped_column(DateTime, default=utc_now)
    updated_at: Mapped[Optional[datetime]] = mapped_column(
        DateTime,
        default=utc_now,
        onupdate=utc_now,
        index=True,
    )
    last_modified_by: Mapped[Optional[int]] = mapped_column(
        Integer,
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
    )

    session = relationship("GameSession")
    owner = relationship("User", foreign_keys=[owner_user_id])
    last_modifier = relationship("User", foreign_keys=[last_modified_by])
    converted_character = relationship("SessionCharacter", foreign_keys=[converted_character_id])

class SessionInvitation(Base):
    __tablename__ = "session_invitations"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    invite_code: Mapped[str] = mapped_column(String(32), unique=True, index=True, nullable=False)
    session_id: Mapped[int] = mapped_column(Integer, ForeignKey("game_sessions.id"), nullable=False)
    pre_assigned_role: Mapped[str] = mapped_column(String(20), nullable=False, default="player")
    created_by: Mapped[int] = mapped_column(Integer, ForeignKey("users.id"), nullable=False)
    created_at: Mapped[Optional[datetime]] = mapped_column(DateTime, default=utc_now)
    expires_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    max_uses: Mapped[int] = mapped_column(Integer, default=1)
    uses_count: Mapped[int] = mapped_column(Integer, default=0)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)

    # Relationships
    session = relationship("GameSession", back_populates="invitations")
    creator = relationship("User")

    def is_valid(self) -> bool:
        """Validate invitation security state"""
        # Check if invitation is active
        if not getattr(self, 'is_active', True):
            return False
        # Check usage limits
        max_uses = getattr(self, 'max_uses', 0)
        uses_count = getattr(self, 'uses_count', 0)
        if max_uses > 0 and uses_count >= max_uses:
            return False
        # Check expiration
        expires_at = getattr(self, 'expires_at', None)
        if expires_at and utc_now() > expires_at:
            return False
        return True

class EmailVerificationToken(Base):
    """Email verification tokens for new user signups"""
    __tablename__ = "email_verification_tokens"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    token: Mapped[str] = mapped_column(String(64), unique=True, index=True, nullable=False)
    user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id"), nullable=False)
    created_at: Mapped[Optional[datetime]] = mapped_column(DateTime, default=utc_now)
    expires_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    used_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)

    # Relationship
    user = relationship("User")

    def is_valid(self) -> bool:
        """Check if token is still valid"""
        if self.used_at is not None:
            return False
        if utc_now() > self.expires_at:
            return False
        return True

class PasswordResetToken(Base):
    """Password reset tokens — stores SHA-256 hash only, never the raw token"""
    __tablename__ = "password_reset_tokens"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True, nullable=False, index=True)  # SHA-256 hex
    expires_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    used: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[Optional[datetime]] = mapped_column(DateTime, default=utc_now)

    user = relationship("User")


class PendingEmailChange(Base):
    """Pending email change verification tokens"""
    __tablename__ = "pending_email_changes"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    user_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    new_email: Mapped[str] = mapped_column(String(100), nullable=False)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True, nullable=False, index=True)  # SHA-256 hex
    expires_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    used: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[Optional[datetime]] = mapped_column(DateTime, default=utc_now)

    user = relationship("User")


class CombatEncounter(Base):
    """Persisted combat state snapshot — written on start/end and key turns."""
    __tablename__ = "combat_encounters"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    encounter_id: Mapped[str] = mapped_column(String(36), unique=True, index=True, nullable=False)  # UUID
    session_id: Mapped[int] = mapped_column(Integer, ForeignKey("game_sessions.id"), nullable=False)
    table_id: Mapped[str] = mapped_column(String(36), nullable=False)
    phase: Mapped[Optional[str]] = mapped_column(String(20), default="inactive")          # CombatPhase value
    round_number: Mapped[int] = mapped_column(Integer, default=0)
    current_turn_index: Mapped[int] = mapped_column(Integer, default=0)
    state_version: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    combatants_json: Mapped[Optional[str]] = mapped_column(Text, default="[]")            # serialised list[Combatant]
    settings_json: Mapped[Optional[str]] = mapped_column(Text, default="{}")              # CombatSettings
    action_log_json: Mapped[Optional[str]] = mapped_column(Text, default="[]")            # list[CombatAction]
    pending_movement_json: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    started_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    ended_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    created_at: Mapped[Optional[datetime]] = mapped_column(DateTime, default=utc_now)

    session = relationship("GameSession")


class CombatActionJournal(Base):
    """Durable accepted combat command and its resulting state version."""
    __tablename__ = "combat_actions"
    __table_args__ = (
        UniqueConstraint(
            "encounter_id",
            "requester_key",
            "sequence_id",
            name="uq_combat_action_request",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    encounter_id: Mapped[str] = mapped_column(
        String(36),
        ForeignKey("combat_encounters.encounter_id"),
        nullable=False,
        index=True,
    )
    requester_key: Mapped[str] = mapped_column(String(128), nullable=False)
    sequence_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    actor_id: Mapped[Optional[str]] = mapped_column(String(36), nullable=True)
    command_type: Mapped[str] = mapped_column(String(50), nullable=False)
    command_payload_json: Mapped[str] = mapped_column(Text, nullable=False)
    result_payload_json: Mapped[str] = mapped_column(Text, nullable=False)
    state_before_json: Mapped[str] = mapped_column(Text, nullable=False)
    movement_effects_json: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    state_after_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    state_version: Mapped[int] = mapped_column(Integer, nullable=False)
    created_by: Mapped[Optional[int]] = mapped_column(
        Integer,
        ForeignKey("users.id"),
        nullable=True,
    )
    created_at: Mapped[Optional[datetime]] = mapped_column(DateTime, default=utc_now)


class ChoiceEncounter(Base):
    """Durable snapshot for the lightweight choice encounter workflow."""
    __tablename__ = "choice_encounters"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    encounter_id: Mapped[str] = mapped_column(String(36), unique=True, index=True, nullable=False)
    session_id: Mapped[int] = mapped_column(Integer, ForeignKey("game_sessions.id"), nullable=False, index=True)
    session_code: Mapped[str] = mapped_column(String(20), nullable=False, index=True)
    table_id: Mapped[Optional[str]] = mapped_column(String(36), nullable=True)
    title: Mapped[str] = mapped_column(String(255), nullable=False)
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    phase: Mapped[str] = mapped_column(String(30), nullable=False)
    state_json: Mapped[str] = mapped_column(Text, nullable=False)
    participants_json: Mapped[str] = mapped_column(Text, nullable=False, default="[]")
    choices_json: Mapped[str] = mapped_column(Text, nullable=False, default="[]")
    dm_notes: Mapped[str] = mapped_column(Text, nullable=False, default="")
    created_by: Mapped[Optional[int]] = mapped_column(Integer, ForeignKey("users.id"), nullable=True)
    created_at: Mapped[Optional[datetime]] = mapped_column(DateTime, default=utc_now)
    updated_at: Mapped[Optional[datetime]] = mapped_column(
        DateTime,
        default=utc_now,
        onupdate=utc_now,
    )
    ended_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    version: Mapped[int] = mapped_column(Integer, nullable=False, default=0)


class ChoiceEncounterEvent(Base):
    """Append-only event emitted by an accepted choice encounter transition."""
    __tablename__ = "choice_encounter_events"
    __table_args__ = (
        UniqueConstraint(
            "encounter_id",
            "sequence",
            name="uq_choice_encounter_event_sequence",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    encounter_id: Mapped[str] = mapped_column(
        String(36),
        ForeignKey("choice_encounters.encounter_id"),
        nullable=False,
        index=True,
    )
    sequence: Mapped[int] = mapped_column(Integer, nullable=False)
    event_type: Mapped[str] = mapped_column(String(50), nullable=False)
    actor_id: Mapped[Optional[str]] = mapped_column(String(128), nullable=True)
    payload_json: Mapped[str] = mapped_column(Text, nullable=False)
    created_at: Mapped[Optional[datetime]] = mapped_column(DateTime, default=utc_now, index=True)


class Wall(Base):
    """Persistent wall segment — feeds directly into lighting and vision pipeline."""
    __tablename__ = "walls"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    wall_id: Mapped[str] = mapped_column(String(36), unique=True, index=True, nullable=False)   # UUID
    table_id: Mapped[str] = mapped_column(String(36), ForeignKey("virtual_tables.table_id"), nullable=False, index=True)

    x1: Mapped[float] = mapped_column(Float, nullable=False)
    y1: Mapped[float] = mapped_column(Float, nullable=False)
    x2: Mapped[float] = mapped_column(Float, nullable=False)
    y2: Mapped[float] = mapped_column(Float, nullable=False)

    wall_type: Mapped[str] = mapped_column(String(20), nullable=False, default='normal')
    blocks_movement: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    blocks_light: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    blocks_sight: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    blocks_sound: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)

    is_door: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    door_state: Mapped[str] = mapped_column(String(10), nullable=False, default='closed')  # closed|open|locked
    is_secret: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    direction: Mapped[str] = mapped_column(String(10), nullable=False, default='both')   # both|left|right
    created_by: Mapped[Optional[int]] = mapped_column(Integer, ForeignKey("users.id"), nullable=True)

    created_at: Mapped[Optional[datetime]] = mapped_column(DateTime, default=utc_now)
    updated_at: Mapped[Optional[datetime]] = mapped_column(DateTime, default=utc_now, onupdate=utc_now)

    table = relationship("VirtualTable", back_populates="walls", foreign_keys=[table_id], primaryjoin="Wall.table_id==VirtualTable.table_id")
    creator = relationship("User", foreign_keys=[created_by])

    def to_dict(self) -> dict:
        return {
            "wall_id": self.wall_id,
            "table_id": self.table_id,
            "x1": self.x1,
            "y1": self.y1,
            "x2": self.x2,
            "y2": self.y2,
            "wall_type": self.wall_type,
            "blocks_movement": self.blocks_movement,
            "blocks_light": self.blocks_light,
            "blocks_sight": self.blocks_sight,
            "blocks_sound": self.blocks_sound,
            "is_door": self.is_door,
            "door_state": self.door_state,
            "is_secret": self.is_secret,
            "direction": self.direction,
            "created_by": self.created_by,
        }


class AuditLog(Base):
    """Comprehensive audit logging for security events"""
    __tablename__ = "audit_logs"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    event_id: Mapped[str] = mapped_column(
        String(36), unique=True, index=True, nullable=False, default=lambda: str(uuid.uuid4())
    )
    event_type: Mapped[str] = mapped_column(String(50), nullable=False, index=True)
    action: Mapped[str] = mapped_column(String(80), nullable=False, index=True, default="unknown")
    outcome: Mapped[str] = mapped_column(String(20), nullable=False, index=True, default="success")
    target_type: Mapped[Optional[str]] = mapped_column(String(50), nullable=True)
    target_id: Mapped[Optional[str]] = mapped_column(String(100), nullable=True)
    session_code: Mapped[Optional[str]] = mapped_column(String(20), nullable=True, index=True)
    user_id: Mapped[Optional[int]] = mapped_column(Integer, ForeignKey("users.id"), nullable=True)
    ip_address: Mapped[Optional[str]] = mapped_column(String(45), nullable=True)  # IPv6 support
    user_agent: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    details: Mapped[Optional[str]] = mapped_column(Text, nullable=True)  # JSON details
    details_json: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    request_id: Mapped[Optional[str]] = mapped_column(String(128), nullable=True, index=True)
    trace_id: Mapped[Optional[str]] = mapped_column(String(32), nullable=True, index=True)
    source_service: Mapped[str] = mapped_column(
        String(100), nullable=False, default=lambda: os.getenv("SERVICE_NAME", "ttrpg-server")
    )
    service_version: Mapped[str] = mapped_column(
        String(100), nullable=False, default=lambda: os.getenv(
            "SERVICE_VERSION", os.getenv("RENDER_GIT_COMMIT", "development")
        )
    )
    schema_version: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    timestamp: Mapped[Optional[datetime]] = mapped_column(DateTime, default=utc_now, index=True)

    # Relationship
    user = relationship("User")


class CharacterLog(Base):
    """Per-character action log: HP changes, spell casts, skill rolls, etc."""
    __tablename__ = "character_logs"

    id = mapped_column(Integer, primary_key=True, index=True)
    character_id: Mapped[str] = mapped_column(String(36), ForeignKey("session_characters.character_id"), nullable=False, index=True)
    session_id: Mapped[int] = mapped_column(Integer, ForeignKey("game_sessions.id"), nullable=False)
    user_id: Mapped[int] = mapped_column(Integer, nullable=False)
    # E.g. 'hp_change', 'spell_cast', 'slot_recovered', 'long_rest', 'skill_roll', 'item_change'
    action_type: Mapped[str] = mapped_column(String(50), nullable=False)
    description: Mapped[str] = mapped_column(String(500), nullable=False)
    created_at: Mapped[Optional[datetime]] = mapped_column(DateTime, default=utc_now, index=True)


class ChatMessage(Base):
    """Persisted session chat message."""
    __tablename__ = "chat_messages"
    __table_args__ = (
        UniqueConstraint(
            "session_id",
            "user_id",
            "client_operation_id",
            name="uq_chat_sender_operation",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    message_id: Mapped[str] = mapped_column(String(64), unique=True, index=True, nullable=False)
    client_operation_id: Mapped[str] = mapped_column(String(64), nullable=False)
    session_id: Mapped[int] = mapped_column(Integer, ForeignKey("game_sessions.id"), nullable=False, index=True)
    user_id: Mapped[Optional[int]] = mapped_column(Integer, ForeignKey("users.id"), nullable=True, index=True)
    username: Mapped[Optional[str]] = mapped_column(String(100), nullable=True)
    channel: Mapped[str] = mapped_column(String(20), default="public", nullable=False)
    recipient_user_id: Mapped[Optional[int]] = mapped_column(Integer, ForeignKey("users.id"), nullable=True, index=True)
    table_id: Mapped[Optional[str]] = mapped_column(String(36), nullable=True, index=True)
    text: Mapped[str] = mapped_column(Text, nullable=False)
    message_json: Mapped[str] = mapped_column(Text, nullable=False)
    system_event_json: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    attachments_json: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    client_timestamp: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    redacted_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    redacted_by_user_id: Mapped[Optional[int]] = mapped_column(
        Integer, ForeignKey("users.id"), nullable=True
    )
    deleted_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True)
    deleted_by_user_id: Mapped[Optional[int]] = mapped_column(
        Integer, ForeignKey("users.id"), nullable=True
    )
    moderation_reason: Mapped[Optional[str]] = mapped_column(String(500), nullable=True)
    created_at: Mapped[Optional[datetime]] = mapped_column(DateTime, default=utc_now, index=True)

    session = relationship("GameSession", back_populates="chat_messages")
    user = relationship("User", foreign_keys=[user_id])
    recipient = relationship("User", foreign_keys=[recipient_user_id])

    def to_dict(self) -> dict:
        # Old message_json contains client-controlled fields. None of them own
        # identity, moderation, pagination, text, or server-event provenance.
        timestamp = self.client_timestamp
        if isinstance(timestamp, bool) or not isinstance(timestamp, (int, float)) or not math.isfinite(timestamp):
            timestamp = self.created_at.replace(tzinfo=UTC).timestamp() * 1000 if self.created_at else 0
        message = {
            "id": self.message_id, "client_operation_id": self.client_operation_id,
            "server_cursor": self.id, "user": self.username or "Unknown",
            "user_id": self.user_id, "text": self.text, "timestamp": timestamp,
            "channel": self.channel,
        }
        if self.created_at:
            message["created_at"] = self.created_at.isoformat()
        if self.table_id:
            message["table_id"] = self.table_id
        if self.recipient_user_id is not None:
            message["recipient_user_id"] = self.recipient_user_id
        if self.deleted_at is not None:
            message.update(text="[message deleted]", deleted=True,
                           deleted_at=self.deleted_at.isoformat(), deleted_by_user_id=self.deleted_by_user_id)
        elif self.redacted_at is not None:
            message.update(text="[message redacted]", redacted=True,
                           redacted_at=self.redacted_at.isoformat(), redacted_by_user_id=self.redacted_by_user_id)
        else:
            if self.attachments_json:
                try:
                    attachments = json.loads(self.attachments_json)
                    if isinstance(attachments, list):
                        message["attachments"] = attachments
                except (TypeError, ValueError):
                    pass
            if self.system_event_json:
                try:
                    event = json.loads(self.system_event_json)
                    if isinstance(event, dict) and event.get("schemaVersion") == 1 and event.get("type") == "character_roll":
                        message.update(kind="system", system_event=event)
                except (TypeError, ValueError):
                    pass
        if self.moderation_reason:
            message["moderation_reason"] = self.moderation_reason
        return message


class PaintStroke(Base):
    """Persistent paint stroke — per-table freehand drawing layer."""
    __tablename__ = "paint_strokes"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    stroke_id: Mapped[str] = mapped_column(String(36), unique=True, index=True, nullable=False)  # UUID
    table_id: Mapped[str] = mapped_column(String(36), ForeignKey("virtual_tables.table_id"), nullable=False, index=True)
    created_by: Mapped[Optional[int]] = mapped_column(Integer, ForeignKey("users.id"), nullable=True)
    stroke_data: Mapped[str] = mapped_column(Text, nullable=False)  # JSON blob from WASM
    created_at: Mapped[Optional[datetime]] = mapped_column(DateTime, default=utc_now)

    table = relationship("VirtualTable", back_populates="paint_strokes", foreign_keys=[table_id])
    creator = relationship("User", foreign_keys=[created_by])

    def to_dict(self) -> dict:
        return {
            'stroke_id': self.stroke_id,
            'table_id': self.table_id,
            'created_by': self.created_by,
            'stroke_data': self.stroke_data,
            'created_at': self.created_at.isoformat() if self.created_at else None,
        }


class PaintState(Base):
    """Table-scoped revision and z-order allocator for paint objects."""
    __tablename__ = "paint_state"
    __table_args__ = (
        CheckConstraint("revision >= 0", name="revision_nonnegative"),
        CheckConstraint("next_z_order >= 1", name="next_z_order_positive"),
    )

    table_id: Mapped[str] = mapped_column(
        String(36),
        ForeignKey("virtual_tables.table_id", ondelete="CASCADE"),
        primary_key=True,
    )
    revision: Mapped[int] = mapped_column(
        BigInteger, nullable=False, default=0, server_default="0"
    )
    next_z_order: Mapped[int] = mapped_column(
        BigInteger, nullable=False, default=1, server_default="1"
    )

    table = relationship("VirtualTable", back_populates="paint_state")


class PaintObject(Base):
    """Validated, independently editable object on a virtual table."""
    __tablename__ = "paint_objects"
    __table_args__ = (
        CheckConstraint(
            "kind IN ('freehand', 'line', 'rectangle', 'square', 'ellipse', 'circle')",
            name="kind_supported",
        ),
        CheckConstraint("version >= 1", name="version_positive"),
        CheckConstraint("z_order >= 1", name="z_order_positive"),
        UniqueConstraint("table_id", "z_order", name="uq_paint_object_table_z_order"),
        Index("ix_paint_objects_table_z_order_id", "table_id", "z_order", "id"),
        Index("ix_paint_objects_table_id_id", "table_id", "id"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    table_id: Mapped[str] = mapped_column(
        String(36),
        ForeignKey("virtual_tables.table_id", ondelete="CASCADE"),
        nullable=False,
    )
    kind: Mapped[str] = mapped_column(String(20), nullable=False)
    geometry: Mapped[dict] = mapped_column(JSON_DOCUMENT, nullable=False)
    transform: Mapped[dict] = mapped_column(JSON_DOCUMENT, nullable=False)
    style: Mapped[dict] = mapped_column(JSON_DOCUMENT, nullable=False)
    created_by: Mapped[int] = mapped_column(
        Integer, ForeignKey("users.id"), nullable=False
    )
    version: Mapped[int] = mapped_column(
        Integer, nullable=False, default=1, server_default="1"
    )
    z_order: Mapped[int] = mapped_column(BigInteger, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, default=utc_now
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, default=utc_now, onupdate=utc_now
    )

    table = relationship("VirtualTable", back_populates="paint_objects")
    creator = relationship("User", foreign_keys=[created_by])


class PaintOperationResult(Base):
    """Durable result for idempotent paint command retries."""
    __tablename__ = "paint_operation_results"
    __table_args__ = (
        Index("ix_paint_operation_results_created_at", "created_at"),
    )

    table_id: Mapped[str] = mapped_column(
        String(36),
        ForeignKey("virtual_tables.table_id", ondelete="CASCADE"),
        primary_key=True,
    )
    actor_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("users.id", ondelete="CASCADE"), primary_key=True
    )
    operation_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    request_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    result_json: Mapped[dict] = mapped_column(JSON_DOCUMENT, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, default=utc_now
    )

    table = relationship("VirtualTable", back_populates="paint_operation_results")
    actor = relationship("User", foreign_keys=[actor_id])


class CanvasCommandJournal(Base):
    """Durable actor/table-scoped editor receipts and reversible object deltas."""
    __tablename__ = "canvas_command_journal"
    __table_args__ = (
        UniqueConstraint("table_id", "actor_id", "operation_id", name="uq_canvas_command_operation"),
        Index("ix_canvas_command_scope", "table_id", "actor_id", "id"),
        Index("ix_canvas_command_created_at", "created_at"),
    )
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    table_id: Mapped[str] = mapped_column(String(36), ForeignKey("virtual_tables.table_id", ondelete="CASCADE"), nullable=False)
    actor_id: Mapped[int] = mapped_column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    operation_id: Mapped[str] = mapped_column(String(36), nullable=False)
    kind: Mapped[str] = mapped_column(String(16), nullable=False)
    state: Mapped[str] = mapped_column(String(16), nullable=False)
    request_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    result_json: Mapped[dict] = mapped_column(JSON_DOCUMENT, nullable=False)
    changes: Mapped[Optional[list]] = mapped_column(JSON_DOCUMENT, nullable=True)
    changes_bytes: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, default=utc_now)


class SharedMeasurement(Base):
    """A completed line or shape shared on one virtual table."""
    __tablename__ = "shared_measurements"
    __table_args__ = (
        UniqueConstraint(
            "table_id",
            "measurement_id",
            name="uq_shared_measurement_table_id",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    measurement_id: Mapped[str] = mapped_column(String(64), nullable=False)
    table_id: Mapped[str] = mapped_column(
        String(36),
        ForeignKey("virtual_tables.table_id"),
        nullable=False,
        index=True,
    )
    created_by: Mapped[int] = mapped_column(
        Integer, ForeignKey("users.id"), nullable=False
    )
    kind: Mapped[str] = mapped_column(String(20), nullable=False)
    measurement_data: Mapped[str] = mapped_column(Text, nullable=False)
    created_at: Mapped[Optional[datetime]] = mapped_column(
        DateTime, default=utc_now
    )
    updated_at: Mapped[Optional[datetime]] = mapped_column(
        DateTime, default=utc_now, onupdate=utc_now
    )

    table = relationship("VirtualTable", back_populates="shared_measurements")
    creator = relationship("User", foreign_keys=[created_by])

    def to_dict(self) -> dict:
        return {
            "measurement_id": self.measurement_id,
            "table_id": self.table_id,
            "created_by": self.created_by,
            "kind": self.kind,
            "measurement": json.loads(self.measurement_data),
            "created_at": self.created_at.isoformat() if self.created_at else None,
            "updated_at": self.updated_at.isoformat() if self.updated_at else None,
        }


class TableDeletionTombstone(Base):
    """Retire a global table identity for the retained session's lifetime."""
    __tablename__ = "table_deletion_tombstones"

    table_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    session_id: Mapped[int] = mapped_column(ForeignKey("game_sessions.id", ondelete="CASCADE"), nullable=False, index=True)
    deleted_by: Mapped[Optional[int]] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    deleted_at: Mapped[datetime] = mapped_column(DateTime, default=utc_now, nullable=False)


class SessionOperationReceipt(Base):
    """Retained outcome of one actor's accepted session operation."""
    __tablename__ = "session_operation_receipts"
    __table_args__ = (
        UniqueConstraint("session_id", "actor_id", "domain", "operation_id", name="uq_session_operation"),
        Index("ix_session_operation_created", "session_id", "created_at"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    session_id: Mapped[int] = mapped_column(ForeignKey("game_sessions.id", ondelete="CASCADE"), nullable=False)
    actor_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    domain: Mapped[str] = mapped_column(String(32), nullable=False)
    operation_id: Mapped[str] = mapped_column(String(128), nullable=False)
    request_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    result_json: Mapped[dict] = mapped_column(JSON().with_variant(JSONB(), "postgresql"), nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utc_now, nullable=False)


class PaintTemplate(Base):
    """A reusable paint template shared by one game session."""
    __tablename__ = "paint_templates"
    __table_args__ = (
        UniqueConstraint(
            "session_id",
            "template_id",
            name="uq_paint_template_session_id",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    template_id: Mapped[str] = mapped_column(String(64), nullable=False)
    session_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("game_sessions.id"), nullable=False, index=True
    )
    created_by: Mapped[int] = mapped_column(
        Integer, ForeignKey("users.id"), nullable=False
    )
    name: Mapped[str] = mapped_column(String(100), nullable=False)
    description: Mapped[Optional[str]] = mapped_column(String(500), nullable=True)
    strokes_json: Mapped[str] = mapped_column(Text, nullable=False)
    thumbnail: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    created_at: Mapped[Optional[datetime]] = mapped_column(
        DateTime, default=utc_now
    )
    updated_at: Mapped[Optional[datetime]] = mapped_column(
        DateTime, default=utc_now, onupdate=utc_now
    )

    session = relationship("GameSession", back_populates="paint_templates")
    creator = relationship("User", foreign_keys=[created_by])

    def to_dict(self) -> dict:
        strokes = json.loads(self.strokes_json)
        return {
            "id": self.template_id,
            "name": self.name,
            "description": self.description,
            "strokes": strokes,
            "thumbnail": self.thumbnail,
            "created_by": self.created_by,
            "created": self.created_at.isoformat() if self.created_at else None,
            "updated": self.updated_at.isoformat() if self.updated_at else None,
            "strokeCount": len(strokes),
        }
