import { useGameStore } from '@/store';
import type { Character, Sprite } from '@/types';
import { isDM } from '@features/session/types/roles';
import { isValidUUID } from '@lib/websocket';
import { Fragment, useId, useMemo, useState } from 'react';
import { useCombatCommands, type CombatantReferenceInput, type DMOverrideInput } from '../hooks/useCombatCommands';
import { useCombatStore, type Combatant } from '../stores/combatStore';
import styles from './DMCombatPanel.module.css';
import { AIControlPanel } from './AIControlPanel';
import { DMEnvironmentPanel } from './DMEnvironmentPanel';
import { DMResourcePanel } from './DMResourcePanel';

type SpriteWithServerFields = Sprite & {
  table_id?: string;
  character_id?: string;
  sprite_id?: string;
  entity_id?: string;
};

interface LinkedTokenOption {
  spriteId: string;
  characterId: string;
  characterName: string;
}

function stringId(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function buildLinkedTokenOptions(
  sprites: Sprite[],
  characters: Character[],
  activeTableId: string | null,
): LinkedTokenOption[] {
  if (!activeTableId) return [];

  const charactersById = new Map(characters.map((character) => [character.id, character]));
  const seenSpriteIds = new Set<string>();
  const options: LinkedTokenOption[] = [];

  for (const sprite of sprites as SpriteWithServerFields[]) {
    const tableId = stringId(sprite.tableId) || stringId(sprite.table_id);
    if (tableId !== activeTableId) continue;
    if (sprite.layer !== 'tokens') continue;

    const characterId = stringId(sprite.characterId) || stringId(sprite.character_id);
    const character = charactersById.get(characterId);
    if (!character) continue;

    const spriteId = stringId(sprite.id) || stringId(sprite.sprite_id) || stringId(sprite.entity_id);
    if (!spriteId || seenSpriteIds.has(spriteId)) continue;

    seenSpriteIds.add(spriteId);
    options.push({
      spriteId,
      characterId,
      characterName: character.name,
    });
  }

  return options;
}

function useLinkedTokenOptions(): LinkedTokenOption[] {
  const activeTableId = useGameStore((s) => s.activeTableId);
  const sprites = useGameStore((s) => s.sprites);
  const characters = useGameStore((s) => s.characters);

  return useMemo(
    () => buildLinkedTokenOptions(sprites, characters, activeTableId),
    [activeTableId, characters, sprites],
  );
}

function buildCombatantPayload(option: LinkedTokenOption): CombatantReferenceInput {
  return {
    entity_id: option.spriteId,
    character_id: option.characterId,
    name: option.characterName,
  };
}

function buildCombatStartData(activeTableId: string, options: LinkedTokenOption[]) {
  return {
    table_id: activeTableId,
    entity_ids: options.map((option) => option.spriteId),
    names: Object.fromEntries(options.map((option) => [option.spriteId, option.characterName])),
    combatants: options.map(buildCombatantPayload),
  };
}

function PreCombatSetup({ onCancel }: { onCancel?: () => void }) {
  const { startCombat } = useCombatCommands();
  const activeTableId = useGameStore((s) => s.activeTableId);
  const tables = useGameStore((s) => s.tables);
  const linkedTokenOptions = useLinkedTokenOptions();
  const activeTable = tables.find(table => table.table_id === activeTableId);
  const authoritativeTableId = activeTable
    && activeTable.syncStatus !== 'local'
    && activeTable.syncStatus !== 'syncing'
    && activeTable.syncStatus !== 'error'
    && isValidUUID(activeTable.table_id)
    ? activeTable.table_id
    : null;

  const startWithTableTokens = () => {
    if (!authoritativeTableId) return;
    const data = buildCombatStartData(authoritativeTableId, linkedTokenOptions);
    startCombat({
      tableId: data.table_id,
      entityIds: data.entity_ids,
      names: data.names,
      combatants: data.combatants,
    });
  };
  const startEmptyCombat = () => {
    if (authoritativeTableId) startCombat({ tableId: authoritativeTableId });
  };

  return (
    <div className={styles.panel}>
      <p className={styles.noCombaText}>No active combat.</p>
      {!authoritativeTableId && (
        <p className={styles.hint} role="status">Open a fully loaded table before starting combat.</p>
      )}
      <div className={styles.rosterSummary}>
        <span>Current table linked tokens</span>
        <strong>{linkedTokenOptions.length}</strong>
      </div>
      {linkedTokenOptions.length > 0 && (
        <div className={styles.eligibleList}>
          {linkedTokenOptions.map((option) => (
            <span key={option.spriteId}>{option.characterName}</span>
          ))}
        </div>
      )}
      <div className={styles.setupActions}>
        <button
          className={styles.startBtn}
          onClick={startWithTableTokens}
          disabled={!authoritativeTableId || linkedTokenOptions.length === 0}
          title="Start combat and add linked token characters from the current table"
        >
          Start with Table Tokens ({linkedTokenOptions.length})
        </button>
        <button className={styles.secondaryBtn} onClick={startEmptyCombat} disabled={!authoritativeTableId}>
          Start Empty
        </button>
        {onCancel && <button className={styles.secondaryBtn} onClick={onCancel}>Cancel</button>}
      </div>
    </div>
  );
}

function ReactionFactionEditor({ current, defaultFaction, disabled, onSave }: {
  current?: string;
  defaultFaction: string;
  disabled: boolean;
  onSave: (faction: string | null) => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState(current ?? '');
  const faction = draft.trim().toLowerCase();
  const valid = faction === '' || /^[a-z0-9][a-z0-9_-]{0,31}$/.test(faction);
  const canSave = !disabled && valid && faction !== (current ?? '');

  return (
    <form className={styles.section} onSubmit={event => {
      event.preventDefault();
      if (canSave) onSave(faction || null);
    }}>
      <label className={styles.label} htmlFor={id}>Combat faction</label>
      <div className={styles.row}>
        <input
          id={id}
          className={styles.input}
          placeholder={`Default (${defaultFaction})`}
          maxLength={32}
          value={draft}
          onChange={event => setDraft(event.target.value)}
          disabled={disabled}
          aria-invalid={!valid}
          aria-describedby={`${id}-hint`}
        />
        <button className={styles.btn} type="submit" disabled={!canSave}>Save faction</button>
      </div>
      <p className={styles.hint} id={`${id}-hint`}>
        {valid
          ? 'Factions guide NPC suggestions, ranged threats, and opportunity attacks. Neutral has no allies or enemies for these rules.'
          : 'Use letters, numbers, hyphens, or underscores. Start with a letter or number.'}
      </p>
    </form>
  );
}

type DamageTraitUpdates = Pick<DMOverrideInput, 'resistances' | 'vulnerabilities' | 'immunities'>;

function DamageTraitsEditor({ combatant, disabled, onSave }: {
  combatant: Combatant;
  disabled: boolean;
  onSave: (changes: DamageTraitUpdates) => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState<Partial<Record<keyof DamageTraitUpdates, string>>>({});
  const fields = [
    { key: 'resistances', label: 'Resistances (comma-separated damage types)', saved: combatant.damage_resistances },
    { key: 'vulnerabilities', label: 'Vulnerabilities', saved: combatant.damage_vulnerabilities },
    { key: 'immunities', label: 'Immunities', saved: combatant.damage_immunities },
  ] as const;
  const changes: DamageTraitUpdates = {};
  for (const { key, saved } of fields) {
    if (draft[key] === undefined) continue;
    const parsed = draft[key].split(',').map(type => type.trim().toLowerCase()).filter(Boolean);
    if (JSON.stringify(parsed) !== JSON.stringify(saved ?? [])) changes[key] = parsed;
  }
  const canSave = !disabled && Object.keys(changes).length > 0;

  return (
    <form className={styles.section} onSubmit={event => {
      event.preventDefault();
      if (canSave) onSave(changes);
    }}>
      {fields.map(({ key, label, saved }) => (
        <Fragment key={key}>
          <label className={styles.label} htmlFor={`${id}-${key}`}>{label}</label>
          <input
            id={`${id}-${key}`}
            className={styles.input}
            value={draft[key] ?? saved?.join(', ') ?? ''}
            onChange={event => setDraft({ ...draft, [key]: event.target.value })}
            disabled={disabled}
          />
        </Fragment>
      ))}
      <button className={styles.btn} type="submit" disabled={!canSave}>Save damage traits</button>
    </form>
  );
}

export function DMCombatPanel({ onCancelSetup }: { onCancelSetup?: () => void } = {}) {
  const combat = useCombatStore((s) => s.combat);
  const role = useGameStore((s) => s.sessionRole);
  const {
    revertLastAction,
    sendDMOverride,
    sendDMOverrides,
    addCombatant,
    endCombat: sendEndCombat,
  } = useCombatCommands();
  const linkedTokenOptions = useLinkedTokenOptions();
  const [selectedId, setSelectedId] = useState('');
  const [hpValue, setHpValue] = useState('');
  const [tempHpValue, setTempHpValue] = useState('');
  const [damageValue, setDamageValue] = useState('');
  const [conditionType, setConditionType] = useState('poisoned');
  const [conditionDuration, setConditionDuration] = useState('1');
  const [surprisedIds, setSurprisedIds] = useState<string[]>([]);
  const [combatantAddStatus, setCombatantAddStatus] = useState('');

  const combatantEntityIds = useMemo(
    () => new Set((combat?.combatants ?? []).map((combatant) => combatant.entity_id)),
    [combat?.combatants],
  );
  const missingLinkedTokenOptions = useMemo(
    () => linkedTokenOptions.filter((option) => !combatantEntityIds.has(option.spriteId)),
    [combatantEntityIds, linkedTokenOptions],
  );
  const linkedTokenBySpriteId = useMemo(
    () => new Map(linkedTokenOptions.map((option) => [option.spriteId, option])),
    [linkedTokenOptions],
  );
  const tableCombatantsAlreadyAdded = linkedTokenOptions.length - missingLinkedTokenOptions.length;

  if (!isDM(role)) return null;
  if (!combat) return <PreCombatSetup onCancel={onCancelSetup} />;

  const selectedCombatant = combat.combatants.find(
    (combatant) => combatant.combatant_id === selectedId,
  );

  const endCombat = () => {
    if (!confirm('End combat? This cannot be undone.')) return;
    sendEndCombat();
  };

  const setHp = () => {
    if (!selectedId || !hpValue) return;
    sendDMOverride({
      actorId: selectedId,
      overrideType: 'set_hp',
      value: Number(hpValue),
    });
    setHpValue('');
  };

  const setTempHp = () => {
    if (!selectedId || !tempHpValue) return;
    sendDMOverride({
      actorId: selectedId,
      overrideType: 'set_temp_hp',
      value: Number(tempHpValue),
    });
    setTempHpValue('');
  };

  const applyDamage = () => {
    if (!selectedId || !damageValue) return;
    sendDMOverride({
      actorId: selectedId,
      overrideType: 'apply_damage',
      value: Number(damageValue),
    });
    setDamageValue('');
  };

  const addCondition = () => {
    if (!selectedId) return;
    const duration = Number(conditionDuration);
    if (!Number.isFinite(duration) || duration <= 0) return;
    sendDMOverride({
      actorId: selectedId,
      overrideType: 'add_condition',
      conditionType,
      duration,
      source: 'dm',
    });
  };

  const removeCondition = (conditionTypeToRemove: string) => {
    if (!selectedId) return;
    sendDMOverride({
      actorId: selectedId,
      overrideType: 'remove_condition',
      conditionType: conditionTypeToRemove,
    });
  };

  const setSurprised = (surprised: boolean) => {
    if (!surprisedIds.length) return;
    sendDMOverrides(surprisedIds.map((actorId) => ({
      actorId,
      overrideType: 'set_surprised',
      surprised,
    })));
    setSurprisedIds([]);
  };

  const toggleSurprisedId = (id: string) =>
    setSurprisedIds((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]);

  const addTableCombatants = () => {
    if (missingLinkedTokenOptions.length === 0) {
      setCombatantAddStatus('All current table linked tokens are already in combat.');
      return;
    }

    for (const option of missingLinkedTokenOptions) {
      addCombatant(buildCombatantPayload(option));
    }
    setCombatantAddStatus(`Queued ${missingLinkedTokenOptions.length} table combatant${missingLinkedTokenOptions.length === 1 ? '' : 's'}.`);
  };

  const stateVersion = combat.state_version;
  const revertLast = () => {
    if (stateVersion !== undefined && !combat.pending_movement) {
      revertLastAction(combat.combat_id, stateVersion);
    }
  };

  return (
    <div className={styles.panel}>
      <div className={styles.combatControls}>
        <button
          className={styles.startBtn}
          onClick={addTableCombatants}
          disabled={missingLinkedTokenOptions.length === 0}
          title="Add linked token characters from the current table"
        >
          Add Missing ({missingLinkedTokenOptions.length})
        </button>
        <button className={styles.endBtn} onClick={endCombat}>End Combat</button>
        <button
          className={styles.revertBtn}
          onClick={revertLast}
          disabled={stateVersion === undefined || Boolean(combat.pending_movement)}
          title="Revert last action"
        >
          Revert
        </button>
      </div>

      <div className={styles.section}>
        <div className={styles.rosterSummary}>
          <span>Current table linked tokens</span>
          <strong>{linkedTokenOptions.length}</strong>
          <span>Already in combat</span>
          <strong>{tableCombatantsAlreadyAdded}</strong>
        </div>
        {missingLinkedTokenOptions.length > 0 ? (
          <div className={styles.eligibleList}>
            {missingLinkedTokenOptions.map((option) => (
              <span key={option.spriteId}>{option.characterName}</span>
            ))}
          </div>
        ) : (
          <p className={styles.hint}>No missing linked token characters on the current table.</p>
        )}
        {combatantAddStatus && <p className={styles.hint}>{combatantAddStatus}</p>}
      </div>

      <div className={styles.section}>
        <select
          className={styles.select}
          value={selectedId}
          onChange={(e) => setSelectedId(e.target.value)}
        >
          <option value="">Select combatant</option>
          {combat.combatants.map((c) => (
            <option key={c.combatant_id} value={c.combatant_id}>
              {linkedTokenBySpriteId.get(c.entity_id)?.characterName ?? c.name}
            </option>
          ))}
        </select>
      </div>

      {selectedCombatant && (
        <ReactionFactionEditor
          key={JSON.stringify([combat.combat_id, selectedId, selectedCombatant.reaction_faction])}
          current={selectedCombatant.reaction_faction}
          defaultFaction={selectedCombatant.is_npc ? 'opposition' : 'party'}
          disabled={stateVersion === undefined || Boolean(combat.pending_movement)}
          onSave={reactionFaction => sendDMOverride({
            actorId: selectedCombatant.combatant_id, overrideType: 'set_reaction_faction', reactionFaction,
          }, { combat_id: combat.combat_id, expected_state_version: stateVersion })}
        />
      )}

      <div className={styles.section}>
        <label className={styles.label} htmlFor="combat-set-hp">Set HP</label>
        <div className={styles.row}>
          <input
            id="combat-set-hp"
            className={styles.input}
            type="number"
            placeholder="HP"
            value={hpValue}
            onChange={(e) => setHpValue(e.target.value)}
          />
          <button className={styles.btn} onClick={setHp}>Set</button>
        </div>
      </div>

      <div className={styles.section}>
        <label className={styles.label} htmlFor="combat-temp-hp">Temp HP</label>
        <div className={styles.row}>
          <input
            id="combat-temp-hp"
            className={styles.input}
            type="number"
            min="0"
            placeholder="Temp HP"
            value={tempHpValue}
            onChange={(e) => setTempHpValue(e.target.value)}
          />
          <button className={styles.btn} onClick={setTempHp}>Set</button>
        </div>
      </div>

      <div className={styles.section}>
        <label className={styles.label} htmlFor="combat-damage">Apply Damage</label>
        <div className={styles.row}>
          <input
            id="combat-damage"
            className={styles.input}
            type="number"
            placeholder="Amount"
            value={damageValue}
            onChange={(e) => setDamageValue(e.target.value)}
          />
          <button className={styles.btn} onClick={applyDamage}>Apply</button>
        </div>
      </div>

      <DMResourcePanel
        combatantId={selectedId}
        spellSlotLevels={Object.keys(selectedCombatant?.spell_slots_max ?? {}).map(Number)}
      />
      <AIControlPanel key={combat.combat_id} />

      <div className={styles.section}>
        <label className={styles.label} htmlFor="combat-condition">Add Condition</label>
        <div className={styles.row}>
          <select
            id="combat-condition"
            className={styles.select}
            value={conditionType}
            onChange={(e) => setConditionType(e.target.value)}
          >
            {['poisoned','blinded','stunned','paralyzed','charmed','frightened','grappled','prone','restrained','exhaustion','incapacitated','unconscious','concentration'].map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
          <input
            aria-label="Condition duration in rounds"
            className={styles.input}
            type="number"
            min="1"
            placeholder="Rounds"
            value={conditionDuration}
            onChange={(e) => setConditionDuration(e.target.value)}
          />
          <button className={styles.btn} onClick={addCondition}>Add</button>
        </div>
        {selectedCombatant?.conditions.map((condition) => (
          <button
            key={condition.condition_id}
            className={styles.btn}
            onClick={() => removeCondition(condition.condition_type)}
          >
            Remove {condition.condition_type}
          </button>
        ))}
      </div>

      {selectedCombatant && (
        <DamageTraitsEditor
          key={JSON.stringify([
            combat.combat_id, selectedId, selectedCombatant.damage_resistances,
            selectedCombatant.damage_vulnerabilities, selectedCombatant.damage_immunities,
          ])}
          combatant={selectedCombatant}
          disabled={stateVersion === undefined}
          onSave={changes => sendDMOverride({
            actorId: selectedCombatant.combatant_id, overrideType: 'set_damage_traits', ...changes,
          }, { combat_id: combat.combat_id, expected_state_version: stateVersion })}
        />
      )}

      <div className={styles.section}>
        <h4 className={styles.label}>Surprise Round - mark surprised</h4>
        <div className={styles.checkList}>
          {combat.combatants.map((c) => (
            <label key={c.combatant_id} className={styles.checkItem}>
              <input
                type="checkbox"
                checked={surprisedIds.includes(c.combatant_id)}
                onChange={() => toggleSurprisedId(c.combatant_id)}
              />
              {linkedTokenBySpriteId.get(c.entity_id)?.characterName ?? c.name}
            </label>
          ))}
        </div>
        <div className={styles.row}>
          <button className={styles.btn} onClick={() => setSurprised(true)}>Set Surprised</button>
          <button className={styles.btn} onClick={() => setSurprised(false)}>Clear</button>
        </div>
      </div>

      <DMEnvironmentPanel key={combat.combat_id} combat={combat} />
    </div>
  );
}
