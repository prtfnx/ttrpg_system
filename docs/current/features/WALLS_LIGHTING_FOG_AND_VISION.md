# Walls, lighting, fog, and vision

Audience: contributors changing walls, doors, fog of war, dynamic lighting,
vision, or layer visibility.

Status: current.

Last source audit: 2026-12-14 (directional walls and table-scoped placement)

## Source owners

- `apps/server/service/protocol/walls.py`: wall create, update, remove, and
  door toggle handlers.
- `apps/server/service/protocol/tables.py`: table settings, table load, fog
  rectangle updates, and join-time wall/layer/fog sync.
- `apps/server/service/protocol/session.py`: layer settings updates.
- `apps/server/database/models.py`: `Wall`, table lighting columns, layer
  settings, fog-related table state, and token vision columns.
- `apps/web-ui/src/features/fog/`: fog rectangle panel and server update flow.
- `apps/web-ui/src/features/lighting/`: lighting panel and vision service.
- `apps/web-ui/src/lib/wasm/wasmBridge.ts`: completed light and wall drag
  persistence; callbacks from WASM must not synchronously re-enter the render
  engine.
- `apps/web-ui/src/features/canvas/components/WallConfigModal.tsx`: wall and
  door editing UI.
- `apps/web-ui/src/features/canvas/components/LayerPanel.tsx`: layer controls.
- `packages/rust-core/src/wall_manager.rs`: WASM wall state.
- `packages/rust-core/src/fog.rs`: fog texture and dynamic vision polygons.
- `packages/rust-core/src/geometry.rs`: CPU visibility-polygon boundary
  helpers.
- `packages/rust-core/src/occlusion.rs`: renderer-owned sight/light segment
  indexes and visibility ray casting.
- `packages/rust-core/src/lighting/`: WebGL point lights and stencil shadow
  volumes.
- `packages/rust-core/src/render/draw.rs`: frame order and occlusion-scene
  refresh.

## What the feature does

Walls are persistent table geometry with independent movement, light, and
sight flags. A wall can also be a door with `closed`, `open`, or `locked`
state. The sound flag is stored as metadata.

DMs can choose **Blocking side** when placing a wall or editing it in the
wall list. **Both sides** is the default. **From left** and **From right**
follow the wall from its first point to its second. For example, on a wall
drawn from left to right, **From left** blocks an origin above the wall.
The canvas chevron points toward the blocking side. Each enabled flag uses
the chosen side. Open doors let movement, sight, and light pass from either
side.

Picking a wall type applies its blocking presets. The DM can then override
individual flags. Switching tables cancels an unfinished wall and discards
the placement dialog. Wall list deletions,
keyboard deletions and arrow-key nudges use tracked commands. The protocol
previews accepted submissions and restores the prior wall on rejection.

With the canvas focused, Delete or Backspace targets selected walls first.
A hovered wall is eligible only when there is no sprite or wall selection.
Moving the pointer off the canvas clears the hover target. Keyboard edits
require the active table and renderer to agree.

Fog rectangles are DM-authored hide/reveal masks for a table. Dynamic vision
adds per-token line-of-sight polygons and intersects them with per-light
visibility polygons. Vision sources come from sprites controlled by the
current user and having a positive vision radius.

The implementation has two related but distinct pipelines:

- visible point-light color is rendered by `LightingSystem` directly into the
  main WebGL framebuffer with additive blending and stencil shadow volumes;
- player visibility is computed as CPU ray-cast polygons by renderer-owned
  sight/light queries, stored as polygons in `FogOfWarSystem`, and composed
  into a darkness/fog overlay.

Consequently, a colored light and the area that it makes visible are generated
separately from the same light-sprite metadata. They use the same obstacle
shapes but can use different wall flags: `blocks_light` for colored light and light visibility polygons, and
`blocks_sight` for token vision polygons.

The persisted `dynamic_lighting_enabled` field enables player vision and the
fog compositor. It does not enable or disable decorative point-light color;
the UI labels this control “Player Vision & Fog” to make that distinction
explicit. Each light sprite has its own persisted `isOn` state.

## Protocol messages

Wall and door messages:

- `wall_create`
- `wall_update`
- `wall_remove`
- `wall_data`
- `door_toggle`

Table, fog, and layer messages:

- `table_settings_update`
- `table_settings_changed`
- `table_update` with `type: fog_update`
- `table_response`
- `layer_settings_update`

## Authority rules

Wall create, update, and remove are DM-only. Production writes use an owned
`WallCommandService` transaction before cache installation and `wall_data` publication. Wall identifiers, table ownership,
and creator identity are server-owned: creation accepts only endpoints and
allowlisted wall properties, while updates accept a non-empty allowlist of
mutable properties. The canonical JSON Schema rejects unknown properties,
invalid enum values, non-boolean flags, and coordinates outside the protocol's
maximum canvas before dispatch. The production worker also validates endpoints
against the scoped SQL table's actual dimensions before persistence; standalone
table actions retain their coordinate validation. The unused
partial-success `wall_batch_create` command was removed;
a future import API must define atomicity and bounded batch behavior explicitly.

Door toggle uses the wall handler, not a client-only shortcut:

- spectators cannot toggle doors;
- players with interaction permission can toggle open and closed doors;
- locked doors require a DM;
- non-door walls are rejected.

Table lighting settings are DM-only. The server validates fog mode, ambient
light, grid units, grid toggles, and color hex values before persisting and
broadcasting `table_settings_changed`.

Layer settings are DM-only and persist into `VirtualTable.layer_settings`.

## Persistence

`Wall` stores wall id, table id, endpoints, type, blocking flags, door flags,
secret flag, direction, creator, and timestamps.

`VirtualTable` stores:

- `layer_visibility`;
- `layer_settings`;
- `dynamic_lighting_enabled`;
- `fog_exploration_mode`;
- `ambient_light_level`;
- grid size, distance unit, grid toggles, and colors.

Production fog rectangles are replaced through an owned transaction from
`table_update_request` with inner type `fog_update`; standalone core actions retain
their legacy snapshot contract. `table_response` includes walls, layer settings, and fog table
data needed for join-time sync. Paint objects arrive independently through a
bounded revisioned snapshot and are rendered under the fog/vision overlay.

Token vision fields live on `Entity`; see
[Sprites, tokens, and entities](SPRITES_TOKENS_AND_ENTITIES.md).

## Browser and WASM flow

The server is authoritative for persistent walls, table lighting settings,
fog data, entity vision fields, and light sprites. The browser store mirrors
that state. `WasmRuntime` owns the one live `RenderEngine`, hydrates table
state into it, and runs its animation frame loop.

The lighting panel keeps the selected preset or move target until one valid
primary click on the original table. The canvas checks the renderer's table
before converting coordinates. Middle and right clicks pan the camera.
Switching tables cancels placement, and removing a move target prevents a
late move. A new light uses the same UUID in the store, renderer and sprite
creation command so the server reply reconciles the preview.

The frame path is:

```text
map -> grid -> ordinary layers -> refresh the occlusion scene when dirty
    -> additive point lights with stencil shadows -> paint -> fog/vision overlay
    -> selection and tool previews
```

`FogPanel` draws hide/reveal rectangles on the canvas, updates the render
engine immediately, and sends the rectangle sets to the server through
`protocol.updateFog()`. Persisted fog is a separate mask from dynamic vision.

`LightingPanel` edits light sprites on the `light` layer. A light's color,
intensity, radius, game-unit radius, and on/off state are stored in sprite
metadata; its `x`/`y` fields are the light origin. Presets start with D&D-style
distances and are converted through the active table's unit converter. The
panel may create an optimistic local light, but `TableSyncService` and
`SpriteSyncService` are the only reconcilers of server-owned lights. The panel
does not re-register every store light when it renders or when an engine is
replaced. Enabled state uses the idempotent `set_light_enabled` export.

For each enabled light on the active table, `LightingSystem`:

1. rebuilds one combined shadow-and-circle vertex buffer when the occlusion
   revision, active table, enabled-light set, light position, or radius changes;
2. uploads that combined buffer once and reuses its per-light ranges on
   unchanged frames;
3. clears the stencil buffer for each light, then draws that light's cached
   shadow triangles into stencil value 1;
4. draws the cached 64-segment radial-gradient circle only where stencil
   equals 0;
5. clips stencil and color writes to the active table's camera-transformed
   screen rectangle, so light cannot spill onto the workspace;
6. restores WebGL color, blend, scissor, attribute, and stencil state before
   processing the next light.

Two-sided segments cast a shadow from either side. Directional walls cast
a shadow when the light is on the configured blocking side. The sight index
applies the same rule to each token origin, and the light index applies it
to each illuminated footprint. Each point light uses its own stencil mask
and colors accumulate additively.

`vision.service.ts` watches the game store. When dynamic lighting is enabled,
it:

1. filters token and light sources to the active table and resets all active,
   explored, polygon, and revision caches when that table or render engine
   changes;
2. reads the renderer's scalar occlusion revision and marks every source for
   recomputation when it changes;
3. normalizes numeric or string controller IDs before finding sprites
   controlled by the current user, or the selected user during DM preview,
   with a positive vision radius;
4. places each vision origin at the current authoritative game-store position;
5. converts game-unit vision and darkvision radii to pixels, falling back to
   legacy pixel fields;
6. packs changed vision/darkvision origins as `[x, y, radius, ...]` and asks
   the renderer's resident sight index to cast endpoint-offset and 32 regular
   rays, clip them to the nearest segment or maximum radius, and angle-sort the
   results;
7. submits enabled light origins to the equivalent renderer-owned light index;
8. adds/removes those polygons in `FogOfWarSystem`; in `persist_dimmed` mode it
   stores the previous visibility polygon under a unique `explored_*` id when
   a source moves. History is bounded to 128 polygons per source.

The service owns one store subscription while active. Disabling dynamic
lighting clears renderer polygons and installs only the lightweight settings
watcher needed to restart the service when lighting is enabled again. It does
not maintain a second drag-position cache. Rejected optimistic sprite moves
restore the game store and renderer together, so a failed move cannot leave
vision at a speculative position. A source removed by an off toggle or table
update is recomputed when the same ID becomes active again.

Light sprite hydration applies the table's grid units before converting
`radius_units` to renderer pixels. Legacy pixel `radius` remains a fallback for
older payloads. `SpriteSyncService` also watches live table-unit changes and
reapplies the converted radius to active-table point lights that carry
`radius_units`. The vision service reads the same converter for fog-light
polygons, so both render passes remain aligned after a grid or unit update.

The vision texture encodes outside vision as 1.0, ordinary vision as 0.75,
explored space as 0.65, darkvision as 0.5, and lit space as 0.0. Light polygons
are stencil-gated to the union of the current user's vision/darkvision
polygons, so a remote light does not reveal space the user's tokens cannot see.
The final fog shader applies persistent fog first, then vision and ambient
light. DMs bypass dynamic vision unless they explicitly start player preview.

## Obstacle sources and invalidation

Rust builds both indexes from world-space segments:

- walls with `blocks_light` feed point-light shadows;
- walls with `blocks_sight` feed visibility ray casting;
- open doors feed neither pipeline; closed and locked doors follow their
  blocking flags;
- polygon obstacle sprites contribute their closed vertex loops;
- line obstacle sprites contribute their exact stored endpoints and keep those
  endpoints synchronized through move, rotate, scale, resize, and paste;
- circle obstacle sprites contribute a closed 32-segment ellipse boundary;
- remaining sprites on the `obstacles` layer contribute their rotated, scaled
  rectangular perimeter.

Visibility indexes retain one copy of each exact wall endpoint, including
shared polygon corners. Endpoint-offset rays are therefore cast once per
unique point instead of once per incident segment; the 32 regular fallback
rays are unchanged.

Obstacle sprites and lights carry explicit authoritative table IDs. Rust
filters both collections by the active table before building shadow or vision
geometry; it does not infer remote ownership from the current table.

Adding, removing, moving, resizing, scaling, rotating, pasting, or moving a
sprite into or out of the obstacle layer marks the renderer's occlusion scene
dirty. Wall CRUD, endpoint dragging, and translation do the same. The next
render, revision read, or visibility query atomically rebuilds both indexes and
advances one wrapping revision; multiple mutations before that consumer
coalesce into one rebuild. `vision.service.ts` watches wall and sprite state and
coalesces recomputation onto one owned animation-frame callback. Stopping
vision cancels queued work. It compares the revision rather than copying and
fingerprinting complete segment buffers in TypeScript.

## WASM callback rule

An exported `RenderEngine` method taking `&mut self` owns wasm-bindgen's mutable
borrow until it returns to JavaScript. Runtime callbacks invoked from inside
that method must not synchronously call another exported method on the same
engine. Completed wall drags therefore defer submission to a microtask.
The protocol stages the preview against the previous store row so a rejected
command can restore it. If the command cannot be queued, the bridge restores
the stored endpoints in the renderer after `handle_mouse_up()` returns.
A wall removed before submission stays removed.

## Tests to run

- `apps/server/tests/unit/test_walls_protocol.py`
- `packages/core-table/tests/test_protocol_schema.py`
- `apps/web-ui/src/shared/protocol/__tests__/messageProtocol.test.ts`
- `apps/web-ui/src/lib/websocket/__tests__/clientProtocol.test.ts`
- `apps/server/tests/unit/test_dynamic_lighting.py`
- `apps/server/tests/unit/test_tables_protocol.py`
- `apps/web-ui/src/features/fog/components/__tests__/FogPanel.test.tsx`
- `apps/web-ui/src/features/lighting/components/__tests__/LightingPanel.test.tsx`
- `apps/web-ui/src/features/lighting/services/__tests__/vision.service.test.ts`
- `apps/web-ui/src/features/canvas/components/__tests__/WallConfigModal.test.tsx`
- `apps/web-ui/src/features/canvas/utils/__tests__/wallVisuals.test.ts`
- `packages/rust-core/tests/wasm_browser.rs`
- `packages/rust-core/tests/wasm_node.rs`
- `pnpm.cmd run test:wasm`

Use server tests for wall authority and persistence. Use Vitest for panel,
store, and protocol behavior. Use Rust/WASM tests for render-engine fog,
vision, or wall changes.

## Current limitations

- Dynamic lighting is computed client-side from server-synced table and token
  data. Keep server role checks on the settings and wall mutation paths.
- Light sources are sprites on the `light` layer rather than a separate server
  table.
- The point-light renderer and fog/vision compositor are separate passes. They
  share inputs but do not share one visibility mesh, so discrepancies are
  possible at polygon edges.
- Circle occluders are 32-segment ellipse approximations rather than analytic
  curves. This is normally visually sufficient but can show facets at extreme
  zoom.
- Point-light shadow culling uses exact point-to-segment distance and projects
  included segments just beyond the light radius. A shared uniform-grid query
  narrows candidates and falls back to a full scan for broad or dense queries.
- CPU fog visibility batches token/darkvision origins against one sight index
  and enabled light origins against one light-blocking index per recompute.
  Both indexes live in the renderer and are also shared with point-light shadow
  candidate queries; obstacle arrays do not cross the WASM boundary.
- Visibility uses endpoint rays plus 32 regular rays. It is deterministic and
  adequate for ordinary maps but is not a robust computational-geometry
  visibility solver for collinear/overlapping segments or a source exactly on
  a wall.
- `persist_dimmed` accumulates up to 128 prior visibility footprints per source
  while vision remains active. The history is browser-session state, is cleared
  when the mode or service stops, and is not persisted to the server or restored
  after reload.
- Saved `direction` values apply to existing walls. Reversing the endpoints
  reverses the physical blocking side for `left` and `right`. Movement uses
  the same crossing rule when a path is split at the segment. It can leave
  an on-wall waypoint toward the blocking side, and collinear contact is
  blocked. Sight and light treat an origin on the segment as blocking.
  Obstacle sprite boundaries continue to block from both sides.
- Remote light metadata updates reconcile color, intensity, radius, and enabled
  state onto the existing WASM light. Enabled state uses an idempotent setter,
  so replayed updates cannot invert the light.

## Original wall commands and uncertain saves

The shared wire schema requires a nonblank original message ID, bounded to
128 characters; older clients that omit it must upgrade. Server and browser
validation reject missing IDs before decoding can generate a replacement.
Keep the original message ID, kind and complete payload when deliberately
retrying a wall command. One actor/session-scoped receipt shares acceptance
with its wall effect. Duplicate create and relative door-toggle requests cannot
repeat their effect. Current SQL membership, table ownership, door state and
locked-door authority govern acceptance, including when cached roles are stale.

Unknown commit responses and failed live installation retain session quarantine
until fresh stable-session-row settlement and current affected-wall installation.
Snapshots, cleanup, later state work and reconnect join cannot publish stale
walls. Recovery preserves unrelated walls, never reinstalls old geometry, and
does not recreate a later-deleted wall/table. Current authority gates private
receipt disclosure, while internal cache repair can complete after revocation.

Fresh commands return the unchanged `wall_data` shape. A recovered/replayed
command returns `success` with `domain: wall_command`, original operation/table/
wall identity and `resync_required: true`; a later-deleted table additionally
sets `table_deleted`. That receipt is not scene data. Peers get only resync hints.
The browser removes the settled preview and reloads current walls. A reply
received after a table switch settles its pending command without rendering
on the new table. Returning to the original table uses its current snapshot,
so an accepted door toggle applies exactly once. Queued edits
to a provisional create require review if recovery supplies only a receipt.
Unknown responses do not reject the original. Wall originals remain outside
persisted v1/v2 browser recovery domains; this is not universal offline replay.

Regression owners: `test_wall_command_service.py`, `test_wall_write_recovery.py`,
the existing standalone wall tests, `wallCommandSync.test.ts` and
`clientProtocol.test.ts`. PostgreSQL atomicity and observed lock-wait contracts
require a configured disposable target; skipped cases do not qualify real locks.

## Fog acceptance and hydration

`FogEditService` replaces the fog-layer entity set and original actor/session/
message/body receipt in one transaction. Empty clear is atomic. Current database
DM authority gates acceptance and private replay; current fog installs through a
private indexed fork before quarantine clears. Reads, mutations, snapshots,
cleanup and join wait while commit/lookup/installation is unknown. Current-state
resync never replays old fog geometry, and unrelated retained entities survive.

Requests require original IDs before decode can generate a replacement. Input
is finite JSON bounded to 60 KiB; pixel anchors fit SQL integers, reversed corners
normalize and fractional extents persist. Zero-area rectangles reject. The
compatibility rectangle view is derived from canonical marker rows on restart.
The validated snapshot owner installs renderer geometry and publishes
`fog-hydrated`; the panel follows canonical IDs without clearing or redrawing
fog during hydration. Late panel mounts use retained store state. These changes
add no persisted v1/v2 domain, migration or untrusted-client confidentiality model.

## Durable layer style updates

Production layer patches and original `layer_edit` receipts accept together;
partial opacity edits preserve visibility, tint and unrelated layers. Recovery
installs the current target layer before releasing shared table-edit quarantine.
Receipts request current table hydration rather than replaying old styles.

The accepted patch has visibility, opacity in 0..1, RGB `tint_color` (legacy
`color` also accepted), and alpha/additive/modulate/multiply blend mode.
RGB/RGBA inputs normalize to RGB; opacity controls alpha. New requests cannot
supply both color aliases or unsupported `inactive_opacity`. Existing unknown
metadata survives, but the renderer has no inactive-opacity export.

Validated snapshots restore every renderer layer to saved values or engine
defaults when switching tables. Default opacity is 1 and color is white; light
defaults to additive blending, fog to multiply, and other layers to alpha.
Saved visibility overrides the legacy visibility map. Runtime updates accept
both color aliases and apply blend modes.

## Read-only obstacle occlusion

Player table snapshots continue to omit editable obstacle sprites. The server
adds an independent `table_data.occlusion_geometry` object containing
`schema_version: 1`, a session `epoch`, an increasing per-table `revision`,
`valid`, and flat world-space segments `[x1,y1,x2,y2,...]`. Segment payloads
contain no sprite IDs, names, asset references, notes or actor data. Players can
inspect the supplied boundaries; this contract protects sprite metadata and
editing authority, rather than concealing geometry processed by their browser.

`service/occlusion_geometry.py` uses `core_table/obstacle_geometry.py` to derive
rectangle, ellipse, polygon and line boundaries from installed table entities. Rectangle/ellipse scale and rotation
match rendering; saved line/polygon vertices already use world coordinates.
Each payload is bounded to 8192 segments and finite coordinates within 10000000
pixels. Invalid geometry produces `valid: false` without a partial boundary.

After committed sprite publications, including buffered edits and canvas
undo/redo, the server publishes a full replacement using `table_update` with
`type: occlusion_geometry`, `table_id` and `occlusion_geometry`. Unchanged
geometry needs no extra publication. Deleting the last obstacle sends an empty
valid replacement. Table deletion retires the server and browser geometry caches.
Walls retain their separate sight/light flags and wall synchronization path.

`TableSyncService` retains the latest geometry during renderer detachment and
pre-attachment hydration. Revisions from the same epoch cannot be overwritten
by older snapshots; a new session epoch starts a new revision stream. Updates
for another active table or a deleted table cannot affect the resident scene.

WASM `replace_occlusion_geometry` stores boundaries outside sprite layers and
selection state. Both occlusion indexes use this geometry instead of deriving
a second copy from editable sprites. A table switch clears the prior owner and
invalidates the indexes. Invalid geometry suppresses visibility queries and
point lights; the vision pipeline replaces old footprints with an empty result.
Legacy standalone snapshots without this contract still derive local obstacle
boundaries. Authenticated server snapshots always provide the contract.

Verification includes server snapshot/privacy and publication tests, the real
saved-session workflow with buffered obstacle edits, frontend revision/lifecycle
regressions, native payload validation, and browser visibility plus pixel-shadow
checks without an obstacle sprite. The browser regression also proves that an
invalid replacement cannot retain the previous visible footprint.

The Lighting layer visibility setting gates the decorative point-light render
pass. Hiding and restoring the layer removes and restores its rendered color;
it does not rewrite each light's persisted `isOn` value. Light strength belongs
to the Lighting controls, so the generic layer opacity slider is unavailable
for Lighting. Fog visibility and opacity belong to Fog tools and Player Vision
& Fog; the layer panel exposes neither an ineffective fog toggle nor a generic
fog opacity slider. Local layer controls cannot disable the player fog compositor.

The same versioned payload carries `shapes` (world-space `vertices` and a
`closed` boolean) plus `difficult_terrain_cells` for read-only movement planning.
Shapes contain no entity identities. The frontend requires their flattened
edges to match the sight segments exactly and bounds their total size. Terrain
changes return a fresh geometry revision through the accepted command result;
older hydration cannot overwrite newer terrain. WASM rendering receives only
the minimal sight contract; the separate planner receives shapes, terrain,
movement-blocking walls, table bounds, units and session movement rules.
