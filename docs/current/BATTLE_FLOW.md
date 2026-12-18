# Battle flow

Last source audit: 2026-12-10

Battle flow is command-oriented now. React can help the user plan a turn, and
Rust/WASM can draw previews, but the server is the only place that accepts
combat mutations.

## One sentence version

UI builds `combat_command` messages, the server applies them through
`CombatCommandService`, persistence records the accepted result, and clients
receive role-filtered combat views.

## Main path

```text
CombatDock / DM panel / canvas
        |
        | useCombatCommands
        v
WebClientProtocol: combat_command
        |
        v
ServerProtocol.handle_combat_command
        |
        v
CombatCommandService
        |
        | domain mutation + persistence
        v
CombatStatePresenter
        |
        v
ACTION_RESULT or ACTION_REJECTED
        |
        v
React stores + UI
```

The command path replaces the older direct combat mutation messages. Messages
such as `COMBAT_START`, `COMBAT_ATTACK`, `COMBAT_SPELL`, `TURN_END`,
`ACTION_COMMIT`, death-save requests, direct DM HP/resource/status edits,
opportunity-attack resolve, and direct cover/terrain mutations are no longer
the live mutation surface.

## Persistence transaction ownership

`CombatPersistenceService.persist_accepted` owns the standalone snapshot/journal
transaction. `stage_accepted(db, ...)` flushes the same records inside a trusted
caller's existing transaction and never commits or rolls it back. That caller
owns duplicate-race recovery, rollback of every staged resource, and publication
only after a successful outer commit. A returned staged result is provisional.
Regression owner: `apps/server/tests/unit/test_combat_persistence.py` covers
outer commit, outer rollback, and duplicate staging with unrelated pending work.

The authenticated combat protocol stages movement against a private table while
holding the session mutation lock and that table's write lock. Subsequent moves
and attack range checks read the staged positions. Acceptance commits only the
affected token positions/translated obstacle geometry with the combat snapshot
and journal. It never saves a separate move or rewrites unrelated token stats.
Live table/entity references receive the committed moves before publication.

A later invalid action or failed transaction discards the draft; no reverse
database move is needed. Persisted source positions and encounter table identity
are rechecked before saving. Regression owner:
`apps/server/tests/unit/test_combat_movement_transaction.py` covers staged-write
failure, repeated movement, restart, duplicate replay, occupied/foreign targets,
stale durable positions, stat preservation, and cancellation ownership.

If `commit()` raises, acceptance resolves its receipt using a fresh ORM session
after locking the same stable game-session row. PostgreSQL recovery requires
READ COMMITTED and bounds that row-lock wait to five seconds. A plain receipt
SELECT miss cannot establish rollback while the original commit may still run.
A recovered receipt returns success; a confirmed miss permits rejection.

If lookup is unavailable, the protocol returns `ERROR` with
`code=combat_outcome_unknown`, `outcome=unknown`, and `resync_required=true`.
It does not send `ACTION_REJECTED` or restore a possibly committed cache. The
session is quarantined: later authoritative reads/mutations and table snapshot
saves/deletion cannot proceed. Heartbeats remain available. An empty dirty-save
queue does not allow final-disconnect cleanup to discard the retained session.

The next serialized state request or command attempts recovery before execution.
The server installs the verified movement/combat outcome, clears quarantine,
and sends current-role-filtered results. Lookup cancellation waits through
installation; a notification failure cannot change durable success to rejection.
Reload to check an uncertain outcome before retrying; the server does not invent
a replacement operation ID or replay a new action automatically. Restart instead
hydrates committed database state; general lifecycle retry lookup after an ended
encounter and browser-wide operation reconciliation remain separate work.

This transaction does not unify character-sheet edits with combat stats or add
durable identity for table creation/XP. Pre-combat environment snapshots retain
their separate failure/outcome contract.
Legacy direct service callers supplying their own movement callback retain
responsibility for that callback's persistence; the authenticated protocol uses
the detached draft path.

## Command envelope

The browser sends one message type for combat mutations:

```json
{
  "type": "combat_command",
  "data": {
    "sequence_id": 123,
    "commands": [
      { "type": "move", "actor_id": "c1", "table_id": "t1" }
    ]
  }
}
```

`sequence_id` is used for idempotency. If the same accepted command is received
again for the same requester, the server returns the stored result instead of
applying it twice.

The per-session protocol mutation lock serializes `combat_command` with table,
sprite, wall, paint, session, and other authoritative writes. One session's
commands run in waiter order; another session uses a different lock. The lock
also covers validation, in-memory mutation, persistence, rollback, and
handler-owned broadcasts, so a second command cannot observe half-applied or
half-rolled-back combat state.

Command batches are all-or-nothing. If command 2 fails, command 1 is rolled
back and the client receives `ACTION_REJECTED` with `failed_index` and a
reason.

## Supported command families

`CombatCommandService` currently accepts:

- lifecycle: `start_combat`, `add_combatant`, `end_combat`;
- movement: `move`;
- action resolution: `attack`, `cast_spell`;
- utility actions: `dash`, `dodge`, `disengage`, `end_turn`;
- initiative and turns: `roll_initiative`, `set_initiative`,
  `remove_combatant`, `skip_turn`;
- death saves: `roll_death_save`;
- opportunity attacks: `resolve_opportunity_attack`;
- DM overrides: HP, temp HP, damage, healing, resource grants, conditions,
  damage traits, surprise, AI config, and spell-slot restore;
- table environment: `set_terrain`, `add_cover_zone`, `remove_cover_zone`;
- audit recovery: `revert_action`.

The DM combat panel uses `ai_action` to ask for advice for an eligible NPC.
The matching `ai_suggestion` appears in the panel for DM review.

Select a combatant to edit their saved resistances, vulnerabilities, and
immunities. **Save damage traits** sends only the changed lists, bound to the
displayed encounter and version. Clear a field to remove that list. Selecting
another combatant opens their saved values.

`COVER_ZONES_SYNC` remains a read/sync message. Cover-zone writes use
`combat_command`.

## Server authority

`apps/server/service/combat_command_service.py` is the combat write model.

It owns:

- Pydantic parsing of command payloads.
- Role and ownership checks.
- Turn rules and DM bypass rules.
- Movement validation and final movement cost.
- Opportunity-attack warnings and confirmed movement.
- Action economy and resources.
- Attack, spell, utility, condition, death-save, and override mutation.
- Table environment mutation for terrain and cover.
- Rollback when validation or persistence fails.

The protocol handler in `apps/server/service/protocol/combat.py` is a thin
boundary. It parses the envelope, builds a `CombatCommandContext`, calls the
service, and broadcasts the result.

## Combatant creation

Combat start and actor add use `CombatantFactory`.

React sends actor references:

- table token id;
- optional character id;
- optional display fallback name.

The server derives authoritative stats from the table token, linked character,
or compendium/NPC data. Explicit DM overrides are limited to safe display/core
stat fields. Ownership, spell slots, save modifiers, action definitions, damage
traits, and other rules metadata are server-derived.

Spell saving throws resolve their bonus from the target combatant's stored
`save_modifiers`, accepting short and full ability names. An explicit resolver
bonus still overrides that lookup, including zero. Spell damage carries its
damage type into HP application so resistance, immunity and vulnerability
apply to both attack-roll and saving-throw spells. `test_spell_defenses.py`
checks the resulting HP and resource use.

## Movement and opportunity attacks

Combat movement has one write path:

```text
canvas drag or planned move -> combat_command move -> CombatCommandService
```

The server requires source and destination coordinates. Client movement cost is
diagnostic only. The server computes or validates the final movement cost using
the active combatant, session rules, difficult terrain, and movement validator.
Table dimensions, entity positions, wall geometry, and movement endpoints are
all pixel-space values. Cell-mode movement snaps endpoints to grid-cell centers;
pathfinding divides pixel dimensions by `grid_cell_px` when deriving its
inclusive cell bounds. It must not scale table dimensions by the grid size.
The stored token position is the authoritative route start. A client may
propose at most 1,000 pixel-coordinate waypoints, but the server requires a
finite, in-bounds coordinate pair at every point and exact route endpoints
before checking every segment and computing cost. There is no collision-bypass
or `trust_client` validation tier; persisted legacy values load as
`lightweight`.

Raw `SPRITE_MOVE` is kept for non-combat table movement. It is blocked for
encounter actors unless the DM is doing an explicit table-edit override.

If movement would trigger an opportunity attack, the server accepts a held
movement intent and prompts eligible reactors in route order. The mover's
position and movement budget stay in place until the windows settle and the
server revalidates the route. DMs can set a combatant's **Combat faction**
to group allies for opportunity attacks, close-range ranged threats, and NPC suggestions. Neutral combatants have no allies or enemies for these rules. An unassigned fighter uses the default for its player or NPC role.

Combat movement stages only the validated route's final position and translated
geometry, then commits them with acceptance in the authenticated session.
The saved position and published route use the validator's canonical start and
snapped endpoint, not unchecked requested coordinates. The public session code
identifies combat state and journal lookup; it is not a table-persistence
foreign key. Weapon-range checks convert pixel positions using the saved
`grid_cell_px` and `cell_distance`, converting meters to feet when needed.
Grid visibility does not change physical range.

`test_combat_range_units.py` checks adjacent and distant targets for feet,
meters, custom cell scales, and hidden grids.
`tests/integration/test_trusted_session_workflow.py` exercises production
session dispatch, a move/attack envelope, discarding staged movement after a
later command fails, duplicate replay, end turn, reconnect, and combat/table
reconstruction from SQLite. Its exact pixel route explicitly uses free movement.
Cell-mode snapped endpoints and stale client route starts are covered by
`tests/unit/test_combat_movement_transaction.py`. Character/token stat writes
remain a separate consistency boundary.

## Planned turns

The player or DM can plan a sequence in React:

```text
move -> attack -> end_turn
```

`plannedCommand.service.ts` builds schema-complete command intent. `CommitButton`
sends the whole sequence as one `combat_command` batch. Accepted commands clear
planning state through the `ACTION_RESULT` handler. Rejected commands keep the
plan visible so the user can fix it.

## UI surface

`CombatDock` is mounted on the main canvas play surface.

When no encounter is active, a DM sees a compact **Set up combat** launcher;
the full setup panel does not open merely because the dock mounted. The setup
state closes when the session changes. Non-DM users do not receive an empty
combat dock.

Pre-combat setup offers either the linked tokens on the active table or an
empty encounter. A linked-token candidate must belong to that table, be on the
tokens layer, and reference a character already loaded in the browser store.
Starting remains disabled until the active table is server-confirmed (not
`local`, `syncing`, or `error`) and has a valid UUID. Both start paths send that
authoritative table ID; an optimistic local table ID is never used to start
combat.

It brings together:

- current actor summary;
- initiative and turn state;
- selected actor inspection through `useCombatSelection`;
- player/DM action controls;
- movement planning;
- planned queue commit/cancel;
- DM controls through `DMCombatPanel` and small sub-panels.

Combat UI sends through `useCombatCommands`. It should not call
`ProtocolService.getProtocol()?.sendMessage(...)` directly for combat
mutations.

## Privacy and broadcasts

The server uses `CombatStatePresenter` to build role-aware views.

- DMs receive full combat details.
- Players receive only the information their role should see.
- Spectators receive spectator-safe state.

NPC private fields, hidden combatants, rollback snapshots, and rich rules
metadata are filtered from player-facing messages.

`available_actions` contains validated executable definitions only for DMs and
the controlling player's own non-NPC actor. Other players and spectators receive
neither that catalogue nor the actor's raw action definitions. Action references
are derived from the encounter actor, not browser-provided mechanics. Recipient
coverage lives in `test_combat_action_presentation.py`.

The browser accepts these filtered views through `useCombatStore.setCombat`.
Missing controller grants become an empty local grant list; omitted NPC HP and
max HP become null, and hidden AC/AI metadata stays absent. Components never
infer control or private stats from omitted fields. Real presenter fixtures in
`combatPrivacy.test.tsx` cover player, spectator and controller views across NPC
and player turns.

Accepted command responses are broadcast as `ACTION_RESULT` with a filtered
combat view per recipient. Rejections are sent to the requester.

## Persistence and recovery

Accepted combat commands are persisted through `CombatPersistenceService`.

Combat start, end, and round transitions calculate live state without issuing
SQL. The command service is the persistence owner: it commits the encounter
snapshot (including the ended marker) and accepted journal result together.
A rejected lifecycle transition therefore cannot reappear or disappear when
the encounter is reconstructed from committed rows. `CombatEngine.persist`
remains an explicit compatibility helper, not a lifecycle side effect.

The server records:

- command payload;
- result payload;
- requester;
- before/after snapshot data;
- monotonic `state_version`;
- a journal row in `combat_actions`.

The current encounter snapshot is updated after each accepted command. This
allows mid-round restore and lets the DM revert the latest eligible journal
entry, including a move or a batch containing movement. The DM panel sends
Revert on its own with the displayed encounter ID and state version.

Revert restores the preceding combat snapshot and undoes recorded token moves
in reverse order, restoring the exact saved positions and obstacle geometry.
The inverse moves, new receipt and incremented encounter version commit
together. Revert rejects stale requests, changed or missing tokens, occupied
return positions, and older movement entries without recorded effects. Map
edits use the terrain and cover controls. Reaction settlement, reopening a
pending movement and reverting a Revert are ineligible.

A client receiving an accepted receipt with a resync hint reloads the
encounter table when it is active. A known persistence failure restores the
previous live state. An uncertain commit quarantines further mutations until
durable receipt reconciliation. Legacy direct callers that supply a movement
callback own its persistence.

Synchronous combat database work runs in worker threads while the per-session
mutation lock remains held. This includes duplicate-command lookup, accepted
journal/snapshot persistence, restart restore, linked-character lookup during
combatant construction, session-rule loading during movement validation, and
pre-combat terrain/cover table saves. Combat journal workers use their own
ORM sessions. Table saves capture a detached snapshot on the event loop and
write it using a worker-owned ORM session under the table's save lock.
State-version application, restoration, and broadcasts remain on the serialized
event-loop task.



Unexpected exceptions while applying commands restore the pre-envelope combat
snapshot before returning a generic rejection, including earlier mutations in
the same batch. Cancellation raised during application also finishes restoration
before propagating. This application guard ends before durable persistence;
uncertain commits retain their existing quarantine/recovery path.
`test_combat_application_rollback.py` verifies resources, concentration, prior
commands and cancellation alongside the persistence/cancellation regressions.

Combat command cancellation waits for the submitted operation to settle,
including cache installation or rollback. Protocol dispatch also retains the
session mutation lock through recipient-filtered peer publication, even after
repeated cancellation. A command cancelled before acquiring session ownership
does not execute. Transport cancellation may still lose its requester receipt;
reconciliation must inspect the durable outcome instead of assuming rejection.

Synchronous join/choice-encounter and permission lookup paths can still block
the event loop; worker coverage is not universal. Wall writes already use
worker-owned transactions before publication.

## Table environment

Terrain and cover edits affect combat validation and visibility decisions, so
they use the command path too:

- `set_terrain`;
- `add_cover_zone`;
- `remove_cover_zone`.

The DM combat panel can mark, unmark or clear difficult terrain on the
encounter table. Terrain uses zero-based grid columns and rows. The panel
also adds or removes cover zones in table pixels. A rectangle uses
`x, y, width, height`, a circle uses `x, y, radius`, and a polygon uses
space-separated `x,y` pairs. During a pending opportunity attack, resolve or
cancel the reaction before editing the map. Each table supports up to 8,192
difficult terrain cells. DMs can remove or clear terrain on older tables above
the limit. Previewing movement with terrain enforcement pauses on those tables
until the terrain fits.

Send one terrain or cover command per envelope. During combat it must target
the encounter table. Each accepted edit advances the encounter version and
commits alongside its receipt in one database transaction. The live table is
updated after durable acceptance. If the commit response is lost, receipt
recovery installs the edit only after proving it committed. Advance turn
plans from the new encounter version. To reverse a map edit, use the
environment controls.

Outside combat an individual edit saves the table without an encounter
journal and restores the previous environment on a reported save failure.
Table loads skip malformed legacy cover entries and retain valid zones.
A corrupt cover JSON field is logged and treated as empty.

## Rust/WASM role

Rust/WASM is preview-only for combat.

It may calculate:

- ghost movement;
- movement range overlays;
- local distance estimates;
- LOS previews;
- AoE candidate targets;
- canvas rendering and interaction feedback.

It does not commit combat state. The server validates and applies the final
movement, resources, attacks, spells, cover, terrain, and turn state.

## Adding a combat mutation

1. Add the command type and payload fields in `CombatCommandService`.
2. Implement validation, mutation, rollback, and result data in the service.
3. Add persistence coverage when the command is accepted.
4. Add a helper in `useCombatCommands` if UI sends it directly.
5. Update the relevant UI component to use the helper.
6. Add server behavior tests and a UI/protocol test at the user boundary.
7. Do not add a new direct websocket mutation message unless it is explicitly
   non-combat or temporary migration work.

## Messages that are still allowed outside commands

These are query, view, suggestion, or infrastructure messages rather than
combat mutations:

- `COMBAT_STATE_REQUEST`;
- `COMBAT_STATE`;
- `ACTION_RESULT`;
- `ACTION_REJECTED`;
- `TURN_START`;
- `INITIATIVE_ORDER`;
- `COVER_ZONES_SYNC`;
- `ATTACK_PREVIEW`;
- `AI_ACTION`;
- encounter view/progress messages that do not directly mutate combat state.

## Persistent stats and active encounter resources

Combat setup reads canonical linked character HP/maxHp/AC before token projection
hints. Saved token identity/controllers remain authoritative; an unlinked token
cannot attach a client-supplied character during setup. Source lookup failures
reject entry without accepting a snapshot or journal. Explicit supported DM setup
overrides affect the encounter only, and new combatants must use its current table.

Character edits during combat update persistent source/token projections, including
their receipt recovery path. They do not heal, damage, change AC or replenish
resources in the active encounter. Combat commands own those values until removal
or completion. Raw sprite writes cannot change active token links/controllers/
saved HP/max-HP/AC or delete the token, even after restart. Cosmetics and the
existing DM movement override keep their rules. Ending combat records a
pending HP review for each eligible player character. Eligibility requires
exactly one combatant with that character link and a matching saved token on
the encounter table.

After combat, the character owner can open the sheet, choose **Review combat
HP**, compare current sheet HP with the final combat HP, and choose **Save
combat HP**. The save requires the reviewed encounter and sheet version. A
newer sheet edit or combat result requires a fresh review. Reviews are
available between encounters, and the final HP must fit the sheet's current
maximum. Later encounters start from the persistent sheet.

## Critical damage resolution

The attack roll determines whether damage is critical. Ordinary damage dice
do not need their own natural-critical flag. `double_dice` rolls another copy
of each damage die and adds the modifier once; `max_dice` maximizes the original
damage dice; `double_total` doubles dice plus modifier. Bounded formula parsing
applies before any extra roll. Dice and attack-resolver tests assert actual
damage totals rather than only the critical flag.

Structured spells support attack rolls, saving throws, automatic damage, and healing. Save effects explicitly choose half or zero damage on success. Casting another concentration spell replaces the one the caster was maintaining.
Attack and spell critical rules use the encounter settings.

Concentration saves use the actor's saved Constitution saving-throw bonus,
with the Constitution ability modifier as a fallback. The DC is the higher
of 10 and half the damage after resistance, immunity and vulnerability,
rounded down. Damage absorbed by temporary HP still counts. Reaching 0 HP
or becoming incapacitated ends concentration immediately. See the
[2014 spellcasting rules](https://www.dndbeyond.com/sources/dnd/basic-rules-2014/spellcasting#Concentration)
and [2014 Sage Advice](https://www.dndbeyond.com/sources/dnd/sac/sage-advice-compendium).

## Executable action references

Attack and spell controls select from `available_actions` on the current actor.
Both immediate and planned commands submit the selected `action_id` and targets.
Use the **Spell targets** checkboxes to choose recipients for a structured
spell with multiple targets. For a single-target heal, use **Healing target**.
You can choose the caster or a combatant at zero HP who has yet to be defeated.
The server validates every target and applies healing up to maximum HP. Action
and slot spending follow the saved spell definition.

DMs can choose **Manual resolution (DM)** to cast a spell with automatic damage
or healing. Supported cantrips and manual level-zero casts require no spell
slot. DMs can use typed DM Overrides for other effects. Immediate and planned
actions use the encounter table even when the user is viewing another table.
The combat dock's **Combat log** shows recent actions with the latest first.
Actor and target names come from the visible roster, and healing totals follow
HP visibility. Planned commands without an
explicit table inherit the encounter table before the currently viewed table.

See [Combat commands](reference/COMBAT_COMMANDS.md#structured-action-definitions)
for the metadata contract, accepted effects, authority checks and limitations.

## Session combat rules

In **Session Rules**, choose the death-save and critical-hit defaults for new
encounters. A DM can override those defaults at encounter creation. The saved
defaults govern the encounter for its lifetime. The DM adjudicates massive
damage using the existing combat overrides.

Range, cover, and spell-slot settings apply to subsequent commands in the
current encounter after the rules save settles. Turning off **Enforce spell
slots** lets a caster use an authorized leveled spell with zero slots and
preserves any slots they have. The spell still spends an action. The browser
enables these spells in both immediate and planned controls, and DMs can select
a spell level for manual damage or healing.

Under **NPC Visibility**, choose exact HP, a health description, or hidden HP.
AC and conditions have separate toggles. Saving the rules refreshes the current
combat view for players and spectators as soon as the server settles the save.
The refresh keeps the same encounter version and replaces the previous view.
See [Combat command results](reference/COMBAT_COMMANDS.md#server-result-messages) for how the
server applies visibility to combat data.

## Turn limits and remaining resources

Under **Turn limits for new encounters** in **Session Rules**, set the starting
actions, bonus actions, and reactions for each combatant. The encounter saves
those limits at creation and refreshes a combatant's pools on their own turn.
Zero is a valid limit. The DM can grant additional resources during an
encounter, and those grants last until the combatant's next refresh.

The action bar shows unspent resources and the strikes left in a paid attack
action. The first strike spends one action and any remaining strikes use it.
Structured bonus-action attacks and spells use the separate bonus-action pool.
The plan footer shows queued spending against the current actor's available
counts and accounts for strikes already paid for. The server validates
each command when the plan is sent. Accepted spending survives reload and
receipt replay. See [Combat commands](reference/COMBAT_COMMANDS.md#turn-resource-limits)
for the resource and compatibility rules.

## Durable death-save stabilization

The accepted third success is retained in the encounter's existing death-save
counter. A non-defeated actor at 0 HP with three successes remains stable after
reload. The accepted command receipt can replay without a new roll. A fresh
request is rejected until stability clears. The snapshot and receipt use the
same transaction, and the wire contract retains its existing fields.

Older encounters where the third success was already cleared do not retain that
historical status in their current snapshot. New stabilization is preserved
through the normal save and restore path.

## Visible turn positions

Public views remap `current_turn_index` into the active, visible combatant list.
If the real current actor is hidden, the public index is `-1`: the browser shows
no current actor or turn controls. Filtering never grants another actor that
turn. Defeated actors are excluded from both turn rosters only when
`settings.skip_defeated` is enabled (the default). When disabled, source, public
and browser rosters retain those entries so the current actor remains aligned.
Retaining a defeated actor in initiative does not grant action or planning controls.
When a roster edit or defeat status change moves the current actor to another
index, the engine keeps that actor on turn and preserves spent resources. This
applies to initiative re-sorting after rolls or manual edits, removal of
another combatant, and defeat or
healing that changes the active roster. If the current actor is removed or
excluded by `skip_defeated`, the next eligible actor starts a turn and refreshes
their resources. Passing the end of initiative advances the round and ticks
conditions, including when the last slots are skipped for surprise. If an
opportunity attack defeats the mover, the held move is cancelled and the turn
handoff is part of the same accepted command.

Planning submissions use cryptographically random JavaScript-safe numeric
identities across tabs and reloads. An acknowledgement clears only the action
IDs captured by the matching local submission. Peer broadcasts, stale results,
and later local edits preserve the unsent queue. Rejection leaves the submitted
actions available for correction.

Canvas movement and WASM sprite-action tracking use the same cryptographic
numeric identity allocator. Supplied numeric action IDs must be canonical positive
JavaScript-safe integers, so acknowledgement strings still match their local
tracking keys. If dispatch fails before acceptance, restore the previous pending
movement rather than keeping an unsent command or losing its predecessor.

## Movement preview and submission

The combat movement control uses the active encounter table's grid size and
cell distance, converting metres to feet. It configures the runtime-owned WASM
planner with current movement-blocking walls and doors, read-only obstacle
boundaries, difficult terrain, bounds and session diagonal/movement rules.
An unavailable scene or blocked route cannot produce a confirmable move.

The command handler checks whether an actor can move before validating the
route. A defeated or downed actor, or one who is grappled, paralyzed, petrified,
restrained, stunned or unconscious, cannot move or Dash. Incapacitation alone
blocks actions and reactions while allowing movement, which can still provoke
reactions. A blocked action or move spends no resources. End Turn and DM
turn controls remain governed by their own permissions. The planner closes an
ineligible move preview and keeps the draft available to inspect or stop.

The control displays the computed cost and destination. Confirmation queues the
same snapped or free-mode endpoint and path. The browser snaps when applicable,
then converts to the integer pixel position used by storage before pricing the
route in WASM. The server validates that canonical endpoint. Further
queued movement starts from that actor's previous queued endpoint and deducts
its estimated cost. The queue compares only the current actor and table's
planned spending against that actor's remaining movement. A movement preview
requires an active turn with a matching controlled token on the encounter table.
Turn, scene and rule changes discard incompatible previews. This control has
no automatic Dash purchase or movement-range heatmap.

Python and Rust measure each crossed terrain cell and carry alternating diagonal
costs across waypoints. Both the browser planner and the full server validator
use bounded search when generating a route. They compare a direct route with detours priced
under the current terrain and diagonal rules. Within the 8,192-expansion budget,
the search can return a cheaper route around difficult terrain. A valid direct
route remains available if the search budget runs out. The lightweight server
validator checks the submitted path without searching. The server recomputes
cost and legality and rejects plans that conflict with current state.


## Reaction windows during a plan

Planning commits ordered steps, submitting each movement separately. When the
server opens a reaction window, later steps wait; an accepted window represents
a held movement intent. Only the eligible reactor's controller and DMs receive
its prompt. Pass, expiry and used reactions advance the durable window sequence.
The mover or a DM can cancel the pending intent. A rejected step preserves the
remaining queue, and edits added after Commit stay unsent.

Movement completes atomically after the windows settle and revalidation passes.
Its original position and budget remain while pending. Incapacitation or
cancellation prevents completion. See [Opportunity attacks](reference/COMBAT_COMMANDS.md#opportunity-attack-workflow)
for authority, deadlines, restart recovery and current rules limits.


## Restoring a plan after reload

Combat drafts are saved in the current tab's session storage, scoped to the
signed-in user, game session and server session instance. Their encounter, table,
actor and round binding prevents a restored draft from silently applying to
another turn. An encounter-end broadcast immediately marks its unsent draft
stale while retaining its queued actions for explicit discard. Events from a
retired protocol cannot clear the current session's combat view. A valid draft
restores paused: choose **Review saved plan** before committing, or discard it. Closing the tab is not cross-device or long-term plan
storage.

Before sending each planned batch, the client saves its exact command body,
sequence ID and expected encounter version. Reload or reconnect first checks the
server's receipt for that submission. Acceptance removes only its captured action
IDs; later edits remain paused. An absent receipt keeps the original identity:
**Retry original saved step** sends the same body and ID, while **Check saved
submission** only queries the server. If the encounter ended or its version makes
the old command obsolete, the remaining draft can be reviewed or discarded.

The browser never resumes a whole restored plan automatically. Missing/invalid
storage, unknown outcomes and receipt timeouts pause planning and keep available
submission evidence. An unresolved submission cannot be discarded or replaced by
a newly numbered command. See [Combat commands](reference/COMBAT_COMMANDS.md#saved-plan-receipt-lookup)
for receipt and version-fencing details.
