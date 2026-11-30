import styles from './PlanningQueue.module.css';
import { getCurrentTurnCombatant } from '../services/combatTurnOrder';
import { usePlanningStore } from '../stores/planningStore';
import { useCombatStore } from '../stores/combatStore';

// Icons for action types
const ACTION_ICONS: Record<string, string> = {
  move: '👣',
  attack: '⚔️',
  cast_spell: '✨',
  use_item: '🎒',
  dodge: '🛡️',
  dash: '💨',
  disengage: '↩️',
  hide: '👤',
  help: '🤝',
  ready: '⏱️',
  bonus_action: '⚡',
  reaction: '🔄',
};

export function PlanningQueue() {
  const { queue, removeAction, clearQueue, isPlanningMode, selectedSpriteId } = usePlanningStore();
  const combat = useCombatStore((s) => s.combat);

  if (!isPlanningMode || queue.length === 0) return null;

  const current = getCurrentTurnCombatant(combat);
  const actorActions = current && combat ? queue.filter((action) => {
    const actorId = action.actor_id ?? selectedSpriteId;
    return (actorId === current.combatant_id || actorId === current.entity_id)
      && (action.table_id ?? combat.table_id) === combat.table_id;
  }) : [];
  const usedAction = actorActions.some((action) => action.cost_type === 'action');
  const usedBonus = actorActions.some((action) => action.cost_type === 'bonus_action');
  const usedReaction = actorActions.some((action) => action.cost_type === 'reaction');
  const totalMove = actorActions.filter((action) => action.action_type === 'move')
    .reduce((sum, action) => sum + (action.cost_ft ?? 0), 0);
  const movementBudget = current?.movement_remaining ?? 0;

  return (
    <div className={styles.panel}>
      <div className={styles.header}>
        <span>Planned Actions</span>
        <button className={styles.clearBtn} onClick={clearQueue}>Clear All</button>
      </div>

      <ul className={styles.list}>
        {queue.map((action) => (
          <li key={action.id} className={styles.item}>
            <span className={styles.icon}>{ACTION_ICONS[action.action_type] ?? '▸'}</span>
            <span className={styles.label}>{action.label}</span>
            {action.cost_ft != null && (
              <span className={styles.ftCost}>{Math.round(action.cost_ft)}ft</span>
            )}
            <button className={styles.removeBtn} onClick={() => removeAction(action.id)}>✕</button>
          </li>
        ))}
      </ul>

      {current && !current.is_defeated && (
        <div className={styles.footer}>
          <span className={[styles.badge, usedAction ? styles.used : ''].join(' ')}>Action</span>
          <span className={[styles.badge, usedBonus ? styles.used : ''].join(' ')}>Bonus</span>
          <span className={[styles.badge, usedReaction ? styles.used : ''].join(' ')}>React</span>
          <span className={[styles.moveBadge, totalMove > movementBudget ? styles.overBudget : ''].join(' ')}>
            {Math.round(totalMove)}/{movementBudget}ft
          </span>
        </div>
      )}
    </div>
  );
}
