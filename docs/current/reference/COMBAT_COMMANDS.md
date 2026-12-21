# Combat commands

Audience: contributors changing combat mutations or combat UI send paths.

Status: partial. This page catalogs the current command model and command
types. Use source code for exact payload validation.

Last source audit: 2026-12-09

## Source of truth

Combat writes go through one WebSocket message:

```text
combat_command
```

The server parses and applies it in
`apps/server/service/combat_command_service.py`.

The WebSocket boundary handler is
`apps/server/service/protocol/combat.py`.

The main browser send path is
`apps/web-ui/src/features/combat/hooks/useCombatCommands.ts`.

## Canonical wire types

Combat wire contracts were audited on 2026-11-25. The canonical definitions in
`packages/core-table/protocol/message.schema.json` cover commands, receipt queries,
public state and accepted/rejected results. Both Python decoding and browser Ajv
parsing use generated copies of that schema. The command list is required and
contains 1-50 entries; missing lists do not become empty executable batches. Wire
values are not coerced: plural entity/target IDs are arrays of strings.

Run `python packages/core-table/scripts/generate_protocol_types.py` after schema
changes. It also generates `apps/web-ui/src/lib/websocket/combat.generated.ts`;
`--check` detects stale types or packaged schema copies. Domain-model parity tests
make command, probe and executable-action schema drift fail verification.

Browser combat callers use `createCombatMessage` with generated command payloads.
Incoming messages use `parseCombatMessage` and the validated public-state adapter.
Health/controller fields may be omitted by role projection; normalization supplies
null health, empty control grants and unavailable resources rather than granting
missing values. State responses require encounter/table identity, round, turn
index and a combatant array. Omitted legacy phase/settings fields receive safe
UI defaults after validation.

`action_result` and `action_rejected` may contain `combat: null` and a boolean
`resync_required` during completion or recovery. Receipts discriminate accepted,
absent and unavailable outcomes and validate each outcome's metadata. Reaction
summaries contain read-only movement identity/deadline and authorized prompts;
the held command and raw trigger queue are excluded from the wire contract.
Heterogeneous effect results and rejection details remain explicit object extension
points. Server services still validate turn ownership, supported effects, geometry,
resources and commit outcomes.

## Envelope

The client sends:

```json
{
  "type": "combat_command",
  "data": {
    "sequence_id": 123,
    "commands": [
      {
        "type": "move",
        "actor_id": "combatant-id"
      }
    ]
  }
}
```

`sequence_id` is a strict integer from 0 through 9,007,199,254,740,991;
booleans, numeric strings, floats and out-of-range values are rejected. Legacy
callers that omit it still default to zero; browser commands allocate fresh
cryptographic identities.

If the same accepted command is received again for the same requester and
encounter, its persisted result is returned instead of applying it twice. The
accepted identity also owns its original input: a different payload returns
`combat_identity_conflict` before mutation. Persistence checks this binding again
under its acceptance lock and on a recovered unique-constraint race. Missing
legacy optional `combat_id` / `expected_state_version` fields compare the same as
null; non-null preconditions and command contents remain part of the input.

Command batches are all-or-nothing. If a command fails, the service rejects the
batch with `action_rejected`, `failed_index`, and `reason`.

Reload-safe planned batches also capture `combat_id` and integer
`expected_state_version`. A different encounter or stale version rejects before
mutation with `details.code` equal to `combat_encounter_changed` or
`combat_state_conflict`. The rejection includes the current role-filtered combat
view, or null. Accepted duplicates are checked before the version guard, so a
retry of the same accepted batch does not fail merely because its own acceptance
advanced the version. These preconditions are optional for existing immediate
command callers; the durable planning path requires both.

## Saved-plan receipt lookup

An interactive authenticated member can send `combat_state_request` with:

```json
{
  receipt_probe: {
    combat_id: encounter-id,
    sequence_id: 123
  }
}
```

The response is `combat_state` with the current role-filtered `combat` view
(possibly null) and a bounded `receipt` containing the requested `combat_id`,
`sequence_id`, and one of:

- `accepted`: includes the accepted `state_version`; no stored private result
  payload is returned.
- `absent`: includes `current_state_version` and `encounter_ended` from the
  persisted encounter.
- `unavailable`: absence could not be established, including quarantined uncertain
  commits or missing membership/encounter context. Keep the saved submission.

The requester comes from authentication, never a supplied user ID. Probe IDs are
strictly validated; sequence IDs must be JavaScript-safe nonnegative integers.
Disabled users and spectators cannot obtain receipts. The lookup uses a fresh
transaction and the same stable session-row lock as command acceptance. PostgreSQL
requires READ COMMITTED and bounds lock waiting to five seconds. Commit/rollback
barrier tests live in the mandatory PostgreSQL contract suite.

An absent receipt is a point-in-time observation: the original packet can still
arrive later. The browser keeps the exact sequence ID and command payload and
requires an explicit retry of that original step. It may release an absent
submission only when the encounter ended or its persisted version advanced beyond
the captured expected version, making a late original packet obsolete. A generic
rejection during recovery retains the identity until receipt confirmation; an
encounter/version conflict is a terminal fence. Unknown outcomes and query timeouts
remain blocked. Receipt probes and all admitted planned-command acknowledgement
waits have a ten-second browser deadline. An acknowledgement timeout retains the
exact pending body and identity and starts a receipt check; it never resubmits
automatically. Settled commands cancel their deadlines.
Reload/reconnect never automatically submits a restored plan.

## Command model

The Pydantic model is `CombatCommand`. It currently forbids extra fields.

Common fields include:

- identity: `type`, `actor_id`, `entity_id`, `entity_ids`, `combatants`;
- table context: `table_id`, `settings`, `names`;
- movement: `from_x`, `from_y`, `target_x`, `target_y`, `cost_ft`, `path`,
  `confirm_opportunity_attacks`;
- targeting: `target_id`, `target_ids`;
- action references: `action_id`; DM manual resolution: `manual`, `effect`, `save_half`;
- DM manual attack and spell data: `attack_bonus`, `damage_formula`, `damage_type`,
  `attack_type`, `range_ft`, `spell_name`, `spell_level`, `save_ability`,
  `save_dc`, `requires_attack_roll`, `is_concentration`;
- initiative and turn control: `initiative`;
- DM override data: `override_type`, `value`, `resource`, `condition_type`,
  `duration`, `resistances`, `vulnerabilities`, `immunities`, `surprised`,
  `ai_enabled`, `ai_behavior`, `slot_level`;
- opportunity attack resolution: `use_reaction`.

Do not use this list as a schema substitute. Check the model before changing a
payload.

## Command types

Current `CombatCommandType` values:

| Group | Commands |
| --- | --- |
| Lifecycle | `start_combat`, `end_combat`, `add_combatant` |
| Table environment | `set_terrain`, `add_cover_zone`, `remove_cover_zone` |
| Movement | `move` |
| Action resolution | `attack`, `cast_spell` |
| Utility actions | `dash`, `dodge`, `disengage`, `end_turn` |
| DM and turn control | `dm_override`, `roll_initiative`, `set_initiative`, `remove_combatant`, `skip_turn`, `roll_death_save`, `revert_action` |
| Reactions | `resolve_opportunity_attack` |

## DM override types

Current `DMOverrideType` values:

- `set_hp`
- `set_temp_hp`
- `apply_damage`
- `apply_healing`
- `grant_resource`
- `add_condition`
- `remove_condition`
- `set_damage_traits`
- `set_surprised`
- `set_reaction_faction`
- `configure_ai`
- `restore_spell_slot`

Current `DMResourceType` values:

- `action`
- `bonus_action`
- `reaction`
- `movement`

## Authority and role rules

The server applies role and turn checks in `CombatCommandService`.

DM-only command groups:

- combat lifecycle;
- table environment commands;
- `dm_override`;
- `set_initiative`;
- `remove_combatant`;
- `skip_turn`;
- `revert_action`.

Send `revert_action` as the only command in its envelope. The DM panel sends
`combat_id` and `expected_state_version` for the displayed state. A successful
Revert restores the snapshot before the latest journal entry and reverses its
recorded token movement in the same transaction. It writes a new receipt and
increments the encounter version. Retrying the same sequence returns its
receipt without applying the inverse again.

The latest entry must be eligible. Revert rejects movement entries without
saved effects, token conflicts, terrain or cover changes, reaction settlement,
any restoration that would reopen a pending move, and a prior Revert.

Owner-or-DM commands:

- `roll_initiative`;
- `roll_death_save`;
- `resolve_opportunity_attack`.

Players can roll initiative for controlled actors whose initiative is still
unassigned. A DM can adjust an assigned value. Manual edits and rolls both
follow the encounter's automatic sorting setting and preserve the current actor
and spent resources.

Normal turn commands:

- `move`;
- `attack`;
- `cast_spell`;
- `dash`;
- `dodge`;
- `disengage`;
- `end_turn`.

Help and Hide require DM adjudication. The browser omits their controls and
rejects these entries when building a new command from an old draft. The server
still decodes the legacy wire shapes for receipt compatibility and rejects new
Help and Hide commands before spending actions or persisting a result.

For normal turn commands, the actor must be the current combatant. Non-DM users
must also control that combatant. For `end_turn`, the session and encounter
must both allow players to end turns. The protocol uses the current session
rules, loading them from storage if the session cache is cold. A DM can still
end or skip the current turn. The initiative panel lets DMs skip a defeated
current actor retained by `skip_defeated: false`, or remove them from combat.
New encounters inherit the current session death-save and critical-hit settings.
A DM can explicitly set `death_saves_enabled` and `critical_hit_rule` in
`start_combat.settings`. The chosen settings persist for the encounter lifetime.
Critical-hit modes are `double_dice`, `max_dice`, and `double_total`.

`roll_death_save` requires an unstable, undefeated actor at 0 HP and enabled
encounter death saves. Three successes stabilize the actor at 0 HP. The engine
retains those successes, clears failures, and rejects fresh rolls while the
actor is stable. A natural 20 restores 1 HP and resets both counters. Manual
roll timing and controller or DM authorization remain in effect.

Stability clears when positive damage remains after resistance, immunity and
temporary HP, or when healing raises HP above 0. Healing that leaves HP at 0
preserves the current downed or defeated state. Explicit DM HP overrides reset
both counters. Public NPC views omit death-save counters when exact HP is
withheld.

## Turn resource limits

At encounter creation, the server copies `actions_per_turn`,
`bonus_actions_per_turn`, and `reactions_per_turn` from the current session
rules. A DM can override them explicitly in `start_combat.settings`. Limits
are whole numbers from zero through 1,000,000. Each combatant starts with the
saved limits, including a combatant added later, and refreshes the three pools at
the start of their own turn. Reactions are available before the combatant's
first turn and can be spent on eligible off-turn triggers.

- A regular attack spends one action on its first strike. Additional strikes
  within that attack action are already paid. A new attack action requires
  another action from the pool.
- Dash, Dodge, Disengage, and ordinary spells each spend one action. A saved
  structured attack or spell can specify `action_cost: "bonus_action"` on the
  outer action entry. A bonus attack spends one bonus action per strike.
  Opportunity attacks use one reaction and require an eligible regular melee
  attack. Passing or expiry leaves the reaction pool available.
- The DM's `grant_resource` override adds a positive whole number to the
  action, bonus-action, or reaction pool. The resulting count can exceed the
  per-turn limit until the next refresh, up to 1,000,000.

Encounter snapshots, journal entries, and receipts carry the remaining counts.
Older snapshots restore one or zero from each availability flag. An open
legacy attack with an available action reserves that action and keeps its
remaining strikes. Public state carries the counts and derives the legacy
`has_action`, `has_bonus_action`, and `has_reaction` flags from unspent
resources. The browser accepts either representation.

## Server result messages

Accepted commands return or broadcast `action_result`.

Rejected commands return `action_rejected`.

Accepted result data includes:

- `accepted`;
- `sequence_id`;
- `applied`;
- optional role-filtered `combat`;
- optional `state_version`;
- optional `duplicate`.

The protocol handler uses `CombatStatePresenter` so each recipient receives the
combat view appropriate for their role. For players and spectators, the
current session rules control exact, descriptive or withheld NPC HP, AC
visibility, and visibility of conditions, concentration and surprise. The
projection also filters action results, history and the final encounter
snapshot. Public attack results omit details for hidden targets. Public spell
results include only visible targets and apply the concentration setting to
each NPC target. Legacy concentration results with no target ID and remaining
NPC slot totals are DM-only. Damage trait lists for NPCs are DM-only in
both encounter state and override results. Exact healing amounts follow HP
visibility.
Public history omits damage totals and rolls for actions that included a
hidden target.

Accepted attack and spell damage accounts for resistance, immunity and
vulnerability before temporary HP absorbs any of it. Attack and opportunity
attack results also include the original `damage_roll`. Each spell damage entry
includes `damage_before_defenses`, after any saving-throw adjustment, and
`damage`, the amount after the target's damage defenses. The combat log sums
those per-target amounts for a cast.

DMs receive the complete encounter, including hidden NPCs. If the session
policy cannot be loaded, the public view withholds NPC details.

## Persistence and rollback

Accepted encounter mutations are persisted through
`CombatPersistenceService.persist_accepted`. Noninteractive roles are rejected
before duplicate lookup or command execution, even if a controller list still
contains the caller.

The persisted record includes the command payload, result payload, requester,
before/after state, and state version. If persistence fails, the service
restores the prior combat state and rejects the command.

Authenticated movement uses a detached table draft. Token movement and the
encounter journal commit in one transaction; rejected application discards the
draft and restores the pre-envelope combat snapshot. Legacy direct callers
supplying their own movement callback own that callback's persistence.
Unexpected application errors also restore the whole batch before rejection.
Cancellation settles restoration before propagation. An uncertain commit is
reconciled through a fresh session and stable row lock; an unavailable outcome
quarantines the session and reports `combat_outcome_unknown` without restoring a
possibly committed cache. See [Battle flow](../BATTLE_FLOW.md) for recovery.

Table environment commands (`set_terrain`, `add_cover_zone`,
`remove_cover_zone`) require a DM role and an envelope containing a single
command. During combat, `table_id` must match the encounter table and there
must be no pending reactions. The DM panel includes the encounter ID so an
edit aimed at an old encounter rejects. The table delta and encounter receipt
commit together. An accepted edit advances the combat state version, and a
duplicate receipt leaves the table untouched. Environment edits are reversed
with an explicit terrain or cover command.

Terrain modes are `add`, `remove`, and `clear`. Cell coordinates are signed
32-bit integer column and row pairs. Additions cannot raise a table above
8,192 cells. Removal and clearing remain available on legacy oversized maps. Cover edits require validated zone
geometry. Outside combat, individual environment edits retain table-only
persistence.

## Related non-mutation messages

These combat messages exist outside `combat_command` because they are queries,
views, suggestions, or prompts rather than accepted combat writes:

- `combat_state_request`
- `combat_state`
- `cover_zones_sync`
- `attack_preview`
- `attack_preview_result`
- `ai_action`
- `ai_suggestion`
- opportunity-attack warning and prompt messages
- `action_result`
- `action_rejected`

DMs can send `attack_preview` with an `attacker_id`, `target_id`, and optional
`table_id`. The table defaults to the encounter table. Tokens must have valid
positions and a clear sightline. Optional attack bonus, damage formula, damage
type, and attack type describe the simulated roll. The response uses the same
cover and effective AC as the resolver and reports any rolled damage. Preview
rolls leave combat resources and health intact.

## Change checklist

1. Add or update `CombatCommandType`, `CombatCommand`, or override enums.
2. Add validation and mutation logic in `CombatCommandService`.
3. Preserve rollback behavior for failed batches.
4. Preserve persistence behavior for accepted commands.
5. Update `CombatStatePresenter` only if role-filtered output changes.
6. Update `useCombatCommands` or focused combat UI services for browser sends.
7. Add server tests for validation, authority, mutation, rollback, and
   persistence.
8. Add browser tests for the user-facing send path when UI changes.
9. Update [Battle flow](../BATTLE_FLOW.md) if the command model changes.

## Combatant source authority

Database-backed start_combat/add_combatant requires a token in the selected table.
Its saved character link and token controllers override flat client identity hints.
Linked canonical HP/maxHp/AC take priority over stale token projections, including
zero/null clears. Unlinked tokens retain saved independent stats. Supported explicit
DM entry overrides still apply to encounter values without editing the source.
A saved speed of zero gives the actor a movement budget of zero when they
enter combat.

Missing/archived/invalid linked sources, unknown tokens, unresolved legacy stat
locations and character lookup outages produce action_rejected before snapshot/
journal acceptance. No client fallback is installed on that path. add_combatant
also requires the active encounter's table. These checks leave an existing
encounter unchanged. Isolated non-database factory consumers retain compatibility
fallbacks; they are not the production persistence contract.

## Computational input limits

A combat envelope admits at most 50 commands and rejects non-finite numeric
fields before application. Damage formulas use the shared bounded dice parser:
1-200 characters, at most 10 additive terms, 100 total positive dice, die sides
from 1 to 1000 and integer modifiers bounded to 1000000 in magnitude. Constants
and short forms such as `d6` are supported; negative dice groups, trailing junk,
zero-sided dice and zero-count dice are rejected before any RNG or mutation.
Whitespace and letter case are normalized. `test_combat_input_budget.py` and
the shared `test_dice.py` regressions cover both the protocol and engine limits.

## Structured action definitions

`service/combat_actions.py` accepts explicit executable definitions in an
encounter actor's saved `actor_actions` entries. Each entry has a name and a
`combat` object with `schema_version: 1`, `kind` (`attack` or `spell`), `effect`
(`attack_roll`, `saving_throw`, `automatic`, or `healing`), and positive
`range_ft`. Damage effects require a bounded `damage_formula` and
`damage_type`. Weapon attacks use one target and their stored `attack_bonus`.
Spells that use attack rolls or saves derive the corresponding statistics from
the encounter actor. A saving-throw definition requires a full ability name and
may set `save_half`. Spell level, concentration and a bounded target limit are
explicit metadata. Structured attacks and spells can spend a regular action or
a bonus action.

Definitions receive a content-derived `action_id` covering their resolved
mechanics. Unsupported/descriptive compendium entries remain for DM manual
resolution; the server does not infer rules from prose. The catalogue is bounded
to the first 64 source entries. `test_combat_action_definitions.py` covers
validation, reference stability and canonical spell statistics.

## Executing a structured action

Controllers and DMs receive `available_actions` in their authorized combat views.
Other players and spectators receive neither this catalogue nor raw actor actions.
An attack command supplies `actor_id`, `target_id`, and `action_id`; a spell uses
`target_ids`. `table_id` is optional, but if provided must match the encounter.
The server always loads the encounter table, including the staged movement draft
inside a batch. Missing token geometry, invalid units, excess/duplicate/hidden
player targets, closed sight-blocking walls and out-of-range targets are rejected
before spending actions, reactions, slots, or concentration. When cover is
enforced, full cover also rejects a target before spending. Cover zones count
boundary contact and containment consistently across their supported shapes.
Range uses table
units converted to feet and token positions, with no extra range allowance.
**Enforce range** and **Enforce cover** use the current session rules. Turning
range off skips the distance limit for attacks and spells. Opportunity attacks
still require melee reach, and every action still checks target eligibility and
line of sight. Session Rules retains the legacy sight setting in saved data.
Half and three-quarters cover grant +2 and +5 respectively to AC and
Dexterity saves. The server uses the strongest cover tier between the source
and each target. Turning off cover disables these bonuses for attacks,
spells, and DM previews. See the
[2014 cover rules](https://www.dndbeyond.com/sources/dnd/basic-rules-2014/combat#Cover).

Sightlines use shared obstacle boundaries, including transformed rectangles,
ellipses, closed polygons and world-space lines. Player vision receives these
boundaries separately from editable sprite metadata.

A ranged attack roll has disadvantage when a hostile within five feet can act
and has a clear sightline to the attacker. Distance uses the encounter table's
feet or metre scale. Hostility uses encounter factions. Invisible
attackers bypass this check, and blinded combatants cannot impose it.

Paralyzed, petrified, stunned, and unconscious targets automatically fail
Strength and Dexterity saves. The server skips the save roll and applies the
failed-save damage before resolving the target's damage defenses.

Dodge gives advantage on Dexterity saves and imposes disadvantage on attacks
from opponents the dodging combatant can see. It ends at the start of that
combatant's next turn, or sooner if they become incapacitated or their speed
drops to zero. See the [2014 Dodge rules](https://www.dndbeyond.com/sources/dnd/basic-rules-2014/combat#Dodge).

A prone attacker rolls with disadvantage. A prone target grants melee
advantage and imposes ranged disadvantage. Automatic critical hits against
paralyzed or unconscious targets require a melee hit. A selected natural 1
always misses, including when rolling with advantage.

References are re-resolved against the current saved encounter actor. A stale or
foreign reference is rejected. Supplying any mechanical field alongside a
reference is rejected, even if the value matches the definition. Clients send
intent and targets, without copying preview mechanics into the command.

```json
{"type":"cast_spell","actor_id":"caster-id","target_ids":["target-id"],"action_id":"action_from_available_actions"}
```

To author an executable entry, store explicit metadata in the saved character or
NPC source's `actions` array before starting the encounter. The factory preserves
that entry in `actor_actions`. For example:

```json
{
  "name": "Arcane bolt",
  "action_cost": "action",
  "combat": {
    "schema_version": 1,
    "kind": "spell",
    "effect": "attack_roll",
    "spell_level": 0,
    "damage_formula": "1d10",
    "damage_type": "force",
    "range_ft": 120,
    "attack_type": "ranged"
  }
}
```

A saved healing spell uses a `healing_formula` in its `combat` object.
Omit damage, attack-roll, saving-throw, and concentration settings.

```json
{
  "name": "Mend",
  "action_cost": "bonus_action",
  "combat": {
    "schema_version": 1,
    "kind": "spell",
    "effect": "healing",
    "spell_level": 1,
    "healing_formula": "1d8+2",
    "range_ft": 30,
    "max_targets": 2
  }
}
```

The caster can select themself or other eligible combatants, including a
combatant at zero HP who has yet to be defeated. Healing uses the same target,
range, sight, and cover checks as other spells. Self-healing needs no sightline.
The server rolls once and applies that amount to each target, capped at their
maximum HP. A full-health target gains zero HP. Restoring positive HP clears
death saves. The cast spends the configured action or bonus action and the
listed spell slot when slot enforcement is enabled. Non-DM result views show
exact healing amounts only for recipients whose exact HP is visible.

The **Manual resolution (DM)** control supports automatic damage and healing.
A manual healing command sets `manual: true` and `effect: healing` and supplies
`healing_formula`, `spell_name`, `spell_level`, `range_ft`, and `target_ids`.
Manual spells spend a regular action. Use typed DM Overrides for effects such
as conditions, summons, or other effects outside these fixed-level casts.
Opportunity attacks use durable server-owned triggers. Eligible controllers
and DMs receive a private prompt and resolve it using `trigger_id`, `actor_id`,
`target_id`, `use_reaction` and an authorized melee `action_id`. Outside an
active window, DMs retain the manual timing path. See the workflow below.

`test_combat_action_authority.py` exercises the command boundary and verifies
that rejected authority and geometry checks preserve the full encounter state.

## Opportunity-attack workflow

A validated move can open an accepted `awaiting_reactions` intent instead of
moving the token. The encounter snapshot and command journal retain the move,
requesting user, original route, ordered triggers, permitted action references
and current deadline. The move remains atomic: position and movement cost change
only when it completes. Cancellation or incapacitation leaves the original
position and unspent movement. Stepwise interruption with partial movement
spending remains a separate rules phase.

Triggers come from the validated route leaving canonical melee reach, converted
using table units. They check sight-blocking walls and shared obstacle geometry,
reaction availability, health, ability to act and Disengage. A route that enters
and later leaves reach can trigger. An occluded exit does not suppress a later
visible, eligible exit on the same route; each reach contributes its first
eligible exit within the existing geometry budgets. Hidden movers do not
generate player prompts. Only supported structured melee definitions are
automated. Each trigger uses the action references whose reach was exited. Discovery reuses one detached table and shares each exit
check across attacks with the same reach. Geometry is bounded to 8192
intersections and 32 triggers.

The DM can set a combatant's **Combat faction** with
`dm_override` and `override_type: set_reaction_faction`. The command
requires `reaction_faction` as a name or explicit `null` to restore the
default. Names are up to 32 lowercase letters, digits, hyphens or underscores
and start with a letter or digit. Unassigned player combatants use `party`
and unassigned NPCs use `opposition`. Matching non-neutral factions are allies. Distinct non-neutral factions are hostile. Factions govern automatic reactions, close-range ranged threats, and NPC suggestions. Neutral combatants have no allies or enemies for these rules. Factions are stored in the encounter
snapshot and visible to DMs. The DM panel binds edits to the displayed
encounter and state version. Pending reaction windows must settle before
the DM can change a faction.

Windows resolve in route order. A controller of the reacting player character,
or a DM, may use or pass the current trigger. NPC reactions belong to DMs.
The server checks the trigger, actor, target, action, token position and deadline
before spending. A spent reaction makes later windows for that actor unavailable.
Deadlines use the session timeout clamped to 1-120 seconds. Expiry passes without
spending a reaction, then opens the next window or completes the move.

Public combat state contains only a pending movement identity and deadline;
only the mover's controllers and DMs also receive its actor identity for
cancellation. `reaction_prompts` contains the current private trigger only for
its eligible controller or DMs. It includes `trigger_id`, attacker/target IDs,
a safe target name, deadline and permitted `action_ids`. Pending commands,
requester identity, other actors' trigger IDs and private mechanics stay server-side.
Reconnect reconstructs prompts from the durable encounter snapshot.

A session-owned deadline task uses the existing mutation lock, acceptance
recovery and cancellation shielding. It expires unanswered windows without a
browser poll. Last-client disconnect and shutdown stop the task; restoring a
pending encounter resumes deadline handling. No clients need to remain connected
for durable recovery. Expired windows settle on the next restoration request.

Before completing movement, the server rechecks active membership, bans,
disabled accounts, control, turn, original position, geometry and budget. A failed
revalidation cancels the uncommitted move. Reaction effects and completion or
cancellation share one acceptance transaction. Duplicate receipts do not repeat
rolls, spending or movement. Uncertain commits retain the existing quarantine
and recovery rules. Committed and recovered positions publish canonical sprite
updates, including when the browser renderer is detached.

`cancel_pending_move` requires the mover or a DM and the matching `movement_id`.
Other combat commands wait while a window is open; DMs can end combat. The
`expire_opportunity_attacks` command requires private server context and cannot
be requested by a client. Reaction-bearing moves and resolutions are individual
atomic envelopes. Planning submits ordered chunks, pauses at windows and keeps
later edits unsent. Closing planning retains acknowledgement ownership of an
already-sent step; cancellation waits for that step to settle.

Verification: `test_combat_reactions.py`, `test_reaction_protocol.py`,
`test_combat_persistence.py`, `test_combat_lifecycle_persistence.py`, the two
CommitButton suites, ToolsPanel tests and client-protocol regressions.
