import { useGameStore } from '@/store';
import { isDM } from '@features/session/types/roles';
import { Dice5, Skull, Sparkles, X, Zap } from 'lucide-react';
import { useState } from 'react';
import { useCombatCommands } from '../hooks/useCombatCommands';
import type { Combatant } from '../stores/combatStore';
import { useCombatStore } from '../stores/combatStore';
import { ConditionBadges } from './ConditionBadges';
import styles from './InitiativePanel.module.css';
import { getCurrentTurnCombatant } from '../services/combatTurnOrder';

function HpBar({ c }: { c: Combatant }) {
  if (c.hp === null || c.max_hp === null || c.max_hp === 0) return null;
  const pct = Math.max(0, Math.min(100, (c.hp / c.max_hp) * 100));
  const tempPct = Math.min(100 - pct, (c.temp_hp / c.max_hp) * 100);
  const color = pct > 50 ? 'var(--status-success-text)' : pct > 25 ? 'var(--status-warning-text)' : 'var(--status-error-text)';
  return (
    <div className={styles.hpBar} title={c.hp_descriptor ?? `${c.hp}/${c.max_hp} HP${c.temp_hp > 0 ? ` (+${c.temp_hp} temp)` : ''}`}>
      <div className={styles.hpFill} style={{ width: `${pct}%`, background: color }} />
      {tempPct > 0 && <div className={styles.tempHpFill} style={{ width: `${tempPct}%`, left: `${pct}%` }} />}
    </div>
  );
}

function DeathSavePips({ successes, failures }: { successes: number; failures: number }) {
  return (
    <div className={styles.deathSaves}>
      {[0, 1, 2].map((i) => (
        <span key={`s${i}`} className={[styles.pip, i < successes ? styles.pipSuccess : styles.pipEmpty].join(' ')} />
      ))}
      {[0, 1, 2].map((i) => (
        <span key={`f${i}`} className={[styles.pip, i < failures ? styles.pipFail : styles.pipEmpty].join(' ')} />
      ))}
    </div>
  );
}

function DeathSaveStatus({ combatant, onRoll }: { combatant: Combatant; onRoll?: () => void }) {
  if (combatant.hp !== 0) return null;
  const successes = combatant.death_save_successes ?? 0;
  const failures = combatant.death_save_failures ?? 0;

  if (!combatant.is_defeated && successes >= 3) {
    return <span className={styles.stable}>Stable</span>;
  }

  return (
    <>
      {!combatant.is_defeated && onRoll && (
        <button type="button" className={styles.rollInitBtn} onClick={onRoll} title="Roll death save">
          <Skull size={14} aria-hidden />
        </button>
      )}
      {(successes > 0 || failures > 0) && <DeathSavePips successes={successes} failures={failures} />}
    </>
  );
}

export function InitiativePanel() {
  const combat = useCombatStore((s) => s.combat);
  const role = useGameStore((s) => s.sessionRole);
  const userId = useGameStore((s) => s.userId);
  const dmMode = isDM(role);
  const {
    removeCombatant,
    rollDeathSave,
    rollInitiative,
    setInitiative,
    skipTurn,
  } = useCombatCommands();
  const [initiativeDrafts, setInitiativeDrafts] = useState<Record<string, string>>({});

  if (!combat || combat.phase === 'inactive') return null;

  const current = getCurrentTurnCombatant(combat);

  const isControlledByMe = (c: Combatant) =>
    userId !== null && c.controlled_by.includes(String(userId));

  const submitInitiative = (combatant: Combatant) => {
    const rawValue = String(
      initiativeDrafts[combatant.combatant_id] ?? combatant.initiative ?? '',
    );
    if (!rawValue.trim()) return;
    const value = Number(rawValue);
    if (!Number.isFinite(value)) return;
    setInitiative(combatant.combatant_id, value);
  };

  return (
    <div className={styles.panel}>
      <div className={styles.header}>
        <span>Round {combat.round_number}</span>
        <span className={styles.phase}>{combat.phase}</span>
      </div>
      <ul className={styles.list}>
        {combat.combatants.map((c) => (
          <li
            key={c.combatant_id}
            aria-current={c.combatant_id === current?.combatant_id ? 'step' : undefined}
            className={[
              styles.item,
              c.combatant_id === current?.combatant_id ? styles.active : '',
              c.is_defeated ? styles.defeated : '',
            ].join(' ')}
          >
            <span className={styles.initiative}>{c.initiative ?? '-'}</span>
            <div className={styles.nameCol}>
              <span className={styles.name}>{c.name}</span>
              <HpBar c={c} />
            </div>
            {c.concentration_spell && (
              <span className={styles.concentrating} title={`Concentrating: ${c.concentration_spell}`}>
                <Sparkles size={14} aria-hidden />
              </span>
            )}
            {c.surprised && (
              <span className={styles.surprisedBadge} title="Surprised - loses first turn">
                <Zap size={14} aria-hidden />
              </span>
            )}
            <DeathSaveStatus
              combatant={c}
              onRoll={combat.settings?.death_saves_enabled !== false && (dmMode || isControlledByMe(c))
                ? () => rollDeathSave(c.combatant_id)
                : undefined}
            />
            {c.initiative === null && !c.is_defeated && (dmMode || isControlledByMe(c)) && (
              <button className={styles.rollInitBtn} onClick={() => rollInitiative(c.combatant_id)} title="Roll initiative">
                <Dice5 size={14} aria-hidden />
              </button>
            )}
            <ConditionBadges conditions={c.conditions} />
            {dmMode && (
              <div className={styles.actions}>
                {!c.is_defeated && (
                  <>
                    <input
                      className={styles.initiativeInput}
                      type="number"
                      aria-label={`Initiative for ${c.name}`}
                      value={initiativeDrafts[c.combatant_id] ?? c.initiative ?? ''}
                      onChange={(event) => setInitiativeDrafts((drafts) => ({
                        ...drafts,
                        [c.combatant_id]: event.target.value,
                      }))}
                    />
                    <button
                      onClick={() => submitInitiative(c)}
                      title={`Set initiative for ${c.name}`}
                    >
                      Set
                    </button>
                  </>
                )}
                {combat.phase === 'active' && c.combatant_id === current?.combatant_id && (
                  <button onClick={() => skipTurn(c.combatant_id)} title="Skip turn">
                    <Zap size={14} aria-hidden />
                  </button>
                )}
                <button onClick={() => removeCombatant(c.combatant_id)} title="Remove">
                  <X size={14} aria-hidden />
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
