import styles from './ActionEconomyBar.module.css';
import { useCombatStore } from '../stores/combatStore';
import { useGameStore } from '@/store';
import { isDM } from '@features/session/types/roles';
import { getCurrentTurnCombatant } from '../services/combatTurnOrder';
import { remainingAttacksInAction, remainingTurnResources } from '../services/combatEligibility';

export function ActionEconomyBar() {
  const combat = useCombatStore((s) => s.combat);
  const userId = useGameStore((s) => s.userId);
  const role = useGameStore((s) => s.sessionRole);
  const dmMode = isDM(role);

  if (!combat || combat.phase !== 'active') return null;

  const current = getCurrentTurnCombatant(combat);
  if (
    !current
    || current.is_defeated
    || (!dmMode && (userId === null || !current.controlled_by.includes(String(userId))))
  ) return null;

  const resources = remainingTurnResources(current);
  const attacks = remainingAttacksInAction(current);
  return (
    <div className={styles.bar}>
      <Pip label="Action" remaining={resources.action} />
      <Pip label="Bonus" remaining={resources.bonus_action} />
      <Pip label="Reaction" remaining={resources.reaction} />
      {attacks > 0 && <Pip label="Attacks left" remaining={attacks} />}
      <div className={styles.move}>
        <span className={styles.movePips}>
          {Array.from({ length: Math.ceil(current.movement_speed / 5) }).map((_, i) => (
            <span
              key={i}
              className={[
                styles.movePip,
                i < Math.ceil(current.movement_remaining / 5) ? styles.moveAvail : styles.moveUsed,
              ].join(' ')}
            />
          ))}
        </span>
        <span className={styles.moveLabel}>{current.movement_remaining}ft</span>
      </div>
    </div>
  );
}

function Pip({ label, remaining }: { label: string; remaining: number }) {
  return (
    <div className={[styles.pip, remaining > 0 ? styles.pipAvail : styles.pipUsed].join(' ')}>
      {label} <span>{remaining}</span>
    </div>
  );
}
