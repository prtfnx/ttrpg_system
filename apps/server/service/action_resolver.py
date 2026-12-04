from __future__ import annotations

from core_table.combat import ActionCost, Combatant
from core_table.session_rules import SessionRules


class ActionResolver:
    """Tracks and enforces per-turn action economy."""

    def __init__(self, rules: SessionRules):
        self.rules = rules

    def get_available_actions(self, combatant: Combatant) -> dict:
        """Returns dict of available resources for this combatant."""
        return {
            'action': combatant.has_action,
            'bonus_action': combatant.has_bonus_action,
            'reaction': combatant.has_reaction,
            'movement_remaining': combatant.movement_remaining,
            'can_act': combatant.can_act(),
        }

    def consume(self, combatant: Combatant, cost: ActionCost, movement_ft: float = 0) -> bool:
        """Deduct a resource. Returns False if already consumed."""
        if not combatant.can_act():
            return False
        if cost in (ActionCost.ACTION, ActionCost.BONUS_ACTION, ActionCost.REACTION):
            return combatant.adjust_turn_resource(cost, -1)
        if cost == ActionCost.MOVEMENT:
            if combatant.movement_remaining < movement_ft:
                return False
            combatant.movement_remaining -= movement_ft
        return True

    def reset_turn(self, combatant: Combatant):
        combatant.reset_turn_resources(self.rules)
        combatant.movement_remaining = combatant.movement_speed

    def snapshot(self, combatant: Combatant) -> dict:
        """Snapshot for undo."""
        return {
            'combatant_id': combatant.combatant_id,
            'hp': combatant.hp, 'temp_hp': combatant.temp_hp,
            'has_action': combatant.has_action,
            'has_bonus_action': combatant.has_bonus_action,
            'has_reaction': combatant.has_reaction,
            'actions_remaining': combatant.actions_remaining,
            'bonus_actions_remaining': combatant.bonus_actions_remaining,
            'reactions_remaining': combatant.reactions_remaining,
            'attacks_used_this_action': combatant.attacks_used_this_action,
            'movement_remaining': combatant.movement_remaining,
        }
