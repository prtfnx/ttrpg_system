# Characters and compendiums

Audience: contributors changing character persistence, drafts, rules, imports,
compendium data, or character-token links.

Status: usable. Character storage and authority and the bundled starter
compendium are implemented.

Last source audit: 2026-10-27

## Ownership

- `service/protocol/characters.py` owns character WebSocket commands.
- `managers/character_manager.py` owns persistence, sharing, concurrency, and
  archive behavior.
- `service/character_schema.py` owns the versioned character document.
- `service/character_rules.py` is the versioned XP and multiclass rules source.
- `service/character_protocol_persistence_service.py` owns linked-stat staging
  and token helpers. Generic updates supply the source transaction.
- `service/xp_award_service.py` owns atomic XP/version/audit/receipt acceptance.
- `managers/character_draft_manager.py` owns durable wizard drafts.
- `routers/compendium.py` exposes read-only, bounded compendium REST routes.
- `service/compendium_artifact.py` verifies production artifact manifests.
- `apps/web-ui/src/features/character/` owns editing and wizard workflows.
- `apps/web-ui/src/features/character/hooks/useCharacterUpdateCommand.ts` is
  the shared edit command for the character panel and modeless sheets.
- `apps/web-ui/src/lib/websocket/clientProtocol.ts` owns update correlation,
  reconnect replay, acknowledgement, and the bounded conflict retry.

## Persisted character flow

Characters are stored in `session_characters`. The JSON document uses schema
version 1 and is validated on create, load, list, update, and draft conversion.
Unknown feature fields survive validation so newer clients do not lose data.

One access policy covers load, list, update, roll, logs, and event delivery.
Owners and explicit editors can edit. Session DMs can inspect and administer.
Only owners and DMs can change sharing or archive a character.

Private character events require an explicit authorized recipient set. Missing
or unavailable connection metadata never falls back to session-wide delivery.
Archival captures authorized recipients before removing sharing grants, so
existing viewers receive the removal without exposing it to other members.
Role changes invalidate queued delivery and reconnect affected tabs under
current authority; see [Authentication and roles](AUTH_AND_ROLES.md).

Updates use recursive JSON Merge Patch semantics and an atomic version
compare-and-swap. A conflict returns the canonical document and current version.
Accepted HP, max-HP, and AC changes synchronize every linked token in the
session and use normal authorized sprite broadcasts.

The character and draft managers intentionally keep short-lived synchronous
SQLAlchemy transactions, but async protocol actions run those I/O-bound calls
through a worker thread. Recipient permission checks, draft operations, XP
load/update/logging, multiclass acceptance, and linked-token stat writes use
the same boundary. Each direct persistence helper creates and closes its own
worker-owned session and returns detached data. Do not pass ORM sessions or
rows across the boundary. Apply returned token updates to the in-memory table
and send WebSocket messages only after control returns to the event loop.

`character_save_request` creates a character only. It cannot overwrite an
existing id without a version. XP, level, class, class-list, pending-level, and
proficiency changes are protected from generic deltas even when the browser
sends an otherwise unchanged full nested snapshot; use the advancement commands
below.

Deletion is an idempotent archive operation. It detaches linked tokens and
removes active sharing grants while retaining character logs and an archive
event.

## Linked-stat transaction boundary

`stage_character_token_stats(db, session_id, character_id, stats)` locks linked
entity rows in stable ID order and flushes HP/max-HP/AC inside a caller-owned
transaction. It cannot change identity or permissions, and it never commits or
rolls back that transaction. Its detached token identities/layers are provisional
until the caller commits. `persist_character_token_stats` remains the standalone
session-owning wrapper. Outer commit/rollback and cross-session isolation are
covered by `tests/unit/test_character_protocol_persistence_service.py`.

Generic character updates now stage the source document, version, audit records,
and all linked HP/max-HP/AC projections in one transaction. A failed projection
write rolls back source and token changes together. Projection values are
validated independently of legacy document field placement. `data.stats` is
the structured source; a legacy delta that disagrees with it rejects with
`Conflicting character stat locations; update data.stats` before source or
projection writes. Zero is a real value and explicit null clears a field.
Removing canonical `data.stats` clears its linked HP/max-HP/AC projections.

`ActionsCore` carries the committed detached token identities/stats back to the
handler. Publication performs no second token write. The handler holds loaded
table write locks in stable order through acceptance and cache installation,
so queued background snapshots cannot overwrite the new stats with old live
values. Cancellation retains session/table ownership until this work settles.
All loaded projections install before the first transport await. One failed
notification cannot skip later tokens or reject durable success; the response
sets `resync_required=true` when publication fails. Layer filtering still uses
current live layers or the committed layer for unloaded tokens.

Regression owner: `tests/unit/test_character_stat_transaction.py` exercises the
real manager, ActionsCore, protocol dispatch, SQLite transaction, and queued
snapshot path. PostgreSQL execution and browser resync acceptance remain release
gates. The token panel now uses the same source transaction for linked stats;
active encounter writes remain separate. Durable character request identity
is implemented below; real PostgreSQL/served qualification remains open. Canonical
NPC creation and guarded repair are implemented below; conflicting or invalid
legacy sources still require an explicit decision. This is not a universal
stat-ownership or receipt guarantee.

### Reviewing combat HP

After an eligible encounter ends, the character owner can choose **Review
combat HP** in the character sheet window. The review shows the current sheet
HP and the encounter's final HP. **Save combat HP** applies the reviewed
value to `data.stats.hp` and updates the same-session linked tokens through
the existing character transaction.

The server validates ownership, the reviewed encounter, and the sheet
version again on save. Saving consumes the offer atomically with the sheet,
token updates, and original-request receipt. A newer eligible result
replaces the pending offer. The browser retains an uncertain write for
receipt recovery and requires a fresh review after a confirmed version
conflict. The feature covers current HP for eligible linked player
characters from encounters completed after migration.

Current field boundaries must remain explicit:

| State | Current owner | Remaining consistency work |
| --- | --- | --- |
| Character document, version, XP and advancement | Character manager and advancement commands | Sheet/token-panel edits and guarded stat repairs include linked projections atomically; XP has its own atomic receipt transaction; generic character protocol updates include durable actor-scoped receipts. |
| Token HP/max-HP/AC outside combat | Character projection when linked; independent token fields otherwise | Canonical NPC placement and guarded legacy/projection repair are implemented; qualify PostgreSQL, served creation and recovery. |
| Active encounter HP, resources and turn state | Combat command snapshot/journal | Sheet edits update only persistent source/projections. Encounter resources/AC remain snapshot-owned; completion performs no write-back. Qualify real PostgreSQL and served workflows. |

Ending an encounter does not currently establish a general character-sheet HP
write-back guarantee. Do not overwrite active encounter values from a delayed
sheet projection or infer that the newest row always owns a shared stat.

## Canonical stat preparation

`service/character_stat_normalization.py` builds detached canonical proposals;
it never changes storage during a read. Existing canonical HP/max-HP/AC wins,
including zero and null. Legacy candidates must agree when no canonical value
exists. Unknown or conflicting values reject, and existing current HP cannot
invent max HP. Known legacy aliases are removed from a successful proposal;
other character and monster fields survive.

The NPC builder understands bounded integer HP/AC and the bundled catalog's
average-HP/dice notation. New NPCs start at their initial HP. Monster content is
kept under `data`, including original compendium metadata, and cannot override
character identity or sharing. `test_character_stat_normalization.py` checks all
201 bundled monsters, combat content preservation, conflicts, zero/null, and
idempotent preparation. Creation and repair must explicitly adopt these proposals
inside their own acceptance transactions.

## Stat reconciliation preview adapter

`service/character_stat_reconciliation.py` inspects one active character for a
current session DM. It returns canonical values, source-change and token-mismatch
counts, up to 50 token differences, and an exact SHA-256 precondition over source
identity/version/document, linked projections, and combat activity. The public
report excludes the internal repair patch. Preview does not write or select a
winner among conflicting legacy candidates.

If a legacy source has no resolved value for a field while linked tokens hold
non-null values, preview blocks instead of interpreting that unresolved field as
a clear. Choose canonical values explicitly first. An established `data.stats`
object retains the normal missing/null projection semantics.

Any active durable combat in the session blocks repair. A scan exceeding 1000
linked tokens also blocks, and reports truncation explicitly. Apply rechecks current DM authority, the exact precondition, and all blocked
conditions under session/source/token ownership before writing.
`test_character_stat_reconciliation.py` covers scope, private-token access,
conflicts, combat, changed preconditions and bounds.

The character manager accepts an internal `stat_reconciliation_digest` alongside
its normal update entry point. Under the stable session/source locks it rechecks
current database DM authority, locks linked rows, rebuilds the proposal, and
compares the digest before any write. It uses the computed patch rather than
caller-supplied changes. Canonical source/version, all linked projections, and a
`stat_reconciliation` character log share one acceptance. Removing legacy aliases
does not reinterpret them as authoritative null stat edits. A stale plan rejects;
a fresh clean plan is a no-op with no new version or audit row. Failure rolls
back the complete repair, and commit-response uncertainty uses the existing
character verifier. Live callers must retain session/loaded-table ownership
through installation just as for ordinary character commands. No standalone
administrative write or writer-fencing bypass is introduced.

## Run a deliberate stat repair

On an authenticated session-DM connection, send `character_update` with this
data to preview one character:

```json
{"character_id":"<id>","stat_reconciliation":{"mode":"dry_run"}}
```

The correlated `character_update_response` contains `success` and a bounded
`report` with `status` (`clean`, `repairable`, or `blocked`), canonical values,
differences, and `expected_digest`. Inspect that report before sending:

```json
{"character_id":"<id>","stat_reconciliation":{"mode":"apply","expected_digest":"<digest from the preview>"}}
```

These are engineering protocol operations; there is no dedicated repair button.
Use ordinary protocol envelopes with a fresh message ID for each deliberate
request. Keep the same envelope identity/body when retrying an uncertain apply.
Neither mode accepts a user-supplied patch or source version. Ordinary character
schema, advancement and spell-slot validation still applies; repair does not
bypass those rules for malformed legacy documents. The shared schema
and direct handler validation reject mixed requests. Cached client role checks
are followed by current database DM checks in preview and guarded acceptance.

The existing serialized character command holds session and loaded-table
ownership through commit, installation and role/layer-filtered publication.
Apply rechecks the digest and combat state under SQL locks. Fresh clean apply
records its receipt without changing source version, projections or audit rows.
Stale apply rejects and requires a new preview. Unknown commit responses retain
quarantine; later recovery verifies and installs the original repair, including
its exact digest identity, before allowing work to resume. It cannot apply that
repair twice during recovery. Durable receipts preserve the original digest
across restart; a changed digest under the same identity rejects.

Legacy NPC normalization also places actions, abilities, resistances, and other
feature data on the nested path used by combat consumers, preserving current
nested values and keeping identity/sharing/advancement fields out of that copy.
Ambiguous or invalid sources require an explicit canonical decision; preview
does not select a value or repair an active encounter. Regression owner:
`test_character_stat_transaction.py`, including loaded/unloaded/private tokens,
clean no-op, stale plans, DM gating, snapshot fencing and commit-response loss.

## Compendium NPC acceptance

Compendium add/update/remove now use the existing sprite command scope and
durable journal. For a new monster, add prepares a canonical document under a
deterministic character ID derived from that request's operation identity.
`stage_compendium_npc` inserts the source in the same worker-owned transaction
as token binding, token persistence, and the sprite receipt. No separate source
save is issued. Invalid monster stats reject instead of falling back to an
unlinked token. Existing character links still require source edit authority.

Source, token, and receipt roll back together; a replay reads the durable sprite
receipt without creating another NPC or publishing stale token data. Session
ownership survives cancellation until installation/publication settles. Undoing
the editor token creation keeps the character source available in the character
list; it is not character archival. `test_compendium_npc_transaction.py` covers
acceptance, rollback after flush, protocol reconstruction/replay, invalid input,
and repeated cancellation. Generic sprite commit-response uncertainty and its
full release qualification remain part of the broader operation-outcome work.

## Character binding adapter

`service/character_token_binding.py` prepares newly attached token projections
inside a caller-owned sprite transaction. It checks the active source in the
numeric session, requires source edit permission (or session DM authority), and
copies canonical `data.stats` HP/max-HP/AC, including zero and null. It does not
commit, change the character version, or write to another token. Detaching keeps
independent values; changing stats on an existing link is rejected so callers
use the character command. Moving an existing linked token does not require
new character edit permission. `test_character_token_binding.py` covers these
adapter rules. Sprite editor acceptance and canvas paste/history restoration
invoke the adapter before their token/journal commit. New links and linked
creation publish the committed canonical values, with linked creations excluded
from early transport-batch publication. Binding is not a character edit and does
not increment its source version or logs.

The normal sprite update path no longer performs a second reverse source write.
A changed stat on an existing link rejects the entire sprite command, including
other fields; callers use `character_update`. A new binding treats supplied stat
values as hints and copies current source values. Explicit `character_id: null`
detaches without looking up or changing the previous source, even when the same
command sets independent stats. Normal role/layer and sprite-control checks
still apply. Real protocol/SQLite regressions in
`test_sprite_editor_protocol.py` cover binding, canonical publications, failed
flush rollback, durable duplicate replay, batching, and detach.

A source with legacy HP/max-HP/AC outside `data.stats` and no canonical value
for that field rejects binding with a migration conflict. It must not silently
clear the token or guess which legacy value is authoritative. Explicit canonical
zero/null remains valid. The adapter regression covers both root and nested
legacy fields.

Canonical NPC placement and deliberate DM repair of unambiguous legacy or
divergent projections are implemented above. Conflicting/invalid sources require
an explicit canonical decision, and real PostgreSQL/served qualification remains
open. Encounter completion still does not write HP back to the character.

## Character commit verification adapter

Protocol character updates use `character_update` receipts in the same transaction
as the source, version, sharing policy, audit and linked-token projections.
Identity includes authenticated actor, numeric session, original message ID,
character, complete patch, expected version and optional reconciliation digest.
Current database membership/edit authority precedes both acceptance and replay;
cached DM roles cannot grant access to a retained private outcome. Reusing an ID
with changed input rejects. A duplicate after process restart returns the accepted
version plus current source version and requests resync, without reapplying an
old patch or incrementing the version again. Replies omit private source copies.

Replay reads each current persisted linked-token projection. It installs those
values without rewriting SQL or replacing a later mismatch with obsolete source
stats. Archived characters retain receipts and return `character_archived=true`.
Missing sources/history or unavailable lookups remain unknown when a current
cache cannot be reconstructed. This path does not repair unrelated divergence.

Failed commit responses close the original transaction and resolve against a
fresh READ COMMITTED receipt lookup under the stable session-row lock (five-second
lock timeout). Until verified current projections are installed, session work,
snapshots and empty-session cleanup remain quarantined; heartbeats stay available.
Proven rollback returns failure, retained acceptance returns success. A later
serialized request can complete repair. Recovery cancellation retains ownership.
If the original actor loses edit authority, internal cache repair still completes
but that actor receives only a forbidden response, without receipt/version details.

Unavailable outcomes return `ERROR` with `code=character_outcome_unknown`,
`outcome=unknown`, and `resync_required=true`. The original identity crosses the
worker in a scoped ContextVar reset after dispatch. Post-commit cache installation
failure also retains quarantine. Recovery notifications ask viewers to reload
current state rather than broadcasting the original old patch. Ordinary peer
role/layer producer qualification remains an R5 release gate.

Standalone manager calls without a protocol identity retain the existing exact
before/after CAS verifier; they do not gain durable request ownership.
Multiclass now shares the durable character transaction/recovery owner;
choice transitions retain their separate receipt domain. Regression owners:
`test_character_update_receipts.py`, `test_character_update_recovery.py` and
`test_character_stat_transaction.py` cover restart, later edits, revoked authority,
atomic rollback, commit-response loss, cache failure, fencing and cancellation.

The mandatory `tests/integration/test_postgresql_contract.py` suite includes
source/version/log/token atomic commit and rollback, recovery waiting on the
original session-row lock through commit or rollback, and repeatable-read
rejection. `test_character_stat_transaction.py` also decodes actual outgoing
responses with the shared schema, so serializable but schema-invalid outcomes
fail the regression. Local skipped PostgreSQL cases do not qualify these
database contracts; CI must execute them against its disposable service.

## Browser edits and reconnects

The character panel and modeless character sheets submit edits through
`useCharacterUpdateCommand`. The browser applies the edit optimistically and
marks the character `syncing`; the protocol records the generated message ID
before attempting transport. Responses use `causation_id` before trace
`correlation_id` to settle exactly the originating pending entry. An uncorrelated
legacy response is matched only when exactly one edit to that character is
pending. Duplicate, stale, mismatched, and ambiguous receipts cannot settle a
newer edit. Success advances the version without regressing a newer known
version; the character stays `syncing` while another edit remains pending.

If the socket disconnects, unsent updates stay in the protocol message queue
and sent-but-unacknowledged updates stay in the pending map, marked uncertain.
Reconnecting the same protocol instance replays both categories with their
original identities. A definite version conflict retries the same delta once.
An uncertain edit is never converted into a new mutation on conflict, since the
original may have committed before the connection or server was lost.

`character_outcome_unknown` retains the original intent and sends one serialized
active-table read to trigger server recovery. Repeated unknown responses do not
create a read loop. A recovered receipt, publication-resync requirement, or
uncertain conflict schedules canonical character and active-table reads after
all pending edits to that character settle. This avoids an early recovery read
overwriting a later optimistic edit. If the server cannot confirm the edit, the
browser asks the user to review saved state before retrying. These paths have
protocol-unit coverage in `clientProtocol.test.ts`; a complete served-browser
and PostgreSQL recovery playthrough remains a release gate.

Incoming character data deltas use the same JSON Merge Patch semantics as the
server and optimistic command: nested siblings survive, null members are removed,
and arrays replace. A single HP update cannot discard another client's AC,
inventory, or spell slots. `clientProtocol.test.ts` covers this receiving boundary.

Double-clicking a token opens its configuration only when the rendered table
matches the active table and the token still belongs to it. The editor closes
if the token disappears or the active table changes, even when the next table
contains a token with the same ID.

The token configuration panel uses the same versioned character command for
linked HP, max HP, and AC. It sends only the edited nested stat, preserves other
optimistic sheet fields using JSON Merge Patch, and displays pending/error/local
save status. Unlinked tokens retain independent sprite commands. A missing
linked source is loaded before stat editing is enabled. Token projections change
through server acceptance rather than an independent optimistic token save.
`TokenConfigModal.test.tsx` and the shared command-hook tests cover this route.
The panel edits persistent character stats; encounter HP remains under combat
commands and is not automatically written back on encounter completion.

This queue is deliberately page-memory durability, not offline persistence. It
survives a transport reconnect while the current page and protocol instance
remain alive, but not navigation, reload, tab closure, or browser failure. UI
copy must not claim that disconnected edits are durably saved. Wait for the
`synced` state before leaving the page, or export the current character before
an unavoidable reload.

## Draft flow

Wizard drafts are durable and session-scoped. An owner can create, list, load,
autosave, resume, finalize, or abandon a draft across clients. A DM can inspect
but cannot modify or finalize another user's draft. Version compare-and-swap
rejects stale saves. Finalization creates the playable character and marks the
draft converted in one transaction.

## Rolls and advancement

A roll request names intent only. The server verifies character access and
derives the modifier and roll mode from the canonical sheet. A successful roll
atomically persists character activity and a typed public system-chat record.

XP awards are DM-only. `xp_award` resolves the pinned `dnd5e-2014-v1`
table under a stable session/source row lock. It commits the source XP/version,
XP audit and durable operation result together, using the original envelope
`message_id` scoped to the authenticated numeric session, actor and `xp_award`
domain. Current database owner/DM/co-DM authority is checked before both new
acceptance and receipt replay. An identity reused with different normalized
input conflicts. Different deliberate identities award separately.

Amounts are integers from 1 to 1,000,000; source is text up to 50 characters,
description up to 300, and character identity up to 64. Stored conflicting or
malformed XP fields reject before mutation. Equal legacy aliases normalize to
`data.experience`. Existing sheet fields and token stats survive; crossing the
XP threshold sets the pending-level flag, without lowering an existing level.

First acceptance returns the canonical document and version. Duplicate/recovered
receipts return the original small outcome with `replayed` and `resync_required`,
without an old document or another broadcast. Reload current character state;
never install the receipt version over a later known version. Receipts persist
for the retained session lifetime, including target archival. There is no
age-based pruning; deleting the session/actor removes its retry history.

Commit-response errors look up the receipt on a fresh READ COMMITTED connection
behind the same session-row barrier. An unavailable lookup remains explicitly
`outcome_unknown`, not a proven rollback. Retry only the original identity and
input; a new identity denotes another award. Admitted production dispatch keeps
session ownership through SQL settlement and role-filtered publication despite
repeated cancellation. Publication failure reports accepted state requiring
resync. Players see XP as read-only state. Generic character and selected table
commands have their own receipt boundaries, as do choice transitions. Multiclass
now has its own receipt domain too. Negotiated v2 persists character, choice and
multiclass original requests across same-tab reloads. PostgreSQL/served qualification remains an open release gate.

Multiclass changes use `multiclass_request`. The server validates the pinned
prerequisites, preserves a legacy primary class when normalizing the class
array, enforces the total-level cap, and returns a durable small receipt.
The browser then reads current canonical state; it does not carry fallback
prerequisite tables.

## Import and export

Browser exports use format `1.0`. Import accepts exactly that version,
regenerates identity and session fields, and then saves through normal server
validation. Missing and unknown format versions fail closed. The server
character document separately accepts legacy unversioned documents through its
deterministic schema-version migration.

## Compendium artifact

The default artifact is the generated SRD 5.1 starter in
`packages/core-table/core_table/compendiums/bundled_srd51/`. It matches the
pinned `dnd5e-2014-v1` ruleset and contains:

- 9 race options and all 12 SRD classes;
- the Acolyte background and Grappler feat;
- 56 level-zero and level-one starter spells;
- 149 armor, weapon, and adventuring-gear entries;
- 201 monsters.

This is a starter catalog, not every SRD rule or every published fifth-edition
option. The manifest reports `scope: starter`. The source conversion commit and
input hashes are pinned by `scripts/compendium/build_srd51_starter.py`.

The loader activates all five data files atomically. Every production artifact
requires a manifest containing the artifact/schema version, exact file list,
byte counts, SHA-256 digests, source, source version, license, and attribution.
Readiness fails when the artifact is absent, corrupt, incomplete, or
unattributed. `/api/compendium/status` exposes the active scope, ruleset,
sources, and licenses.

Collection routes are bounded and paginated where appropriate. Verified
generations use ETags and shared cache headers. Runtime reload is not public.

The bundled content uses SRD 5.1 under CC BY 4.0. Required attribution is in
`THIRD_PARTY_NOTICES.md` and in the artifact manifest. The mixed local exports
under the ignored `compendiums/exports/` path are not the bundled source and
must not be redistributed.

## Replace the starter with a complete artifact

Set `COMPENDIUM_DIR` to an absolute directory containing these exact files:

- `character_data.json`;
- `spellbook_optimized.json`;
- `equipment_data.json`;
- `bestiary_optimized.json`;
- `feats_data.json`;
- `manifest.json`.

Create the manifest after assembling data you are authorized to distribute:

```powershell
python scripts/compendium/create_manifest.py C:\compendiums\licensed-full `
  --artifact-version licensed-full-v1 `
  --source-name "Licensed source" `
  --source-url "https://example.com/source" `
  --source-version "1" `
  --license-id "CC-BY-4.0" `
  --license-url "https://creativecommons.org/licenses/by/4.0/legalcode" `
  --attribution-file C:\compendiums\licensed-full\ATTRIBUTION.txt
```

The tool validates the required top-level JSON keys, hashes the generation,
and refuses to overwrite a manifest unless `--replace` is explicit. A manifest
records integrity and provenance; it does not grant rights to unlicensed data.
Restart the server after changing `COMPENDIUM_DIR`; runtime reload is not
public.

## Verification

Run:

- `tests/unit/test_character_protocol.py`;
- `tests/unit/test_character_protocol_persistence_service.py`;
- `tests/unit/test_character_overhaul.py`;
- `tests/unit/test_character_drafts.py`;
- `tests/integration/test_compendium_routes.py`;
- `tests/unit/test_compendium_manifest_tool.py`;
- character and compendium Vitest suites;
- `src/lib/websocket/__tests__/clientProtocol.test.ts`.

## XP request ownership across reloads

The generic character-edit queue described above remains page-memory state.
XP is separately supported by the negotiated tab-scoped operation journal:
the original award envelope is saved before transmission and restored only for
the same authenticated actor, session code and retained database instance.
Automatic probes keep the original message identity/body; a new deliberate award
still uses a new identity. Only correlated XP receipt acceptance clears that
record. A current character read cannot prove one award's outcome, and old award
responses cannot lower a newer known character version.

Revoked or rejected lookups remain visible for review; they do not silently erase
an uncertain earlier award. The saved-change notice can retry the original or
explicitly forget its recovery record without cancelling/undoing an award.
Closing the tab or clearing storage can remove local evidence. Multiclass and
generic character-edit commands are not automatically replayed by this journal.


## Character recovery hydration

The browser treats `resync_required` character notifications as a request for a
canonical source/table read, without applying an empty recovered patch or its old
version. Hydration waits until all local edits for that character settle. Retained
acceptance cannot lower a newer known version; older peer deltas are ignored.
An archived-source acceptance removes the character without loading obsolete
source data. Exact request correlation still owns settlement, so an old receipt
cannot clear a later edit. `clientProtocol.test.ts` covers these boundaries.

Negotiated v2 saves generic character originals before transmission and restores
their pending owners after a matching authenticated welcome. Reloading the same
tab retains exact identities, patches, reconciliation options and expected
versions. A restored conflict cannot create a rebased replacement mutation.
Unsupported v2 records remain dormant under v1 fallback. The four-domain v1
contract stays unchanged. Tab closure/storage clearing can lose browser evidence;
canonical reads never prove that a particular original request was accepted.

Denied lookups do not prove rollback. A correlated forbidden/conflicting lookup,
or another failure for an already uncertain original, retains that original in
the scoped v2 journal unless the server explicitly proves `not_accepted` with
the original operation identity. Later correlated acceptance can settle it.
Reconnect/reload keeps its exact envelope under matching v2 scope. Proven rollback
permits canonical hydration and review. Explicit forgetting also releases local
ownership and requests current state without canceling an earlier effect.


## Durable multiclass advancement

`multiclass_request` now binds the original actor/session/message identity to
character, normalized target class and optional expected version. Validation reads
the locked source in the same acceptance transaction; the handler no longer loads
and validates in one transaction before updating in another. Current database
membership and source edit authority (owner, edit grant or session DM) precede both
acceptance and public replay. Client class lists, totals and authority fields reject.

The `character_multiclass` receipt commits with source/version, ordinary change
logs, an explicit multiclass audit row and any staged projections. Legacy primary
levels are retained, flat advancement fields migrate into canonical `data`, and
ambiguous splits, duplicate classes or disagreeing declared totals reject without
partial writes. Existing pinned target prerequisites, fighter OR rule and level
cap remain. This command does not finish pending XP advancement or introduce new
automatic class-feature/HP/resource effects.

Replays are looked up before class/version/prerequisite revalidation and do not
add another level or install historical source/token state. The correlated
`multiclass_response` reports original `new_class`, `accepted_level` and
`accepted_version`, current `version`, and `resync_required`; it omits full source
copies/classes so the browser reads current canonical state. Missing/archived
source rules and current per-token recovery follow the general character contract;
archived receipts remain explicit and cannot recreate a character.

Lost commit responses and cache failures retain shared character/session/snapshot
quarantine until fresh receipt lookup and current installation. Cancellation keeps
admitted ownership through publication. Internal recovery can finish after socket
removal or authority revocation without exposing private receipt details. An
unavailable initial response uses `multiclass_response` with `success: false`,
`outcome: unknown` and the original operation identity; it is not proof of rollback.
Proven rollback carries `not_accepted: true`. Peer recovery asks for current source
state instead of broadcasting a historical class patch.

Regression owners: `test_multiclass_service.py` and the real protocol/SQLite
multiclass cases in `test_character_stat_transaction.py`; obsolete mocked load/save
multiclass expectations were replaced by these acceptance-boundary cases. Full
PostgreSQL/served qualification remains open. Negotiated v2 cross-page originals
are implemented for same-tab reloads.


## Multiclass browser reconciliation

Unknown multiclass responses retain diagnostic command tracking and schedule one
bounded serialized read probe per original identity per connection (up to 64).
They do not declare rejection or invent a replacement mutation. A denied lookup
cannot prove an uncertain original failed. Small accepted/recovered receipts
schedule canonical source/table hydration after all local edits to that character
settle, so neither a historical class list nor an advancement response can erase
newer optimistic edits. Archived-source receipts remove the character without
loading obsolete source data. Source and accepted receipt versions stay distinct.

The request API returns the operation identity and supports a deliberate same-ID
retry with the same class/optional version. Negotiated v2 persists this complete
original before send and retries it at most once per authenticated welcome.
Command-tracker timers remain bounded diagnostics. Persisted v1 domains are
unchanged. Browser protocol tests cover scope replacement, native tab storage,
tracked uncertainty, denied lookup, later receipts, pending-edit hydration,
initially unloaded characters and archival.

## Combat entry and sheet edits during an encounter

Database-backed combat start/add reads the linked character's canonical data.stats
HP, maxHp and AC ahead of stale token projections or flat client hints. Zero and
explicit null are authoritative; unset values use combat defaults (0/0/10),
rather than restoring old token values. Unlinked tokens use their saved stats and
cannot borrow a client-proposed character. Missing/archived/invalid sources,
unresolved legacy aliases and lookup outages reject setup before acceptance.
Explicit permitted DM entry overrides remain encounter-only.

Sheet edits, including uncertain-save recovery, continue to commit the persistent
source and linked projections together. They do not alter an already-active
encounter's HP, AC or resources. The encounter snapshot remains stable through
reconnect/reconstruction; the next encounter reads the updated persistent source.
Completion does not write encounter damage/resources back to the sheet or token.
Use the existing guarded repair workflow for legacy projections outside combat.
