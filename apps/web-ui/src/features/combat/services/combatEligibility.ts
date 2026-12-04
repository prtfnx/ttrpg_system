import type { Combatant } from '../stores/combatStore';

type Actor = Pick<Combatant, 'hp' | 'is_defeated' | 'conditions'>;
type TurnResources = Partial<Pick<Combatant, 'has_action' | 'has_bonus_action' | 'has_reaction'
  | 'actions_remaining' | 'bonus_actions_remaining' | 'reactions_remaining'>>;

// Keep these UI checks aligned with Combatant's server eligibility methods.
const ACTION_BLOCKERS = new Set(['incapacitated', 'paralyzed', 'petrified', 'stunned', 'unconscious']);
const MOVEMENT_BLOCKERS = new Set(['grappled', 'paralyzed', 'petrified', 'restrained', 'stunned', 'unconscious']);

function canParticipate(actor: Actor): boolean {
  return !actor.is_defeated && (actor.hp === null || actor.hp > 0);
}

export function canTakeCombatAction(actor: Actor): boolean {
  return canParticipate(actor) && !actor.conditions.some(condition => ACTION_BLOCKERS.has(condition.condition_type));
}

export function canMoveInCombat(actor: Actor): boolean {
  return canParticipate(actor) && !actor.conditions.some(condition => MOVEMENT_BLOCKERS.has(condition.condition_type));
}

export function remainingTurnResources(actor: TurnResources) {
  return {
    action: actor.actions_remaining ?? Number(actor.has_action === true),
    bonus_action: actor.bonus_actions_remaining ?? Number(actor.has_bonus_action === true),
    reaction: actor.reactions_remaining ?? Number(actor.has_reaction === true),
  };
}

export function remainingAttacksInAction(actor: Combatant): number {
  const used = actor.attacks_used_this_action ?? 0;
  return used > 0 ? Math.max(0, (actor.attacks_per_action ?? 1) - used) : 0;
}
