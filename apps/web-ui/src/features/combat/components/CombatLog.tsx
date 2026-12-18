import styles from './CombatLog.module.css';
import { useCombatStore } from '../stores/combatStore';

export function CombatLog() {
  const combat = useCombatStore((state) => state.combat);
  if (!combat?.action_log.length) return <div className={styles.empty}>No actions yet.</div>;
  const names = new Map(combat.combatants.map((actor) => [actor.combatant_id, actor.name]));

  return (
    <div className={styles.log}>
      {[...combat.action_log].reverse().map((entry, index) => {
        const actor = typeof entry.actor_id === 'string' ? names.get(entry.actor_id) : undefined;
        const targets = Array.isArray(entry.target_ids)
          ? entry.target_ids.map((id: unknown) => typeof id === 'string' ? names.get(id) : undefined)
            .filter(Boolean).join(', ')
          : '';
        return (
          <div key={typeof entry.action_id === 'string' ? entry.action_id : index} className={styles.entry}>
            {typeof entry.round_number === 'number' && <span className={styles.round}>R{entry.round_number}</span>}
            {actor && <span className={styles.actor}>{actor}</span>}
            {typeof entry.action_type === 'string' && (
              <span className={styles.action}>{entry.action_type.replaceAll('_', ' ')}</span>
            )}
            {typeof entry.outcome === 'string' && entry.outcome && <span className={styles.result}>{entry.outcome}</span>}
            {targets && <span className={styles.target}>→ {targets}</span>}
            {typeof entry.damage_dealt === 'number' && entry.damage_dealt > 0 && (
              <span className={styles.damage}>-{entry.damage_dealt} dmg</span>
            )}
            {typeof entry.healing_done === 'number' && entry.healing_done > 0 && (
              <span className={styles.healing}>+{entry.healing_done} HP</span>
            )}
          </div>
        );
      })}
    </div>
  );
}
