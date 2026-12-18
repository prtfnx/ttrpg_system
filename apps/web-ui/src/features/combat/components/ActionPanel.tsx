import { useGameStore } from '@/store';
import { isDM } from '@features/session/types/roles';
import { Footprints, LogOut, Shield, Swords, Zap } from 'lucide-react';
import { useState } from 'react';
import type { CombatCommandType } from '../hooks/useCombatCommands';
import { useCombatCommands } from '../hooks/useCombatCommands';
import { canMoveInCombat, canTakeCombatAction, remainingAttacksInAction, remainingTurnResources } from '../services/combatEligibility';
import { useCombatStore } from '../stores/combatStore';
import { usePlanningStore } from '../stores/planningStore';
import { useSessionRulesStore } from '../stores/sessionRulesStore';
import styles from './ActionPanel.module.css';
import { getCurrentTurnCombatant } from '../services/combatTurnOrder';

const SPELL_LEVELS = Array.from({ length: 10 }, (_, level) => String(level));

function plannedActionId(prefix: string): string {
  return globalThis.crypto?.randomUUID?.() ?? `${prefix}-${Date.now()}`;
}

export function ActionPanel() {
  const combat = useCombatStore((s) => s.combat);
  const userId = useGameStore((s) => s.userId);
  const role = useGameStore((s) => s.sessionRole);
  const dmMode = isDM(role);
  const sessionEndTurn = useSessionRulesStore((s) => s.rules?.allow_player_end_turn);
  const enforceSpellSlots = useSessionRulesStore((s) => s.rules?.enforce_spell_slots !== false);
  const { sendAttack, sendSpell, sendUtilityAction } = useCombatCommands();
  const isPlanningMode = usePlanningStore((s) => s.isPlanningMode);
  const addAction = usePlanningStore((s) => s.addAction);
  const [targetId, setTargetId] = useState('');
  const [attackId, setAttackId] = useState('');
  const [spellId, setSpellId] = useState('');
  const [spellSelection, setSpellSelection] = useState<{ scope: string; ids: string[] } | null>(null);
  const [manualMode, setManualMode] = useState(false);
  const [manualEffect, setManualEffect] = useState<'automatic' | 'healing'>('automatic');
  const [spellName, setSpellName] = useState('Manual damage');
  const [spellLevel, setSpellLevel] = useState('1');
  const [spellDamage, setSpellDamage] = useState('1d4');
  const [spellHealing, setSpellHealing] = useState('1d4');
  const [damageType, setDamageType] = useState('bludgeoning');
  const [rangeFt, setRangeFt] = useState(5);
  const [attackBonus, setAttackBonus] = useState(0);

  if (!combat || combat.phase !== 'active') return null;

  const current = getCurrentTurnCombatant(combat);

  if (
    !current
    || current.is_defeated
    || (!dmMode && (userId === null || !current.controlled_by.includes(String(userId))))
  ) {
    return null;
  }

  const targets = combat.combatants.filter((combatant) => !combatant.is_defeated && combatant.combatant_id !== current.combatant_id);
  const selectedTargetId = targets.some((target) => target.combatant_id === targetId)
    ? targetId : targets[0]?.combatant_id || '';
  const manual = dmMode && manualMode;
  const attacks = (current.available_actions ?? []).filter((action) => action.kind === 'attack');
  const spells = (current.available_actions ?? []).filter((action) => action.kind === 'spell');
  const attack = attacks.find((action) => action.action_id === attackId) ?? attacks[0];
  const spell = spells.find((action) => action.action_id === spellId) ?? spells[0];
  const isHealing = manual ? manualEffect === 'healing' : spell?.effect === 'healing';
  const spellTargets = isHealing ? combat.combatants.filter((target) => !target.is_defeated) : targets;
  const spellTargetLimit = manual ? 1 : spell?.max_targets ?? 1;
  const spellSelectionScope = JSON.stringify([combat.combat_id, combat.round_number, current.combatant_id,
    manual ? manualEffect : spell?.action_id]);
  const selectedSpellIds = spellSelection?.scope === spellSelectionScope ? spellSelection.ids : [];
  const castTargets = isHealing || spellTargetLimit > 1
    ? spellTargets.filter(target => selectedSpellIds.includes(target.combatant_id)).map(target => target.combatant_id)
    : selectedTargetId ? [selectedTargetId] : [];
  const spellHasRequiredSlot = spell && (
    !enforceSpellSlots || spell.spell_level === 0 || Number(current.spell_slots?.[spell.spell_level]) > 0
  );
  const availableSpellLevels = SPELL_LEVELS.filter(level =>
    level === '0' || !enforceSpellSlots || Number(current.spell_slots?.[Number(level)]) > 0);
  const selectedSpellLevel = availableSpellLevels.includes(spellLevel)
    ? spellLevel : availableSpellLevels.find(level => level !== '0') ?? '0';
  const resources = remainingTurnResources(current);
  const canAct = canTakeCombatAction(current);
  const attackCost = manual ? 'action' : attack?.action_cost ?? 'action';
  const spellCost = manual ? 'action' : spell?.action_cost ?? 'action';
  const canAttack = canAct && selectedTargetId && (manual ? !isHealing : attack)
    && (resources[attackCost] > 0 || (attackCost === 'action' && remainingAttacksInAction(current) > 0));
  const canCast = canAct && castTargets.length > 0 && resources[spellCost] > 0
    && (manual ? spellName.trim() && (!isHealing || spellHealing.trim()) : spellHasRequiredSlot);

  const sendCommand = (commandType: CombatCommandType) => {
    sendUtilityAction(current.combatant_id, commandType);
  };

  const attackTarget = () => {
    if (!canAttack) return;
    if (isPlanningMode) {
      const target = targets.find((combatant) => combatant.combatant_id === selectedTargetId);
      addAction({
        id: plannedActionId('attack'),
        action_type: 'attack',
        label: `Attack ${target?.name ?? 'target'}`,
        actor_id: current.combatant_id,
        table_id: combat.table_id,
        action_id: manual ? undefined : attack?.action_id,
        manual,
        ...(manual ? { damage_formula: spellDamage.trim(), damage_type: damageType, range_ft: rangeFt, attack_bonus: attackBonus } : {}),
        target_id: selectedTargetId,
        cost_type: attackCost,
      });
      return;
    }
    sendAttack({
      actorId: current.combatant_id,
      targetId: selectedTargetId,
      tableId: combat.table_id,
      actionId: manual ? undefined : attack?.action_id,
      manual,
      damageFormula: spellDamage.trim(), damageType, rangeFt, attackBonus,
    });
  };

  const castSpell = () => {
    if (!canCast) return;
    const name = manual ? spellName.trim() : spell!.name;
    if (isPlanningMode) {
      addAction({
        id: plannedActionId('spell'),
        action_type: 'cast_spell',
        label: `Cast ${name}`,
        table_id: combat.table_id,
        action_id: manual ? undefined : spell?.action_id,
        manual,
        effect: manual ? manualEffect : undefined,
        actor_id: current.combatant_id,
        target_ids: castTargets,
        spell_name: name,
        spell_level: manual ? Number(selectedSpellLevel) : spell?.spell_level,
        ...(manual && { range_ft: rangeFt }),
        ...(manual && (isHealing
          ? { healing_formula: spellHealing.trim() }
          : { damage_formula: spellDamage.trim(), damage_type: damageType })),
        cost_type: spellCost,
      });
      return;
    }
    sendSpell({
      actorId: current.combatant_id,
      actionId: manual ? undefined : spell?.action_id,
      manual,
      effect: manual ? manualEffect : undefined,
      tableId: combat.table_id,
      spellName: name,
      spellLevel: Number(selectedSpellLevel),
      targetIds: castTargets,
      damageFormula: spellDamage.trim(),
      healingFormula: spellHealing.trim(),
      damageType, rangeFt,
    });
  };

  const noAction = resources.action === 0 || !canAct;
  const canEndTurn = dmMode || (sessionEndTurn !== false && combat.settings?.allow_player_end_turn !== false);

  return (
    <div className={styles.panel}>
      <div className={styles.title}>{dmMode ? 'Active Actor' : 'Your Turn'} - {current.name}</div>
      {targets.length > 0 && !(manual && isHealing) && (
        <label className={styles.field}>
          <span>Target</span>
          <select
            className={styles.select}
            value={selectedTargetId}
            onChange={(event) => setTargetId(event.target.value)}
          >
            {targets.map((target) => (
              <option key={target.combatant_id} value={target.combatant_id}>{target.name}</option>
            ))}
          </select>
        </label>
      )}
      {dmMode && (
        <label className={styles.field}>
          <input type="checkbox" checked={manual} onChange={(event) => {
            setManualMode(event.target.checked);
            setSpellSelection(null);
          }} />
          Manual resolution (DM)
        </label>
      )}
      {manual && <div className={styles.spellBox}>
        <label className={styles.field}>
          <span>Manual effect</span>
          <select className={styles.select} value={manualEffect} onChange={(event) => {
            const healing = event.target.value === 'healing';
            setManualEffect(healing ? 'healing' : 'automatic');
            setSpellSelection(null);
            setSpellName((name) => name === 'Manual damage' || name === 'Manual healing'
              ? (healing ? 'Manual healing' : 'Manual damage') : name);
          }}>
            <option value="automatic">Damage</option>
            <option value="healing">Healing</option>
          </select>
        </label>
        {isHealing ? <label className={styles.field}>
          <span>Healing formula</span>
          <input className={styles.input} value={spellHealing} maxLength={200} onChange={(event) => setSpellHealing(event.target.value)} />
        </label> : <>
          <label className={styles.field}>
            <span>Damage formula</span>
            <input className={styles.input} value={spellDamage} onChange={(event) => setSpellDamage(event.target.value)} />
          </label>
          <label className={styles.field}>
            <span>Damage type</span>
            <select className={styles.select} value={damageType} onChange={(event) => setDamageType(event.target.value)}>
              {['acid', 'bludgeoning', 'cold', 'fire', 'force', 'lightning', 'necrotic', 'piercing', 'poison', 'psychic', 'radiant', 'slashing', 'thunder'].map((type) => <option key={type}>{type}</option>)}
            </select>
          </label>
        </>}
        <label className={styles.field}>
          <span>Range (ft)</span>
          <input className={styles.input} type="number" min="1" max="100000" value={rangeFt} onChange={(event) => setRangeFt(Number(event.target.value))} />
        </label>
        {!isHealing && <label className={styles.field}>
          <span>Attack bonus</span>
          <input className={styles.input} type="number" min="-100" max="100" value={attackBonus} onChange={(event) => setAttackBonus(Number(event.target.value))} />
        </label>}
      </div>}
      {!manual && attacks.length > 0 && (
        <label className={styles.field}>
          <span>Attack definition</span>
          <select className={styles.select} value={attack?.action_id} onChange={(event) => setAttackId(event.target.value)}>
            {attacks.map((action) => (
              <option key={action.action_id} value={action.action_id}>
                {action.name}{action.action_cost === 'bonus_action' ? ' (Bonus action)' : ''}
              </option>
            ))}
          </select>
        </label>
      )}
      {!manual && (!attacks.length || !spells.length) && (
        <p>Missing attacks or spells require DM manual resolution. Other effects use DM Overrides.</p>
      )}
      <div className={styles.grid}>
        <button
          className={styles.btn}
          disabled={!canAttack}
          onClick={attackTarget}
          title={attackCost === 'bonus_action' ? 'Attack (bonus action)' : 'Attack (action)'}
        >
          <Swords size={14} aria-hidden /> Attack
        </button>
        <button
          className={styles.btn}
          disabled={noAction || !canMoveInCombat(current)}
          onClick={() => sendCommand('dash')}
          title="Dash: double movement (action)"
        >
          <Zap size={14} aria-hidden /> Dash
        </button>
        <button
          className={styles.btn}
          disabled={noAction}
          onClick={() => sendCommand('dodge')}
          title="Dodge (action). Disadvantage for attackers you can see. Advantage on Dexterity saves."
        >
          <Shield size={14} aria-hidden /> Dodge
        </button>
        <button
          className={styles.btn}
          disabled={noAction}
          onClick={() => sendCommand('disengage')}
          title="Disengage: move without provoking OAs (action)"
        >
          <Footprints size={14} aria-hidden /> Disengage
        </button>
        {canEndTurn && <button
          className={[styles.btn, styles.btnEnd].join(' ')}
          onClick={() => sendCommand('end_turn')}
          title="End your turn"
        >
          <LogOut size={14} aria-hidden /> End Turn
        </button>}
      </div>
      {(manual || spells.length > 0) && (
        <div className={styles.spellBox}>
          <label className={styles.field}>
            <span>Spell</span>
            {manual ? <input
              className={styles.input}
              value={spellName}
              onChange={(event) => setSpellName(event.target.value)}
            /> : <select className={styles.select} value={spell?.action_id} onChange={(event) => {
              setSpellId(event.target.value);
              setSpellSelection(null);
            }}>
              {spells.map((action) => (
                <option key={action.action_id} value={action.action_id}>
                  {action.name} (L{action.spell_level}{action.action_cost === 'bonus_action' ? ', bonus action' : ''}{action.effect === 'healing' ? ', healing' : ''})
                </option>
              ))}
            </select>}
          </label>
          {isHealing && spellTargetLimit === 1 && (
            <label className={styles.field}>
              <span>Healing target</span>
              <select className={styles.select} value={castTargets[0] ?? ''} onChange={(event) =>
                setSpellSelection({ scope: spellSelectionScope, ids: event.target.value ? [event.target.value] : [] })}>
                <option value="">Choose a target</option>
                {spellTargets.map((target) => (
                  <option key={target.combatant_id} value={target.combatant_id}>{target.name}</option>
                ))}
              </select>
            </label>
          )}
          {spellTargetLimit > 1 && spellTargets.length > 0 && (
            <fieldset className={styles.spellTargets}>
              <legend>Spell targets (up to {spellTargetLimit})</legend>
              {spellTargets.map(target => {
                const id = target.combatant_id;
                const checked = castTargets.includes(id);
                return (
                  <label key={id} className={styles.spellTarget}>
                    <input type="checkbox" checked={checked} disabled={!checked && castTargets.length >= spellTargetLimit}
                      onChange={event => setSpellSelection({ scope: spellSelectionScope,
                        ids: event.target.checked ? [...castTargets, id] : castTargets.filter(item => item !== id) })} />
                    {target.name}
                  </label>
                );
              })}
            </fieldset>
          )}
          {manual && <div className={styles.row}>
            <label className={styles.field}>
              <span>{enforceSpellSlots ? 'Slot' : 'Spell level'}</span>
              <select
                className={styles.select}
                value={selectedSpellLevel}
                onChange={(event) => setSpellLevel(event.target.value)}
              >
                {availableSpellLevels.map((level) => (
                  <option key={level} value={level}>{level === '0' ? 'Cantrip' : `L${level}`}</option>
                ))}
              </select>
            </label>

          </div>}
          <button
            className={styles.btn}
            disabled={!canCast}
            onClick={castSpell}
            title={spellCost === 'bonus_action' ? 'Cast spell (bonus action)' : 'Cast spell (action)'}
          >
            <Zap size={14} aria-hidden /> Cast Spell
          </button>
        </div>
      )}
    </div>
  );
}
