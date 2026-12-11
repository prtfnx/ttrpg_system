# Database schema

Selection preferences live on `game_players.selection_mode`. Migration
`0011_selection_preferences` initializes existing and new memberships to
`separate`. The authenticated member can read or replace their own mode through
`GET`/`PUT /game/api/sessions/{session_code}/selection-preference`; only `separate`
and `combined` are accepted. Preferences are independent across users and game
sessions. The existing membership-table writer guard covers these updates.
Leaving/removing a membership removes its preference with that membership.

Audience: contributors changing persistence, migrations, or server state.

Status: partial. This page describes the current model families and migration
flow. It is not a complete column-by-column schema.

Last source audit: 2026-11-24

## Source of truth

SQLAlchemy models live in `apps/server/database/models.py`.

Database setup lives in `apps/server/database/database.py`.

Database CRUD and helpers live in:

- `apps/server/database/crud.py`
- `apps/server/database/session_utils.py`
- `apps/server/service/combat_persistence_service.py`
- `apps/server/service/asset_manager.py`

Alembic revisions live in `apps/server/database/alembic/versions/`.

## Database URL

`DATABASE_URL` controls normal application connections.
`DATABASE_MIGRATION_URL` optionally supplies a separate schema-owner connection
for Alembic.

If it is unset in development, the server uses local SQLite:

```text
apps/server/ttrpg.db
```

Production requires PostgreSQL. Render startup applies `alembic upgrade head`
and production startup verifies that the database and repository Alembic heads
match. `Base.metadata.create_all()` is limited to isolated tests.

Provider `postgresql://` URLs are normalized to SQLAlchemy's Psycopg 3 driver.
PostgreSQL connections use a bounded `QueuePool` with `pool_pre_ping` so an
idle connection discarded while Neon compute sleeps is replaced on checkout.
This does not retry a transaction interrupted after it started.

## Hosted persistence flow

```text
HTTP routes / WebSocket handlers / services
                   |
                   v
          SQLAlchemy SessionLocal
                   |
                   v
        Psycopg 3 pooled connection
                   |
                   v
             Neon PostgreSQL
          /                    \
relational game state       asset metadata
                                  |
                                  v
                         Cloudflare R2 bytes
```

Alembic, not application request code, owns schema changes. The Render startup
wrapper uses the migration connection, takes a PostgreSQL advisory lock,
upgrades and verifies the schema, disposes that engine, and only then starts
the runtime application.

## Current model families

| Table | Model | Purpose |
| --- | --- | --- |
| `users` | `User` | account identity, password hash, verification, Google id, session version, nullable guest expiry |
| `application_writer_state` | `ApplicationWriterState` | singleton owner token and generation fencing process writes |
| `game_sessions` | `GameSession` | session metadata, owner, session code, ban list, rules JSON, game mode |
| `game_players` | `GamePlayer` | user membership in a session, role, connection state, active table |
| `virtual_tables` | `VirtualTable` | persisted table state, dimensions, position, layers, lighting, grid, terrain, cover, deferred DM preview |
| `entities` | `Entity` | table sprites/tokens, ownership, character link, transform, vision, token stats |
| `assets` | `Asset` | uploaded asset metadata and R2 object references |
| `session_assets` | `SessionAsset` | session visibility and display names for global R2 assets |
| `asset_upload_intents` | `AssetUploadIntent` | durable staged-upload confirmation state |
| `asset_deletion_jobs` | `AssetDeletionJob` | retryable R2 deletion outbox state |
| `asset_rate_limit_buckets` | `AssetRateLimitBucket` | shared per-user upload/download token buckets |
| `asset_quota_state` | `AssetQuotaState` | singleton lock row for plan-wide storage reservations |
| `session_characters` | `SessionCharacter` | character JSON blobs scoped to a session |
| `character_permissions` | `CharacterPermission` | explicit character sharing and control grants |
| `character_drafts` | `CharacterDraft` | resumable, versioned character-creation drafts |
| `session_invitations` | `SessionInvitation` | invite code, role, limits, expiry, active state |
| `email_verification_tokens` | `EmailVerificationToken` | signup verification token state |
| `password_reset_tokens` | `PasswordResetToken` | password reset token hashes and expiry |
| `pending_email_changes` | `PendingEmailChange` | pending email-change token hashes and expiry |
| `combat_encounters` | `CombatEncounter` | current combat snapshot by encounter |
| `combat_actions` | `CombatActionJournal` | accepted combat command journal and idempotency key |
| `choice_encounters` | `ChoiceEncounter` | current lightweight choice-encounter snapshot |
| `choice_encounter_events` | `ChoiceEncounterEvent` | append-only accepted choice transitions |
| `walls` | `Wall` | persistent wall/door segments for movement, light, sight, and sound |
| `audit_logs` | `AuditLog` | security and audit events |
| `character_logs` | `CharacterLog` | per-character action log entries |
| `session_operation_receipts` | `SessionOperationReceipt` | retained accepted outcomes by numeric session, actor, domain and original request identity |
| `table_deletion_tombstones` | `TableDeletionTombstone` | retired global table identities, retained with the session even after deleting actor/receipt history |
| `chat_messages` | `ChatMessage` | persisted session chat messages |
| `paint_strokes` | `PaintStroke` | read-only legacy source retained for verified cutover and rollback |
| `paint_state` | `PaintState` | authoritative per-table paint revision and z-order allocator |
| `paint_objects` | `PaintObject` | typed, versioned, independently editable paint objects |
| `paint_operation_results` | `PaintOperationResult` | idempotent paint mutation results by table, actor, and operation |
| `shared_measurements` | `SharedMeasurement` | persisted completed measurements |
| `paint_templates` | `PaintTemplate` | read-only legacy templates retained after lossless export |

## Important relationships

- `GameSession.owner_id` points to `User`.
- `GamePlayer` joins users to sessions and stores the session role.
- `VirtualTable.session_id` points to `GameSession`.
- `Entity.table_id` points to `VirtualTable.id`.
- `Wall.table_id`, `PaintObject.table_id`, `PaintState.table_id`, and the
  retained `PaintStroke.table_id` point to `VirtualTable.table_id`.
- `Entity.character_id` can point to `SessionCharacter.character_id`.
- `CombatActionJournal.encounter_id` points to
  `CombatEncounter.encounter_id`.

Several gameplay fields are JSON strings in the database. Examples include
session rules, table layer settings, combatants, action logs, terrain, cover,
character data, chat message payloads, and paint-object geometry/style data.

## Combat persistence

Accepted combat commands are persisted through
`CombatPersistenceService.persist_accepted`.

The service:

- finds duplicate commands by `encounter_id`, requester key, and `sequence_id`;
- creates or updates a `combat_encounters` snapshot;
- increments `state_version`;
- appends a `combat_actions` row with command payload, result payload,
  state-before JSON, state-after hash, and creator.

The `combat_actions` table has a uniqueness constraint on
`encounter_id`, `requester_key`, and `sequence_id`.

## Asset persistence

Asset metadata is stored in `assets`. Upload reservations live in
`asset_upload_intents`, shared short-window request budgets live in
`asset_rate_limit_buckets`, and `asset_quota_state` serializes the plan-wide
confirmed-plus-pending byte ceiling. `asset_deletion_jobs` keeps final-object
deletion recoverable when R2 is unavailable.

R2 object operations are handled by `R2AssetManager`; server-side upload,
download, validation, and permission behavior is coordinated by
`ServerAssetManager`.

The database stores metadata such as:

- original asset name;
- R2 asset id;
- content type;
- file size;
- xxHash;
- uploader and session links;
- R2 key and bucket.

## Migrations

Alembic revisions live under:

```text
apps/server/database/alembic/versions/
```

The PostgreSQL baseline is `0001_postgresql_baseline`; incremental revisions
through the current `0019_combat_hp_offers` head add later behavior.
`0007_demo_guest_expiry` adds guest expiry and revokes the legacy demo host;
`0008_application_writer` seeds the owner record and installs PostgreSQL
statement triggers. `0009_table_previews` adds `preview_image`, `preview_etag`,
and `preview_updated_at` to `virtual_tables`. The image column is deferred by
the ORM so ordinary table reads do not load preview bytes.
`0010_paint_objects` adds three writer-fenced tables with JSONB documents on
PostgreSQL and JSON-compatible storage on SQLite. It seeds revision state for
existing tables; application table creation seeds new rows in the same
transaction. The active application reads and writes `paint_objects` through
revisioned snapshots/events. Legacy `paint_strokes` remains read-only for the
verified maintenance cutover and rollback window. There are
36 application model tables, plus Alembic's revision ledger.
`0011_selection_preferences` adds selection preferences, and
`0012_canvas_command_journal` adds durable canvas/sprite receipts.
`0013_session_operation_receipts` adds a writer-fenced receipt table with a
unique `(session_id, actor_id, domain, operation_id)` scope and session/creation
index. Its JSON/JSONB result is a bounded outcome, not a character snapshot.
Receipts persist for the retained session lifetime; there is no age-based
pruning or receipt-expiry retry window. Deleting the session or actor cascades
its receipts. A migration downgrade drops this evidence and therefore ends the
supported retry history; do not replay old operation identities after such a downgrade.
`0014_table_deletion_tombstones` adds a writer-fenced retirement table. Its
global table UUID is the primary key; session deletion cascades retirement,
while deleting the actor sets `deleted_by` to null. New snapshot/create adapters
reject retired identities even after process restart or actor receipt cleanup.
Retirement is committed with deletion and is not expired by age. It does not
backfill deletions accepted before this feature.
Alembic records the deployed revision in `alembic_version`. The old numbered
SQLite runner and ledger were retired; they are not an upgrade path for
existing SQLite files.

## Change checklist

1. Update the SQLAlchemy model.
2. Add or update CRUD/session helper behavior.
3. Generate and review an incremental Alembic revision.
4. Update tests for model, CRUD, route, or protocol behavior.
5. Update references for environment, protocol, or feature behavior if the
   persisted contract changed.
6. For combat persistence changes, update
   [Combat commands](COMBAT_COMMANDS.md) if command idempotency, rollback, or
   journal behavior changes.

## Snapshot and writer contracts

Table snapshots commit table fields, entities, and walls atomically. Entity
identity checks prevent a table snapshot from taking over another table's
sprite. Table hydration preserves grid, snap, background, lighting, and unit
settings. Other resource services retain their own transaction boundaries.

Every PostgreSQL game-data table has `application_writer_guard`; the singleton
coordination table is excluded. New tables need an explicit trigger migration;
autogenerate/model drift checks do not verify triggers. See
[Persistence and application ownership](../explanation/PERSISTENCE_AND_WRITER_OWNERSHIP.md)
and [Add a database migration](../how-to/ADD_DATABASE_MIGRATION.md).

Revision `0015_table_settings_revision` adds non-null
`virtual_tables.settings_revision`, initialized to zero for existing tables.
The existing table writer guard covers it. This durable counter orders settings
state independently of actor receipt retention; it does not backfill historical
request receipts. Deploy the migration before code that reads this field.
Downgrading drops the counter while preserving settings values, so it discards
revision ordering evidence. Preserve revision state with receipts in backups.


Revision `0016_chat_system_events` adds nullable `chat_messages.system_event_json`.
Only server-generated rolls populate it. Canonical columns own identity, text,
cursors and moderation in delivered history; legacy `message_json` cannot grant
system-event provenance. Existing unverified roll rows retain plain saved text.

Revision `0017_pending_combat_movement` adds nullable
`combat_encounters.pending_movement_json`. It retains the held move, its requesting
user, ordered canonical reaction triggers and deadlines. Accepted reaction state,
combat effects, completed token movement and journal receipts share the combat
acceptance transaction. Both current and legacy snapshot persistence paths retain
this field, and restore supplies it to the combat domain. Public projections
expose only the authorized summary/prompt contract, never this stored document.

Revision `0018_combat_move_effects` adds nullable
`combat_actions.movement_effects_json`. New accepted moves store their ordered
table and token identities, layer, obstacle type, and before/after positions and
geometry here. Revert stores its own inverse effects in the same transaction
as the token updates and encounter snapshot. This recovery data is private.
Existing rows retain their receipts and have a null movement-effects field.

Revision `0019_combat_hp_offers` adds nullable
`session_characters.combat_hp_offer`. It holds the latest eligible completed
encounter ID and final HP for one character. Ending combat records the offer
with the encounter snapshot. An owner save clears it with the sheet write,
linked-token updates, and receipt. Existing character rows begin with no
pending offer.
