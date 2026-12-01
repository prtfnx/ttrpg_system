# Web UI architecture

Audience: contributors changing React, browser state, protocol integration, or
web styling.

Status: current.

Last source audit: 2026-09-14

The web UI is a Vite React app. React owns user workflows and browser state.
Protocol code owns the WebSocket connection. `WasmRuntime` owns Rust/WASM.

## Main areas

- `apps/web-ui/src/app/`: app-level providers and shell components.
- `apps/web-ui/src/features/`: feature UI and feature services.
- `apps/web-ui/src/shared/`: shared components, hooks, styles, test helpers,
  and utilities.
- `apps/web-ui/src/shared/styles/tokens.css`: primitive design scales and
  palette.
- `apps/web-ui/src/shared/styles/theme.css`: semantic, component, and
  theme/customization token mappings.
- `apps/web-ui/src/features/customization/uiPreferences.ts`: validated
  browser preference loading and document-level token hooks.
- `apps/web-ui/src/lib/websocket/`: client protocol and WebSocket message
  types.
- `apps/web-ui/src/lib/api/ProtocolService.ts`: singleton access to the active
  protocol instance.
- `apps/web-ui/src/lib/wasm/runtime/`: TypeScript boundary for Rust/WASM.
- `apps/web-ui/src/lib/wasm/runtime/BrowserAssetCache.ts`: authorized asset
  fetch, Blob/object-URL caching, LRU eviction, and deterministic URL cleanup.
- `apps/web-ui/src/store.ts`: broad Zustand store for game state.

Combat feature code lives under `apps/web-ui/src/features/combat/`.

Important combat pieces:

- `CombatDock`: mounted once on the main canvas play surface.
- `useCombatCommands`: builds and sends canonical combat command envelopes.
- `useCombatSelection`: selected actor lookup from the role-filtered combat
  state.
- `ActionPanel`, `MovementPlanner`, `CommitButton`, and `DMCombatPanel`:
  player and DM combat workflow surfaces.
- `plannedCommand.service.ts`: turns queued UI intent into schema-complete
  command payloads.
- `planning.service.ts`: preview-only WASM planning access.

## Providers

`ProtocolProvider`:

- Creates `WebClientProtocol`.
- Resolves the active session code.
- Registers the protocol in `ProtocolService`.
- Connects and disconnects the WebSocket.
- Exposes protocol connection state through React context.

`WasmRuntimeProvider`:

- Creates one `WasmRuntime`.
- Passes the active protocol into the runtime.
- Starts runtime-owned table subscriptions after the provider commits, so a
  snapshot can be retained before the canvas mounts.
- Registers the current runtime for non-React integration code.
- Disposes the runtime on unmount.

## State ownership

- React component state is for local UI interaction.
- Feature stores are for feature-specific state.
- `useGameStore` is for shared table, sprite, wall, layer, grid, role, and
  connection state.
- `WebClientProtocol` is for network messages and protocol handlers.
- `WasmRuntime` is for Rust object lifecycle and renderer access.
- `WasmRuntime` also owns the TypeScript asset cache because it coordinates
  browser transport with Rust hashing; Rust never owns the fetch lifecycle.

Development panels do not create independent WebSocket connections. Network
diagnostics must read the active `ProtocolProvider` state so diagnostics cannot
replace handlers or disconnect the application transport.

Avoid adding new browser globals as state. If a value must cross domains, pass
it through a provider, store, protocol method, or runtime port.

## Styling ownership

`apps/web-ui/src/index.css` loads primitive tokens before semantic theme
tokens and owns shared focus-visible and disabled-control behavior. Feature
components keep static styles in their CSS or CSS modules and consume tokens
from the shared system.

Use semantic/component tokens for colors and interaction states. Use primitive
spacing, size, radius, typography, and font-weight scales for geometry. Keep
inline styles for genuinely runtime-derived values rather than static visual
rules.

See [UI theme tokens](reference/UI_THEME_TOKENS.md) for the complete contract
and verification commands.

## Feature code rules

- UI components should call hooks, stores, services, or runtime ports.
- UI components should not import generated WASM bindings.
- Protocol handlers and runtime synchronization services should normalize
  server messages before updating store or runtime state. Complete table
  snapshots go through `TableSyncService`; feature code must not pass them
  directly to the renderer.
- Feature hooks and development tools must not construct a second network
  client. Use `ProtocolProvider` or `ProtocolService` for browser transport.
- Shared utilities should not depend on a mounted React tree unless their name
  makes that dependency clear.
- Tests should mock the boundary being used: protocol, runtime, store, or DOM.
  Runtime mocks should implement `WasmRuntimePort`, preferably through the
  shared `createMockWasmRuntime` fixture, so lifecycle changes fail type-checking
  instead of leaving stale hand-built mocks.
- Keep unfinished renderer workflows latent rather than exposing controls that
  only update local configuration or logs. Background LOD/streaming and weather
  effects are not released UI features until a tested runtime-port contract
  applies and cleans up visible renderer state.

Combat wire payloads come from `lib/websocket/combat.generated.ts`, generated
from the canonical message schema. Use `createCombatMessage` for typed combat
construction and `parseCombatMessage` for validated narrowing. The public-state
adapter validates before normalization; components continue to receive the store's
stable UI shape. Other message families keep their existing generic contract.

Combat UI rules:

- Combat mutations should go through `useCombatCommands`.
- Do not send direct combat mutation websocket messages from components.
- Clear planned turns from `ACTION_RESULT` / `ACTION_REJECTED`, not
  optimistically on click.
- Keep `sendProtocolMessage` for non-combat mutations or approved
  query/suggestion messages only.

## Combat turn selection

The shared `combatTurnOrder` helpers follow `settings.skip_defeated` when
selecting the current actor from the server-projected roster. A negative public
turn index selects no actor. DM rosters retain hidden actors for indexing and
inspection; player visibility is enforced by the server projection. Initiative
marks the current entry with `aria-current="step"`. Defeated entries retained by
the encounter setting do not receive action controls or eligible saved plans.
Movement preview requests are cancelled when replaced or when the planner
unmounts. A request waiting for WASM initialization checks cancellation before
publishing its ghost.
Player End Turn controls and the banner keyboard shortcut follow both the
current session rule and the encounter setting. DMs retain turn control.

## Combat plan recovery ownership

`PlanRecoveryController` belongs to the authenticated `WebClientProtocol`, which
owns receipt queries and explicit saved-step retries. The current protocol owner
alone can write the volatile planning view. Welcome/user changes retire the old
owner, and transport loss removes queued combat writes rather than replaying them
on reconnect. Restored plans wait for a fresh combat view and user review.

`PlanRecoveryJournal` uses versioned tab-local session storage, keyed by user,
session code and server session instance, with encounter/table/actor/round binding
inside the record. It validates bounded JSON and render-facing action fields on
read/write: at most 512 KiB, 200 queued steps and 50 commands per pending envelope.
The protocol's separate 64 KiB wire-frame limit still applies. The exact pending
sequence ID and payload must be verified in storage before sending; edits cannot
reuse that identity for a different payload. Removing a queued step does not
remove its in-flight evidence.

`PlanRecoveryNotice` exposes paused review, receipt checking, explicit retry of
the original saved step, and discard of a settled draft. An absent receipt alone
does not clear in-flight evidence. Acceptance or an obsolete encounter version
settles it; uncertainty, malformed storage and failed writes stop submission.
Controller/journal tests cover ownership, isolation, storage failure, correlation,
late acknowledgements and retry identity. Protocol and UI regressions exercise
welcome reconciliation and the visible recovery actions. See
[Combat commands](reference/COMBAT_COMMANDS.md#saved-plan-receipt-lookup).

## Current dependency limits

The ownership rules describe intended responsibilities, not an acyclic import
graph. Runtime/asset service/barrel and store/protocol/provider imports still
form cycles. TODO: split those dependency loops when they obstruct features or
testing; broad import cleanup is deferred for one trusted session. Runtime
disposal and cancellation have focused regressions in
`WasmRuntime.test.ts` and `WasmRuntime.lifecycle.test.tsx`.

## WASM access

Use exports from `apps/web-ui/src/lib/wasm/runtime/`:

- `useWasmRuntime`
- `useRenderEngine`
- `useActionsEngine`
- `useWasmStatus`
- `WasmRuntimePort`

Do not import generated `ttrpg_rust_core` files from feature code.

For combat, WASM access is preview-only. The planning service can show ghost
movement, local distance estimates, LOS previews, and AoE candidates. The
accepted command still goes to the server for final validation and mutation.

## Verification

- TypeScript: `pnpm.cmd exec tsc -b --pretty false` from `apps/web-ui`.
- JSDOM tests: `pnpm.cmd exec vitest run --project jsdom` from `apps/web-ui`.
- Browser tests: `pnpm.cmd exec vitest run --project browser` from
  `apps/web-ui`.
- CSS lint: `pnpm.cmd run lint:css` from `apps/web-ui`.
- Token validation: `pnpm.cmd run validate:css` from `apps/web-ui`.

## Guest identity and retryable failures

The server-injected demo context selects `/demo/me`, demo membership/roster
routes, and the guest WebSocket query. Browser code does not read the HTTP-only
guest JWT and must not overwrite normal account credentials. See
[Auth and roles](features/AUTH_AND_ROLES.md).

`WebClientProtocol` owns retries for server replacement (1012) and command/frame
budget rejection (1013). Preview overload drops disposable updates. Renderer
disposal releases pending image callbacks and GL textures through Rust ownership.
See [WebSocket messages](reference/WEBSOCKET_MESSAGES.md) and
[Rust/WASM engine](RUST_WASM_ENGINE.md).
