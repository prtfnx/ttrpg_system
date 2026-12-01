import type { Combatant } from '../stores/combatStore';

type Actor = Pick<Combatant, 'hp' | 'is_defeated' | 'conditions'>;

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
