import styles from './PlanningQueue.module.css';
import { remainingAttacksInAction, remainingTurnResources } from '../services/combatEligibility';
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

const ACTION_COMMANDS = new Set(['attack', 'cast_spell', 'dash', 'dodge', 'disengage']);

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
  const planned = { action: 0, bonus_action: 0, reaction: 0 };
  const resources = current ? remainingTurnResources(current) : null;
  if (current) {
    const definitions = new Map(current.available_actions?.map(action => [action.action_id, action]));
    const attacksPerAction = Math.max(1, current.attacks_per_action ?? 1);
    let strikesLeft = remainingAttacksInAction(current);
    for (const action of actorActions) {
      const definition = action.action_id ? definitions.get(action.action_id) : undefined;
      const cost = definition ? definition.action_cost ?? 'action'
        : action.cost_type ?? (ACTION_COMMANDS.has(action.action_type) ? 'action' : undefined);
      if (cost === 'action' && action.action_type === 'attack') {
        if (strikesLeft === 0) {
          planned.action += 1;
          strikesLeft = attacksPerAction;
        }
        strikesLeft -= 1;
      } else if (cost === 'action' || cost === 'bonus_action' || cost === 'reaction') {
        planned[cost] += 1;
      }
    }
  }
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

      {current && !current.is_defeated && resources && (
        <div className={styles.footer}>
          <ResourceCost label="Action" used={planned.action} available={resources.action} />
          <ResourceCost label="Bonus" used={planned.bonus_action} available={resources.bonus_action} />
          <ResourceCost label="Reaction" used={planned.reaction} available={resources.reaction} />
          <span className={[styles.moveBadge, totalMove > movementBudget ? styles.overBudget : ''].join(' ')}>
            {Math.round(totalMove)}/{movementBudget}ft
          </span>
        </div>
      )}
    </div>
  );
}

function ResourceCost({ label, used, available }: { label: string; used: number; available: number }) {
  return (
    <span className={[styles.badge, used > available ? styles.overBudget : ''].join(' ')}>
      {label} {used}/{available}
    </span>
  );
}
