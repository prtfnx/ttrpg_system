# Codebase review and remediation

Audience: contributors reviewing server, React and Rust/WASM correctness.

Status: current.

Last source audit: 2026-12-22 (chat delivery and history)

The 17 November review found 20 concrete defects across command authority,
state restoration, movement, public state projection and rendering. The table
records the resulting behavior after the approved repairs. IDs preserve the
original review ordering. Findings came from source tracing and targeted
reproductions; they are not a claim that every possible defect has been found.

## Python / FastAPI and shared Python engine

| ID | Original defect | Implemented correction and verification |
| --- | --- | --- |
| S1 | Unbounded client dice expressions could monopolize command handling. | Shared bounded parser validates before RNG/mutation; dice and input-budget regressions. |
| S2 | Client mechanics were trusted and omitted tables bypassed geometry checks. | Content-derived action references resolve saved structured mechanics; encounter table, targets, range, walls and shared obstacles are validated before spending. Authority tests verify unchanged state on rejection. |
| S3 | Application exceptions left partial live mutations. | Restore command snapshots for pre-commit exceptions and cancellation. Uncertain database commits require reconciliation and are never blindly rolled back. Fault-injection tests cover both boundaries. |
| S4 | Ordinary critical-hit damage was not increased. | Attack critical results drive bounded damage rolls under encounter critical settings; dice/resolver assertions check totals. |
| S5 | Spell resolution lost save modifiers and damage types. | Canonical actor statistics and explicit attack/save/automatic effects drive typed damage, saves and concentration. |
| S6 | Movement assumed five feet per cell. | Both validator entry points use table units converted to feet, shared route costs and crossed-cell terrain sampling. Core and server tests cover units and waypoint splitting. |
| S7 | Collision used simplified rectangles inconsistent with rendered obstacles. | Shared bounded world-space boundaries cover transformed rectangles, ellipses, polygons and lines; spatial indexes use their actual bounds. |
| S8 | Filtering hidden NPCs changed the meaning of the turn index. | Remap to the visible active roster; publish -1 when the real actor is hidden. Presenter tests cover hidden and defeated actors. |
| S9 | Arbitrary chat metadata entered authoritative history. | Server-owned identity plus an explicit public-field allowlist for new chat entries; serialization tests. |
| S10 | Retention database cleanup blocked the event loop. | Bounded workers own database sessions and publication returns to the event loop; worker-thread tests. |

## React frontend

| ID | Original defect | Implemented correction and verification |
| --- | --- | --- |
| F1 | Legitimate role-filtered combat state crashed actor controls. | Normalize public actor fields before store/UI use; browser state tests. |
| F2 | Planned command identities repeated across reloads/tabs. | Cryptographically random JavaScript-safe numeric identities across combat send paths; database integer compatibility checked. |
| F3 | Peer acknowledgements deleted local unsent plans. | Match the local pending submission and remove only its captured action IDs. Peer results, late responses and later edits preserve the queue. |
| F4 | Cast Spell could spend resources without applying the advertised effect. | Select only executable structured actions; serialize references in immediate/planned flows. Unsupported effects use explicit DM manual resolution. |
| F5 | Planning ignored live units/blockers and submitted a different destination. | Configure the runtime-owned planner from current table/rules/read-only geometry. Queue its snapped/free endpoint and actual path, with actor/table-specific prior movement. Unavailable/blocked scenes cannot be confirmed. |

## Rust / WASM renderer and engine

| ID | Original defect | Implemented correction and verification |
| --- | --- | --- |
| R1 | A-star path reconstruction swapped coordinate pairs. | Reconstruct complete coordinate pairs; detour/endpoints regressions. |
| R2 | Collision missed collinear overlap and closed-shape containment. | Shared contact/containment rules, including zero-length and same-cell paths; native regressions. |
| R3 | Renderer silently clamped valid grids above 200 pixels. | Align accepted renderer grid sizes through 500; real-browser rendering checks. |
| R4 | Lighting-layer visibility did not control rendered lights. | Gate the light pass by visibility; browser pixel checks. Remove ineffective generic light-opacity and fog layer controls; use the actual lighting/fog tools. |
| X1 | Players lacked obstacle geometry needed by local vision. | Versioned read-only boundaries outside editable sprite state. Privacy, revision/hydration, empty/invalid replacement and real-browser sight/shadow tests. |

## Documentation corrections

Current combat, chat, lighting/vision, movement and engine guides describe the
implemented contracts. Architecture guidance now reflects migrated workers.
Leaf READMEs link to current setup, compendium, test and text-sprite guides;
retired server_host paths and TextSpriteCreator examples were removed.
Read [Battle flow](BATTLE_FLOW.md), [Combat commands](reference/COMBAT_COMMANDS.md),
[Vision](features/WALLS_LIGHTING_FOG_AND_VISION.md) and
[Engine](RUST_WASM_ENGINE.md) for the maintained behavior contracts.

## Remaining scope and limits

All 20 original findings have implemented corrections. Further protocol work
covers message families incrementally. Combat and chat have generated browser payload types. Chat includes
client submissions, history queries and pages, moderation, live deliveries,
and confirmations. The server checks the submission contract separately
because `chat` also carries server deliveries. Other message families remain
for incremental migration.

- Automated combat supports structured damage and fixed-level healing with
  explicit targets. Areas, upcasting, conditions, summons and prose-only
  effects use DM manual resolution. A curated rules catalogue remains separate
  work.
- Opportunity attacks have durable server-owned windows and private controller
  prompts. Automated melee reactions use the DM's encounter factions, with
  party and opposition defaults. Non-damage reactions and stepwise movement
  spending remain separate rules work. The current move completes atomically.
- Movement previews are estimates checked again by the server. The bounded
  search compares routes using difficult terrain and diagonal costs. The
  movement control shows cost and destination. A range heatmap and automatic
  Dash purchase remain separate work.
- Read-only geometry protects editing authority and sprite metadata. Boundaries
  delivered to a player's browser are inspectable by that player.
- Plans now recover from tab-local session storage after reload. Recovery is
  scoped to user/session/encounter and pauses for review; it does not provide
  cross-device storage. Unresolved submissions retain their exact identity until
  acceptance or an encounter/version fence. Unavailable storage blocks planning.
- Legacy chat rows are not rewritten, but read projection now ignores their
  client-controlled authority fields. New typed roll events use a separate
  server-owned column; old unverified rolls preserve their plain text.
- PostgreSQL concurrency and fencing checks use an isolated PostgreSQL database.
  The required gate includes sprite-batch durability. It passed on an isolated
  local PostgreSQL 17 instance on 27 November 2026.

## Validation

The final remediation batch passed 2808 server unit/integration tests (122
skipped), 3500 frontend tests, 663 shared-core tests and 304 native Rust tests.
The real-browser suite passed 44 tests (one skipped), covering rendering and
the shipped planner exports. Later focused frontend checks cover the final
actor/table queue and disabled-speed-rule refinements.
TypeScript compilation, changed-file ESLint/Ruff, generated WASM fingerprint,
protocol binding consistency and current-documentation checks also pass.
See [Testing strategy](TESTING_STRATEGY.md) for commands and environment limits.


## Follow-up implementation, 24 November 2026

The approved reaction phase adds persisted windows, route-derived canonical
triggers, controller-only prompts, server-owned deadlines, cancellation, restart
recovery and replay-safe resolution. Membership, control, position and movement
legality are revalidated before completion. Planning pauses between ordered
chunks and retains acknowledgement ownership when its UI closes. Canonical
movement updates also reach detached browser state.

Migration `0016_chat_system_events` removes legacy JSON authority from history
and separates trusted roll events. Migration `0017_pending_combat_movement`
retains pending movement through encounter saves and restore. Deployment must
apply both migrations before starting the updated server.

The follow-up passed the full server unit/integration run (2838 passed, 122
skipped), with additional focused reaction/precision/lifecycle checks. Shared-core
verification passed 663 tests. The full frontend run passed 3508 tests, and
85 focused store/UI checks cover final acknowledgement and cancellation changes.
Ruff, TypeScript, changed-source ESLint, focused backend Mypy, protocol-binding
consistency and current-documentation checks pass. PostgreSQL execution remains pending an
isolated test database; its CI no-skip gate now includes sprite durability.


## Plan recovery follow-up, 24 November 2026

The approved reload-recovery phase adds a bounded versioned plan journal,
authenticated receipt lookup and encounter/version preconditions. Pending batches
save their exact payload before transmission. Restored drafts remain paused, and
an explicit retry preserves the original command identity. The server checks
accepted duplicates before version conflicts and returns a current role-filtered
view on conflict. A point-in-time absent receipt never permits blindly replacing
a still-current pending submission.

New isolated PostgreSQL regressions verify that probes wait for acceptance commit
or rollback and reject repeatable-read isolation. They require the existing
isolated PostgreSQL test URL and were not executed locally; the mandatory CI gate
includes their test module. No database migration is needed for this phase.

Recovery validation passed 3532 frontend tests, with 22 focused journal/controller
and UI tests repeated after formatting. The phase's full server run passed 2856
tests (122 skipped); the final receipt/version refinements passed 102 focused
backend tests. TypeScript compilation, changed-source ESLint/Ruff, focused backend
Mypy, protocol bindings and documentation checks pass. PostgreSQL-specific cases
remain unverified locally as described above.


## Submission and type-check follow-up, 24 November 2026

A table-switch regression showed planned attacks inheriting the visible table;
planned commands now inherit the encounter table first. All admitted planned
commands, including explicit saved-step retries, have a bounded acknowledgement
wait. A lost acknowledgement starts a receipt check while retaining the original
input and identity; it never automatically sends the command again.

Accepted command identities now own their original payload. Different input
cannot receive the old command's success, including through persistence staging
or unique-constraint race recovery. Command IDs use the receipt API's strict
JavaScript-safe integer bounds. Compatibility tests retain legacy missing/null
optional preconditions.

The full Python gates exposed missing geometry annotations, inferred empty-tuple
argument types, undeclared protocol dispatch/lock members and test assumptions
about optional state. These are corrected with explicit type contracts and
required-state assertions, without suppressing diagnostics. Full Mypy passes;
pinned Pyright analyzes 435 files with zero errors and zero warnings.

Validation passed 2870 server unit/integration tests (125 skipped) and 3536
frontend tests. The final type-contract refinements also passed 384 focused server
tests and 25 shared-core path/obstacle tests. TypeScript, changed-source ESLint,
repository-wide Ruff, protocol binding freshness and current-documentation checks
pass. PostgreSQL-specific tests remain unexecuted locally without an isolated
test database.


## Combat protocol follow-up, 25 November 2026

The approved combat schema phase adds canonical command/query/state/receipt and
result payloads, generated TypeScript types, typed command construction and
validated receive paths. Missing command arrays now reject before application.
Recovery results admit null combat and resync hints; public state validates actor
fields and excludes raw pending commands. Domain-model drift and real recipient
projections are checked alongside Python/browser boundary tests. The remaining
message registry still needs incremental payload-type migration.

The preceding small fixes moved canvas/WASM movement identities to the shared
cryptographic allocator, preserved pending ownership after failed sends, and
routed encounter-end events through the current protocol owner. Retired-session
events no longer erase a newer view, and ended drafts pause for explicit discard.


Validation passed the full server unit/integration run (2882 passed, 125 skipped),
all 3563 frontend tests and all 707 shared-core tests. TypeScript, changed-source
ESLint, repository-wide Ruff and full Mypy pass. Pinned Pyright analyzes 439 files
with zero errors and zero warnings. Generated protocol/type freshness and current
documentation checks pass, including LF/CRLF payload-generation regressions.
PostgreSQL-specific checks still require an isolated test database and were not
executed locally.


## Reaction and turn-order follow-up, 26 November 2026

A wall-occluded reach exit previously stopped reaction discovery for that reach,
losing a later visible exit on the same route. Discovery now continues until an
eligible exit is found; a real-geometry regression covers the route.

Public turn projection and browser selectors previously discarded defeated
actors even when `skip_defeated` was disabled. Recipient views now use the
encounter roster rule, retaining the hidden-current sentinel. Shared browser
selection aligns the store, inspection, initiative, controls and saved-plan
binding. DM-visible hidden entries no longer shift turn selection. Defeated
actors retained in initiative receive neither ordinary action controls nor an
eligible restored plan.

Validation passed 337 combat server tests and the full frontend suite (3577
tests). TypeScript, changed-source ESLint, repository-wide Ruff and full Mypy
pass. Pinned Pyright reports zero errors and warnings across 439 files.
PostgreSQL CI exposed a separate sprite-history restart conflict: integer-valued
rotations reloaded from FLOAT columns compared differently against JSON integer
journal values. History now compares exact numeric equivalents, preserving
boolean distinctions, integer precision and actual geometry changes. Operation
identity and request hashing retain their existing encoding. A local regression
reloads the database before every undo and redo; the PostgreSQL gate now covers
redo as well as undo.

All 107 canvas/history tests pass, including five new reload/conflict cases. The
full server run passed 2893 tests with 125 environment skips; its one no-op test
fixture was corrected and verified in the focused history run. Ruff, full Mypy,
Pyright, generated protocol freshness and documentation checks pass. PostgreSQL
verification for this batch was completed on 27 November. The original CI failure
was reproduced and repaired locally using database reloads.


## Planning and engine follow-up, 27 November 2026

The planning queue now shows the current actor's remaining movement and scopes
planned spending to that actor and table. The movement preview closes when the
selected token no longer owns the turn. A replaced or closed preview cancels
its pending request before WASM can publish a late ghost.

The combat engine keeps the current actor and their spent resources when
initiative sorting, another combatant's removal, or a defeat status change
shifts the turn index. Regressions cover the roster with and without defeated
actors, and the next turn after removal.

Validation passed all 3581 frontend tests and 2898 server tests (125 environment
skips in the SQLite run). The full integration gate passed all 136 cases with
zero skips using an isolated PostgreSQL 17.12 instance. It verified migrations,
receipt and writer fencing, and the prior sprite undo/redo failure after reload.
TypeScript, changed-file ESLint, Ruff, Mypy, Pyright, current documentation and
protocol generation checks passed.


## Turn handoff and controls, 30 November 2026

Removal or defeat of the current actor now initializes the successor's turn.
If initiative wraps, conditions tick once and the round advances, including
when surprise skips the remaining slots. A fatal opportunity attack cancels
the held move and starts the successor's turn within the same command.

The command handler and browser enforce both the session and encounter settings
for player End Turn. The initiative panel exposes DM skip and remove controls
for defeated entries. Defeated actors cannot roll a death save, and the panel
respects the encounter's death-save setting.

The full local suites passed 2908 server tests (125 environment skips) and 3588
frontend tests. Ruff, Mypy, Pyright, TypeScript, changed-file ESLint, protocol
binding freshness and current documentation checks passed.


## Action eligibility and initiative follow-up, 1 December 2026

The canonical combat command checks action and movement eligibility before
spending resources. Movement and reaction settlement distinguish incapacitation
from movement-blocking conditions. The browser disables ineligible controls and
keeps existing drafts available when a preview closes.

Help and Hide previously accepted and could spend an action without applying a
mechanical effect. The browser omits the controls and rejects these entries in
new submissions from existing plans. The server rejects new commands while
retaining the legacy wire shapes for receipt compatibility.

Rolling initiative now follows the same roster ordering as setting it and
retains the current actor and their spent resources. Players can roll initiative
once for an unassigned actor they control. DMs can still adjust initiative.

Validation passed 2923 server tests (125 environment skips), 3597 frontend tests
and 707 shared-core tests. Ruff, Mypy, Pyright, TypeScript, changed-file ESLint,
protocol binding freshness and current documentation checks passed.


## Durable stabilization follow-up, 2 December 2026

The third successful death save now stays in the saved encounter. An
undefeated actor remains stable at 0 HP across restore, and duplicate requests
return the accepted receipt. New rolls reject while stable. Damage that reaches
the actor, healing above 0 HP and explicit DM HP overrides reset progress.
Older snapshots that cleared the counters cannot recover that historical status.

The initiative panel reads the existing validated health and save counters and
shows Stable in place of the roll control. NPC counters follow the existing HP
visibility policy, and the wire schema remains compatible with older messages.

Validation passed 392 focused server tests, including a database restore and
receipt replay regression, 3599 frontend tests and all 707 shared-core tests.
Ruff, Mypy, Pyright, TypeScript, changed-file ESLint and Stylelint, protocol
binding freshness and current documentation checks passed.

## Movement and environment follow-up, 9 December 2026

Live terrain and cover edits participate in the combat transaction. The
review follow-up reloads an active table after a combat resync receipt and
validates the same integer endpoint that authenticated movement stores.
Full cover rejects execution before resources are spent. A shared 8,192-cell
terrain limit keeps authoritative maps usable by the browser planner.

The WASM planner and full server validator compare collision-free routes
using the same crossed-cell and diagonal cost rules used for route validation.

## Atomic movement undo, 10 December 2026

The latest eligible combat journal entry can restore both the encounter and
recorded token movement. Undo validates the saved token and destination,
applies inverse moves in reverse order, and commits them with the new receipt.
The DM panel binds the request to its displayed encounter and version.
Legacy movement entries without saved effects and reaction settlement remain
ineligible. The existing receipt recovery path also handles uncertain undo
commits.

## Owner-reviewed combat HP, 10 December 2026

Combat completion records a pending HP review for eligible linked player
characters. The character owner compares final combat HP with the sheet
and explicitly saves the reviewed version. The save updates the sheet and
same-session linked tokens and consumes the offer in the existing durable
character transaction. Regression coverage includes zero HP, privacy, stale
reviews, replay after restart and lost commit responses.

## Directional walls, 14 December 2026

Wall direction is applied by authoritative movement and combat targeting,
the WASM planner, and both renderer visibility and stencil shadows. DM
placement and editing use the ordered endpoints and show the blocking side
on the canvas. Type presets set the flags on placement, and a table change
discards a draft. The wall list uses tracked deletions so a rejected command
can restore the preview. Shared Python/Rust geometry cases cover both
directions and movement split at contact.

## Reaction factions, 16 December 2026

DMs can assign allies, opposing groups or neutral combatants for automatic
opportunity attacks. Faction edits are versioned, restored from the saved
encounter and private to DMs. Older encounters use the party and opposition
defaults, and existing request receipts keep their original identity.
Reaction discovery reuses one detached scene and checks attacks with the same
reach together.

## Structured spells and combat results, 17-21 December 2026

Saved healing spells resolve once per cast against explicit living targets.
Immediate casts and recovered plans use the same action reference. The server
caps healing at each target's maximum HP and spends the configured slot.
Attack and spell results and the combat log respect recipient visibility.
Damage results distinguish the roll, the amount after a save, and damage
after the target's defenses. DM edits preserve existing damage traits.

Concentration uses damage after defenses, including damage absorbed by
temporary HP. Reaching zero HP or becoming incapacitated ends concentration.
Zero movement speed survives encounter creation. Partial cover and Dodge
affect eligible Dexterity saves. Paralyzed, petrified, stunned, and unconscious
targets automatically fail Strength and Dexterity saves. See
[Combat commands](reference/COMBAT_COMMANDS.md) for the resolution order.

## Chat moderation protocol, 21 December 2026

The server and browser validate moderation requests and events against the
shared schema. The browser uses generated moderation payload types when
sending a request and replacing the displayed message. The event retains
the persisted message ID, including when the original author ID is null.

## Chat history and delivery, 22 December 2026

The browser validates server deliveries separately from client sends, which
share the same wire message type. History and receipts reconcile against
sender-scoped operations, and late responses preserve the latest moderation
state. The [chat guide](features/CHAT.md) covers retry and ordering behavior.
