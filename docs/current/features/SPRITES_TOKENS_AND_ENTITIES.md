# Sprites, tokens, and entities

Audience: contributors changing token placement, sprite updates, text sprites,
character-token links, or vision fields on tokens.

Status: usable.

Last source audit: 2026-10-06

## Source owners

- `apps/server/service/protocol/sprites.py`: sprite create, move, resize,
  rotate, update, delete, preview, compendium sprite, and sprite request
  handlers.
- `apps/server/database/models.py`: `Entity` persistence for sprites/tokens.
- `apps/server/service/canvas_persistence_service.py`: thread-ready sprite
  quota, movement-policy, and character-link fallbacks.
- `apps/web-ui/src/store.ts`: browser sprite list, sprite update helpers,
  ownership checks, and active table context.
- `apps/web-ui/src/features/canvas/components/EntitiesPanel.tsx`: entity list
  and canvas-side entity controls.
- `apps/web-ui/src/features/canvas/components/TokenConfigModal.tsx`: token
  stats, ownership, character link, aura, and vision settings.
- `apps/web-ui/src/features/canvas/components/TextSprite/`: text sprite create,
  edit, descriptor validation and acknowledged command submission. Deletion
  uses the normal sprite command, not a separate text persistence path.
- `apps/web-ui/src/lib/websocket/clientProtocol.ts`: sprite protocol senders
  and incoming event handlers.
- `packages/rust-core/src/actions/sprite_ops.rs`: WASM-side sprite actions.
- `packages/rust-core/src/rendering/sprite_manager.rs` and
  `packages/rust-core/src/render/sprites.rs`: sprite rendering.

## What the feature does

The tools panel distinguishes **Table objects / obstacles**, **Paint** and
**Text sprite**. DMs retain rectangle/circle/line objects because the Obstacles
layer contributes light and vision geometry; decorative paint does not.
Object color, opacity and fill use the existing shape-style runtime method.
The unused duplicate drawing panel and disconnected brush-size control are
not exposed. Text authoring is available to interactive roles, and editing is
available from normal selection. Legacy browser-only text helper components
are not exported from the active canvas barrels or used by the authoring flow.

Sprites are the renderable objects on a table. Tokens are sprites with gameplay
meaning: character links, HP/AC, control ownership, aura fields, and vision
fields. The server stores these as `Entity` rows and treats the server-side
table actions as the persistence boundary.

Text sprites are normal authoritative sprites. The server validates their
versioned descriptor and stores it in `Entity.entity_metadata`; `__TEXT__` is
their procedural texture marker, not an uploaded image or a local texture ID.
Creation uses `sprite_create`. Editing uses `sprite_update` with
`expected_text_revision`; the server increments `text_revision` and rejects
stale edits without mutating or broadcasting. Successful responses carry the
accepted metadata and dimensions. Existing `is_text` metadata is normalized
when read or edited. No extra text table or database column is required.

The shared contract is `packages/core-table/protocol/text_sprite.schema.json`.
It bounds text to 4096 characters and 32 lines, font size to 8–128, metadata
to 32 KiB and dimensions to 4096 world units. It accepts plain Unicode text,
hex color, generic sans/serif/monospace typefaces, normal/italic style,
regular/bold weight, a syntactic language tag and automatic/LTR/RTL direction.
Language informs shaping; it does not translate text. Text cannot be an
obstacle or light and is restricted to Map, Tokens and DM layers.

`textSpriteModel.ts` validates the same generated contract with an ahead-of-time
validator emitted by `scripts/message-validator-plugin.ts`; browser validation
does not require `unsafe-eval`. It adapts legacy text to the same descriptor.
Canvas shapes Unicode after fonts settle, measures ink overhangs and multiline
baselines, and uses explicit language/direction. Raster textures are bounded to
1024 pixels per edge and 262144 pixels total; DPR changes raster resolution,
not persisted world dimensions. Generic fonts use platform fallback, so glyph
availability and pixel-identical appearance across operating systems are not
guaranteed. Rotation stays in the sprite transform, not in the texture.

`TextSpriteTextureService` owns one derived `text:{table}:{sprite}` texture per
resident text sprite. It deduplicates descriptors, waits for image decoding,
and ignores stale asynchronous work after edits, removal, table changes or
renderer replacement. `retain` and `dispose` release owned GPU textures.
Only confirmed metadata enters this service; local authoring drafts never do.

`SpriteSyncService` reconstructs text on create, response and accepted update
events. It uses normal sprite transforms and ownership, preserves other entity
fields during text edits, and does not request an asset URL for derived text.
Procedural lines also retain their saved endpoint direction; shape color, fill
and opacity are restored from metadata rather than defaulting to white.

Complete snapshots classify text and rectangle/circle/line objects for the
same runtime reconstruction path. `TableSyncService` releases textures that
belong to the previous table before applying the new snapshot. The browser
retains server dimensions, descriptors and ownership; it does not substitute
a stale PNG asset or browser-local texture ID during reload.

Sprite protocol and store rotations are degrees; Rust sprite transforms are
radians. `SpriteSyncService` and ordinary snapshot payloads convert at the
render boundary, while store values and rollback seeds remain degrees.
Procedural post-staging preserves saved world anchors and obstacle geometry.
Paint has a separate radians-based transform contract; do not mix its angles
with sprite protocol values.

`TableSyncService` forwards normalized procedural coordinates as world `x/y`
and retains obstacle geometry. The two-client WebGL text regression restores
from a full saved table snapshot, verifies the saved anchor, and applies the
accepted edit on both renderers.

Line and polygon obstacle vertices are persisted in world coordinates.
`VirtualTable.move_entity` translates that geometry together with the accepted
anchor, after occupancy checks. Reloading a moved line therefore restores its
new endpoints instead of its creation location. Shape persistence regressions
cover normal server creation, style metadata and database reload.

Wire obstacle metadata remains `unknown` at the incoming payload boundary.
`SpriteSyncService` normalizes JSON/object records and checks finite line
endpoints before reading geometry. Table post-staging forwards that wire data
without pretending an unvalidated record is a typed editor object.

## Linked stat authority

Stat ownership checked against source on 2026-11-11:

| Field | Authority and edit path |
| --- | --- |
| Linked persistent HP, max HP, AC | Character `data.stats`; the token panel sends a versioned `character_update`, which commits the source and every persisted linked projection together. |
| Unlinked token HP, max HP, AC | Independent token fields accepted through sprite commands. |
| Character link | Sprite acceptance validates an active, editable character in the same numeric session and copies its current canonical stats in the token/journal transaction. |
| Active encounter HP and resources | Combat snapshot/journal commands; the token panel edits persistent character stats and does not change encounter resources. Completion does not automatically write encounter HP back to the character. |

Independent stat changes on an existing link reject the complete sprite edit.
There is no second reverse character transaction. A new binding copies saved
source values, including zero and null, rather than applying supplied stat hints
to the source. Explicit detach retains independent token values and never falls
back to the old character. Binding requires character edit authority; controlling
an already linked token still permits normal movement under sprite permissions.

The browser installs accepted partial HP/max-HP/AC and character-link values from
both `success` receipts and `sprite_update` events directly into its store. This
works with a detached renderer, clears explicit nulls, respects active-table
scope, and does not issue another sprite write. Character deltas merge nested
data rather than replacing the full sheet.

Regressions: `test_character_token_binding.py`, `test_sprite_editor_protocol.py`,
`TokenConfigModal.test.tsx`, and `clientProtocol.test.ts`. Legacy divergent rows,
flat NPC sources, specialized compendium creation, PostgreSQL execution, and
served multiplayer qualification remain separate release work.

## Protocol messages

Current sprite messages:

- `sprite_create`
- `sprite_update`
- `sprite_remove`
- `sprite_move`
- `sprite_scale`
- `sprite_rotate`
- `sprite_request`
- `sprite_response`
- `sprite_data`
- `sprite_drag_preview`
- `sprite_resize_preview`
- `sprite_rotate_preview`
- `compendium_sprite_add`
- `compendium_sprite_update`
- `compendium_sprite_remove`

Direct `sprite_response` replies for creation, movement, resizing, rotation and
removal carry the originating `table_id`. A late success can confirm a pending
action after switching tables. Only replies for the active table update its
canvas, including the case where both tables contain the same sprite ID.

Nested sprite operations inside `sprite_update` are rejected. Use the dedicated
sprite messages. Every persistent sprite mutation and compendium sprite
mutation requires a non-empty top-level `table_id`; the server rejects missing
IDs instead of routing the request to an implicit table.

## Authority rules

Server handlers enforce the role rules:

- Spectators cannot create, move, resize, rotate, or update sprites.
- Non-DM users can create sprites only on non-DM layers and are limited by
  `get_sprite_limit()`. Quotas combine controlled sprites in loaded live tables
  with persisted sprites from unloaded tables in the authenticated session.
  Loaded tables are excluded from the database count, so accepted but unsaved
  creations and deletions are counted once. Database controller matching is exact.
- DMs can create sprites on DM layers; non-DMs cannot.
- DM-created sprites get an empty `controlled_by` list.
- Player-created sprites are controlled by the creating user.
- Non-DM users can move, resize, rotate, and update only sprites they control.
- Sprite deletion is DM-only.
- Combat token movement is rejected unless it goes through
  `combat_command`, except for the DM table-edit override.

Preview messages are live UI hints. The server broadcasts drag, resize, or
rotate samples after checking control. Only committed operations write sprite
state. The canvas drops pending samples on a table switch and cancels the
matching sprite and operation when a gesture commits. The transport coalesces
samples by table, sprite, and operation, drops expired sprite previews before
sending, and discards queued previews when the socket is lost. WASM preview
events carry the ID of the rendered table. The browser drops samples while
the renderer and selected table disagree. Reloading the canonical sprite
snapshot cancels active preview timers while retaining the sequence and
commit information used to reject late samples.

## Persistence

`Entity` stores the durable sprite/token fields:

- `sprite_id`, table relation, name, layer, image URL, position, size, scale,
  and rotation;
- `character_id` for linked session characters;
- `controlled_by` as JSON;
- HP, max HP, AC, aura fields, obstacle metadata, and arbitrary metadata;
- vision fields: `vision_radius`, `has_darkvision`,
  `darkvision_radius`, plus unit-based variants.

Database-backed `handle_sprite_update()` does not reverse-write linked stats.
Linked values use atomic `character_update` acceptance and projections; independent
linked sprite stat edits reject. Active encounter identity/stat/deletion fences
also apply to raw commands, as described below.

Character-to-token stat events use the same role/layer-filtered delivery as
other sprite events. Loaded tokens use their current authoritative live layer;
unloaded tokens use the detached layer returned by the persistence transaction.
Private-layer token identities and stats are not sent to roles that cannot see
that layer. Synchronization still updates every linked token in the session.

Sprite-limit counts, uncached movement rules, and durable character-link
fallbacks run in worker threads. Each helper creates and closes its own ORM
session and returns only plain values to the async protocol handler.

## Browser and WASM flow

For the user workflow, see [Create and edit text sprites](../how-to/CREATE_AND_EDIT_TEXT_SPRITES.md).

The browser store owns the React-visible sprite array and permission helpers.
Protocol handlers update store state and dispatch DOM events such as
`sprite-created`, `sprite-moved`, and `sprite-removed`.

React entity lists read only this authoritative store array. They do not query
the renderer as a second source of entity truth. Complete table hydration
normalizes one snapshot, updates the store, and sends the corresponding render
payload through `TableSyncService`.

WASM owns render-time sprite state. React reaches it through `WasmRuntime` and
the render engine, not by importing generated bindings in feature code.

## Tests to run

- `apps/server/tests/unit/test_sprites_protocol.py`
- `apps/server/tests/unit/test_text_sprites.py`
- `apps/server/tests/unit/test_canvas_persistence_service.py`
- `apps/server/tests/unit/test_movement_validator.py`
- `apps/web-ui/src/lib/websocket/__tests__/clientProtocol.test.ts`
- `apps/web-ui/src/features/entities/components/EntitiesPanel/__tests__/`
- `apps/web-ui/src/features/canvas/components/__tests__/TokenConfigModal.test.tsx`
- `apps/web-ui/src/features/canvas/components/TextSprite/__tests__/`
- `packages/rust-core/tests/wasm_browser.rs`
- `packages/rust-core/tests/wasm_node.rs`

Run server tests for permission or persistence changes. Run browser tests for
store, modal, protocol, and text sprite behavior. Run Rust/WASM tests when
render-engine sprite behavior changes.

## Known edges

- The code still accepts both snake_case and camelCase sprite fields in some
  browser-side paths. Keep server persistence canonical when adding fields.
- Vision and lighting use token fields, but the actual visibility computation
  is in the lighting/fog feature boundary.

## Identity, visibility, and renderer input

Client-proposed sprite IDs are not authority. Creation rejects collisions;
snapshot persistence scopes existing entity ownership to the intended table
and session and rejects cross-table reuse instead of updating another token.
Imported tables and duplicate IDs are subject to the same checks. The protocol
does not universally replace client IDs with server-generated IDs.

Requests resolve sprites through the domain entity index rather than treating
layers as nested sprite dictionaries. A missing or inaccessible sprite fails
closed. Every sprite event, including previews and compendium operations, uses
the authoritative layer to filter recipients. Deletion captures that layer
before removal. Broadcasts iterate a captured client collection so concurrent
connect/disconnect does not invalidate iteration.

Aura-color input is still text with a server-side length bound; it is not
universally restricted to hexadecimal at every write path. Rust validates
ASCII hex bytes without unsafe UTF-8 slicing and uses its safe invalid-color
fallback. Malformed persisted colors must not panic or poison later renders.

Regressions: `test_sprite_identity_security.py`, `test_sprite_quotas.py`,
`test_sprite_event_visibility.py`, and `test_sprites_protocol.py` under
`apps/server/tests/unit/`, plus the real WASM renderer tests. See
[WebSocket messages](../reference/WEBSOCKET_MESSAGES.md) for preview budgets.

## Active encounter token fences

Database-backed raw sprite commands reject deleting an active combat token or
changing its character_id, controlled_by, hp, max_hp or ac. This applies to DMs
too. Remove the combatant first to delete/rebind/change controllers; use combat
commands for encounter HP. Unlinked saved stats can be edited again after removal
or completion. Linked persistent stats still use character_update.

The guard reads current encounter membership inside the acceptance transaction,
including after restart before engine hydration and legacy null phases. A rejected
member rolls back earlier members of the same durable run and creates no receipt.
Cosmetic raw edits and the existing DM movement override retain their rules.
Canvas group edits/history keep their stricter combat fence; copy remains allowed.
