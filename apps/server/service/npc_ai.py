from __future__ import annotations

from dataclasses import dataclass
from typing import Optional

from core_table.combat import Combatant, CombatState


@dataclass
class AIDecision:
    action_type: str          # "attack" | "move" | "flee" | "heal" | "dodge" | "skip"
    target_id: Optional[str] = None
    move_to: Optional[tuple] = None
    reasoning: str = ""


def _most_wounded_ally(combatant: Combatant, combat: CombatState) -> Optional[Combatant]:
    allies = [
        c for c in combat.combatants
        if c.combatant_id != combatant.combatant_id
        and combatant.is_allied_with(c)
        and not c.is_defeated and c.max_hp > 0 and c.hp < c.max_hp
    ]
    if not allies:
        return None
    return min(allies, key=lambda c: c.hp / c.max_hp)


class NPCAIEngine:
    @staticmethod
    def decide_action(
        combatant: Combatant, combat: CombatState, behavior: str = "tactical"
    ) -> AIDecision:
        hp_ratio = (combatant.hp / combatant.max_hp) if combatant.max_hp else 1.0

        if behavior == "cowardly" and hp_ratio < 0.5:
            return AIDecision("flee", reasoning="Low HP, fleeing")

        if behavior == "support":
            ally = _most_wounded_ally(combatant, combat)
            if ally and ally.hp / ally.max_hp < 0.5:
                return AIDecision("heal", target_id=ally.combatant_id,
                                  reasoning=f"Healing {ally.name}")

        if behavior == "defensive" and hp_ratio < 0.5:
            return AIDecision("dodge", reasoning="Defensive: dodge when hurt")

        enemies = [c for c in combat.combatants if combatant.is_hostile_to(c) and not c.is_defeated]
        if not enemies:
            return AIDecision("skip", reasoning="No valid targets")

        target = min(enemies, key=lambda c: c.initiative or 0)
        # Tactical: prefer most wounded
        if behavior == "tactical":
            wounded = [e for e in enemies if e.max_hp and e.hp / e.max_hp < 0.75]
            if wounded:
                target = min(wounded, key=lambda c: c.hp / c.max_hp)

        return AIDecision("attack", target_id=target.combatant_id,
                          reasoning=f"{behavior}: attacking {target.name}")
