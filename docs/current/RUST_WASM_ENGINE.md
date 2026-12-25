# Rust/WASM engine

Audience: contributors changing the browser engine or its TypeScript boundary.

Status: usable.

Last source audit: 2026-11-18

The Rust crate is the local engine behind the browser canvas. It should stay
focused on compute-heavy rendering, geometry, visibility, collision, planning,
and explicit WASM exports. TypeScript owns browser transport and application
orchestration.

## Crate shape

- `packages/rust-core/src/lib.rs` controls module visibility and wasm-bindgen
  exports.
- `packages/rust-core/src/render/` contains the WASM-facing `RenderEngine`.
- `packages/rust-core/src/rendering/` contains lower-level WebGL rendering
  pieces.
- `packages/rust-core/src/event_system/` handles canvas input events.
- `packages/rust-core/src/systems/` contains paint, planning, and collision
  systems.
- `packages/rust-core/src/actions/` contains undoable table and sprite action
  helpers.
- `packages/rust-core/src/net/` contains the table-data ingestion adapter. It
  does not own HTTP or WebSocket transport.
- `packages/rust-core/src/asset_hash.rs` contains the CPU-bound xxHash64 helper
  used to verify browser-fetched asset bytes.
- `packages/rust-core/src/lighting/` contains lighting and visibility logic.

## Main exported objects

The app currently depends on these generated WASM exports through
`WasmRuntime`:

- `init_game_renderer`
- `version`
- `RenderEngine`
- `ActionsClient`
- `calculate_asset_hash`
- `PlanningManager`
- `TableManager`

React feature code should not import those generated exports directly.
`RenderEngine` embeds the Rust `TableSync` parser. `WasmRuntime` does not
create or expose a second standalone `TableSync` object.

`PlanningManager` is used by combat UI as a preview helper. It can compute
ghost movement, movement range overlays, local distance estimates, line of
sight previews, and AoE candidate targets. It is not a combat authority.

Collision A* reconstruction preserves each world-space X/Y pair when reversing
waypoint order. The asymmetric native detour regression checks both endpoints
and every returned segment against the blocking wall; a nonempty path alone
is not sufficient evidence of correctness.

## RenderEngine

`RenderEngine` owns the canvas engine state:

- WebGL renderer, text renderer, textures, layers, and grid.
- Camera, view matrix, and canvas size.
- Input and event systems.
- Lighting and fog systems.
- Actions, paint, table sync, table manager, and wall manager.
- User context, active layer, and shape defaults.
- Runtime callbacks for operations and events.

The engine is created by `init_game_renderer(canvas)`. TypeScript creates it
inside `WasmRuntime.attachCanvas`.

When switching tables, Rust cancels in-progress gestures and clears selected
targets before loading the new scene. The selected toolbar tool and fog mode
survive. Reloading the same table keeps its current input state.

The runtime verifies the engine's active table after rendering, before marking
a hydrated table ready. Input callbacks run while Rust holds a mutable borrow
of the engine, so they use the verified frame ID. Sprite, light and wall edits
carry that ID to the browser bridge, which drops edits for a different active
table and rechecks queued wall moves before applying them.

Shape placement runs in a microtask after Rust releases its mouse-up borrow.
The runtime removes the temporary rectangle, circle or line from its original
renderer. It sends a fresh sprite ID only if the protocol, selected table,
hydrated table and rendered frame still match. A missing preview cancels the
request. The server acknowledgement owns the saved sprite.

Polygon and text placement events carry the rendered table ID. The editors
check it against the active table before opening a draft and again when
saving, so a late click cannot transfer coordinates between tables.

Paint is an object-only renderer: committed objects are versioned by table and
revision, meshes are rebuilt only on snapshot/object change, and local/remote
drafts use a separate transient mesh collection. Rust provides hit tests and
selection handles but never originates a durable paint write.

A new engine has no active table and can render an empty frame safely. The
first normalized server table payload creates and activates the matching Rust
table. Sprite, light, fog, shape, and input operations are ignored until that
active table exists; Rust never substitutes an invented table ID.

Authoritative hydration restores the persisted table position and uniform
scale as camera state. Sprite coordinates and table bounds remain table-local;
the renderer does not apply the table transform to every sprite a second time.
Each active frame clears to a workspace color, draws the bounded table plane
using the table background color, and then draws map imagery, the grid, and
ordinary scene layers. This explicit plane is the fallback when map imagery is
absent or unavailable.

`RenderEngine.handle_table_data` parses and validates the complete DTO before
changing table sync, camera, or layer state. It rejects unknown layers,
non-finite geometry, invalid table dimensions, mismatched sprite containers,
duplicate/empty sprite IDs, invalid aura radii, and malformed polygon or line
geometry without replacing the resident scene. It also stages every `Sprite`
and derived aura light before clearing layers. The commit phase then uses only
prevalidated layer insertions, so a conversion failure cannot leave a
half-replaced table visible.

Synchronized lights enter through `add_light_for_table`; the legacy
active-table form remains for immediate local UI placement. Rendering filters
lights and obstacle sprites by the active table. The light/stencil pass uses a
camera-derived WebGL scissor rectangle so additive light is confined to the
bounded table plane, and cleanup restores scissor state even after an error.

## Renderer diagnostics

`RenderEngine.get_render_diagnostics()` returns counters owned by the current
renderer instance. `WasmRuntime.getRenderDiagnostics()` resolves the active
engine on every read, so diagnostics continue to follow the renderer after a
WebGL context restore instead of retaining a stale engine reference.

Each submitted frame reports sprite consideration/draw/cull counts, draw calls,
buffer uploads, active lights, shadow segment totals/candidates/accepted counts,
shadow draw calls, the occlusion revision and rebuild count, and resident
textures. The occlusion revision and rebuild count are lifetime values for the
current engine; the other operation counters describe the latest frame.

TypeScript measures CPU submission duration immediately around
`RenderEngine.render()`. This is main-thread submission time, not GPU execution
time. `performanceService` keeps the latest 600 frame durations, derives mean,
p50, p95, and maximum values, and reads renderer counters every 250 ms. Its
history is bounded to 1,200 snapshots. The Performance panel is a read-only
view of these measurements; it does not expose renderer cache or quality
controls.

Texture diagnostics include records owned by `TextureManager` plus the two
renderer-owned fog and vision mask textures. Estimated asset bytes use decoded
RGBA8 dimensions (`width * height * 4`) with checked `u64` arithmetic. The
renderer reserves another 24 MiB for its two 2048 x 2048 R8 masks and one
DEPTH24_STENCIL8 renderbuffer. This estimate still excludes driver overhead,
antialiasing, and format emulation.

`performance_fixtures.rs` provides deterministic ordinary, large, shadow
stress, culling stress, and long-segment scenes. Use those builders for
repeatable renderer tests instead of inventing benchmark-only scene shapes.

## WebGL pipeline lifetime

The general quad path and lighting path each own a pipeline object containing
their linked program, vertex array object, buffers, and validated uniform
locations. Attribute layouts are fixed in GLSL. Draw calls bind the owning VAO
and update only dynamic vertex bytes with `bufferSubData`; the quad index data
is uploaded once with `STATIC_DRAW` when the engine is created. A buffer grows
with `bufferData` only when the next upload exceeds its current capacity.

Pipeline construction deletes compiled shader objects after linking and cleans
up partial resources if initialization fails. Dropping the engine deletes each
pipeline's program, VAO, and buffers. Fog teardown also deletes both mask
textures, their framebuffers, the stencil renderbuffer, and shader programs;
short-lived fog buffers are deleted after their draw. Lighting unbinds its VAO
before handing control to paint or fog paths, so those independent renderers
cannot mutate the cached lighting attribute state.

Accepted shadow quads are converted to independent triangles in a reusable CPU
vector. When geometry is dirty, lighting appends every active light's shadow
triangles and circle vertices to one deterministic buffer and uploads it once.
Later frames draw per-light ranges from that resident buffer until the
occlusion revision, table, enabled-light set, position, or radius changes.
Each light still owns a separate stencil-mask lifetime and therefore retains
its own shadow and circle draw calls.

`RenderEngine` owns one `OcclusionScene` with separate sight and light segment
indexes. A dirty scene rebuild collects both segment sets and replaces both
indexes before advancing one revision. Rendering, diagnostics, revision reads,
and visibility queries ensure the scene is current, so several mutations before
the next consumer coalesce into one rebuild. Lighting borrows the shared light
index and keeps only its reusable query workspace; it does not own another
obstacle store or grid.

Visibility callers read `get_occlusion_revision()` and submit packed
`[x, y, radius, ...]` source triples to either
`compute_sight_visibility_polygons()` or
`compute_light_visibility_polygons()`. Both methods query the resident index
with renderer-owned reusable workspace. Segment arrays and their hashes do not
cross the WASM boundary.
Real WASM visibility tests live in `packages/rust-core/tests/wasm_browser.rs`
because this public API requires a renderer/WebGL context. They check radius
reach with no obstacles and a ray blocked by a resident wall. Node tests cover
browser-independent exported utilities; native tests cover pure geometry.

The shared broad phase indexes each obstacle segment across every 128-unit grid
cell touched by its axis-aligned bounds. A light queries the cells touched by
its circle bounds before running the exact squared point-to-segment distance
test. Visibility rays query the same resident index for the ray AABB and then
run the exact segment-intersection test. Cell conversion uses `floor`, including
for negative coordinates. A generation-stamped scratch vector deduplicates long
segments without allocating a `HashSet` for each query.

The index stores each exact endpoint once, including corners shared by
multiple segments. Visibility casts endpoint-offset rays once per unique point
and retains the 32 regular rays used between obstacle features.

The query falls back to the contiguous segment slice when its cell count is
greater than a budget of 16 cells or twice the smaller of the segment count and
occupied-cell count, whichever is larger. It also falls back when average grid
density estimates that it would visit at least three quarters as many
memberships as a full scan. Empty scenes remain on the indexed path.
`shadowCandidates` reports the deduplicated broad-phase count, or the complete
segment count when the fallback runs. The `lighting_spatial_query` group in
`packages/rust-core/benches/bottleneck_bench.rs` compares a full scan with the
production shared index on deterministic renderer fixtures.

A restored WebGL context receives a new `RenderEngine` and therefore new
pipelines. Never carry a program, buffer, uniform location, or VAO across
context restoration.

## Texture residency and budget

`TextureManager` stores the WebGL handle, dimensions, estimated decoded bytes,
last-used frame, and residency class for each texture. The font atlas is
`Pinned`. Textures loaded for synchronized sprites are `SceneRequired`.
`AssetSyncService.releaseTexturesExcept` remains the table-lifecycle owner and
explicitly unloads textures outside the retained scene.

The manager caches `MAX_TEXTURE_SIZE` during engine construction. It rejects
zero dimensions, dimensions above that limit, and byte-estimate overflow before
a synchronous upload. Replacements and unloads delete the old WebGL handle and
update accounting once. Async URL callbacks record only an outcome; the next
render lets the manager apply dimensions or remove and delete a failed
placeholder.

The policy budget is recalculated from canvas backing-store dimensions on
construction and `resize_canvas`: 32 bytes per canvas pixel, clamped between 96
MiB and 384 MiB. These are renderer policy values, not detected GPU capacity.
The reserved fog and vision allocation consumes this same policy budget before
asset records are considered for eviction.
Only records explicitly marked `Evictable` can be removed automatically, in
oldest-used order with texture ID as the deterministic tie-breaker. Pinned and
required records remain resident when they exceed the budget;
`textureOverBudgetBytes` reports the excess rather than silently removing a
referenced scene texture.

## Viewport culling

Map and ordinary scene layers reject sprites before vertex preparation and
texture binding when their conservative render bounds do not intersect the
world viewport. The viewport expands by 32 physical pixels divided by camera
zoom; this covers the rotation handle's 20px offset and 11.2px radius as well
as resize handles and outlines.

Rectangle and ellipse bounds account for signed scale and rotation. Polygon
and line bounds come from their world-space vertices, with the normalized
sprite rectangle as malformed-geometry fallback. Text sprites bypass culling
because bitmap glyph layout can exceed the stored sprite dimensions. Culling
changes draw submission only: hit testing, selection ownership, obstacle
geometry, synchronization, and persistence still see the complete scene.

## Runtime callbacks

Rust should not call app-level browser globals. It reports app intent through
callbacks owned by `WasmRuntime`:

- Runtime operations are commands that may become protocol messages.
- Runtime events are app events that TypeScript currently bridges to existing
  listeners.

This keeps Rust from knowing about React, Zustand, or WebSocket objects.

`WebClientProtocol` is the only WebSocket owner. Rust exports do not connect,
authenticate, reconnect, or send protocol messages. `TableSync` accepts data
that TypeScript already received and normalized; it does not request data.

For asset-backed sprites, `texture_id` is the canonical server `asset_id`.
Rust emits that same opaque value in `assetDownloadRequested`, and
`TextureManager` indexes the uploaded WebGL texture by it. Filesystem paths and
display filenames are compatibility input only. Procedural sentinel values
such as `__LIGHT__` and `__FOG_HIDE__` are not asset identities.

Rust also does not fetch asset URLs or retain downloaded byte vectors. The
TypeScript `WasmRuntime` owns browser fetch and a Blob/object-URL LRU cache,
passes a temporary typed-array view to `calculate_asset_hash`, and rejects a
server hash mismatch before the asset becomes renderable. Rust remains the
compute boundary; browser transport, cache eviction, and URL disposal remain
TypeScript responsibilities.

Combat-specific rule: Rust may preview an action, but it must not accept the
action. Final combat legality, resource spending, movement cost, cover/terrain
effects, and persistence are server responsibilities.

## Build targets

Native Rust tests cover pure logic. WASM builds cover browser-facing exports.

Use:

```powershell
cargo fmt --all -- --check
cargo clippy --all-targets --all-features -- -D warnings
cargo test --all-features
cargo check --target wasm32-unknown-unknown --features wasm-start
wasm-pack test --node --test wasm_node --locked
pnpm.cmd run test:browser
pnpm.cmd run test:wasm
```

## Change guide

- Add pure logic in normal Rust modules first.
- Export only the methods the runtime needs.
- Add wasm-bindgen tests for exported behavior.
- Regenerate bindings after export changes.
- Add or update the `WasmRuntime` method that owns the generated export.
- Do not hand-edit generated `.js`, `.d.ts`, or `.wasm` files.

## External colors and texture lifetime

`render/mod.rs` parses hexadecimal colors using checked ASCII bytes. Invalid
or non-ASCII input returns the parser's safe fallback rather than slicing
through a UTF-8 character or panicking. Server acceptance alone is not proof
that a string is a valid render color.

`rendering/texture_manager.rs` owns pending image loads and both load/error
closures. Completion detaches DOM handlers; replacement and disposal cancel
pending loads and release the owned closures. Replaced and disposed WebGL
textures are explicitly deleted. Do not call `Closure::forget()` for a callback
whose lifetime is bound to a renderer. Unavailable WebGL2 is a recoverable
initialization error.

Native tests cover color parsing. `packages/rust-core/tests/wasm_browser.rs`
covers actual image success/failure, renderer disposal, unavailable WebGL2,
and malformed color behavior in a browser. Rebuild the tracked generated WASM
when changing this code; native tests alone do not exercise DOM/GL lifetimes.

Collision segment tests treat touching endpoints and collinear overlap as
blocked, with a 0.000001 coordinate/cross-product tolerance. Closed obstacles
also block segments wholly inside their boundary, including zero-length moves.
A blocked direct move inside one grid cell does not become a successful A* path.
Native regressions cover wall overlap, polygon/rectangle containment, circle
containment and disjoint segments.

`PlanningManager.configure` validates table units, snapping, diagonal rules,
bounds and difficult terrain before replacing the planning scene. TypeScript
then supplies live walls and shared closed/open obstacle boundaries. Route cost
uses the actual path, including detours; unreachable destinations clear ghosts
and return infinity. A* and terrain sampling are bounded to 8192 expansions or
intervals. Spatial hashes fall back to a bounded global index for objects or
queries spanning more than 4096 buckets. Native tests cover units, terrain,
detours, containment and search limits; real-browser tests exercise the shipped
exports and binary. The legacy movement-range API is an estimate, not a
terrain-aware reachability guarantee.
