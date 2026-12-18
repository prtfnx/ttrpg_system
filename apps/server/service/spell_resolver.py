from __future__ import annotations

from dataclasses import dataclass, field
from typing import Optional

from core_table.combat import Combatant
from core_table.dice import DiceEngine, validate_dice_formula
from core_table.session_rules import SessionRules

from .attack_resolver import AttackResolver, SaveResult


@dataclass
class SpellResult:
    success: bool
    slot_used: int = 0
    targets_hit: list[str] = field(default_factory=list)
    damage_results: list[dict] = field(default_factory=list)
    save_results: list[SaveResult] = field(default_factory=list)
    concentration_dropped: Optional[str] = None
    reason: str = ""
    healing_amount: int | None = None


class SpellResolver:
    def __init__(self, rules: SessionRules):
        self.rules = rules
        self._resolver = AttackResolver(rules)

    def resolve_spell(
        self,
        caster: Combatant,
        spell_name: str,
        spell_level: int,
        targets: list[Combatant],
        damage_formula: str = "",
        save_ability: str = "",
        save_dc: int = 0,
        damage_type: str = "fire",
        requires_attack_roll: bool = False,
        attack_bonus: int = 0,
        *,
        effect: str | None = None,
        attack_type: str = 'ranged',
        save_half: bool = True,
        is_concentration: bool = False,
        table=None,
        combat=None,
        healing_formula: str | None = None,
    ) -> SpellResult:
        if damage_formula:
            validate_dice_formula(damage_formula)
        if effect is not None and effect not in {'attack_roll', 'saving_throw', 'automatic', 'healing'}:
            return SpellResult(success=False, reason='Unsupported spell effect')
        if effect == 'healing':
            if healing_formula is None or damage_formula or is_concentration:
                return SpellResult(success=False, reason='Invalid healing mechanics')
            validate_dice_formula(healing_formula)
            if not targets or any(target.is_defeated for target in targets):
                return SpellResult(success=False, reason='Healing requires living targets')
        result = SpellResult(success=True)
        if spell_level > 0 and self.rules.enforce_spell_slots is not False:
            available = caster.spell_slots.get(spell_level, 0)
            if available <= 0:
                return SpellResult(success=False, reason=f"No level-{spell_level} spell slots remaining")
            result.slot_used = spell_level

        if effect == 'healing' and healing_formula is not None:
            result.healing_amount = max(0, DiceEngine.roll(healing_formula).total)
        if result.slot_used:
            caster.spell_slots[spell_level] -= 1
        if result.healing_amount is not None:
            return result

        # Drop concentration if replacing
        if is_concentration and caster.concentration_spell and caster.concentration_spell != spell_name:
            result.concentration_dropped = caster.concentration_spell
            caster.concentration_spell = None

        for target in targets:
            if effect == 'attack_roll' or effect is None and requires_attack_roll:
                attack = self._resolver.resolve_attack(
                    caster, target, attack_bonus, damage_formula, damage_type, table=table, combat=combat,
                    attack_type=attack_type,
                )
                if attack.hit:
                    result.targets_hit.append(target.combatant_id)
                    result.damage_results.append({
                        'target_id': target.combatant_id,
                        'damage': attack.damage_dealt,
                        'critical': attack.is_critical,
                    })
            elif (effect == 'saving_throw' or effect is None and save_ability) and damage_formula:
                save = self._resolver.resolve_saving_throw(
                    target, save_ability, save_dc, source=caster, table=table,
                )
                result.save_results.append(save)
                dmg_roll = DiceEngine.roll(damage_formula)
                dmg = dmg_roll.total if not save.success else dmg_roll.total // 2 if save_half else 0
                result.targets_hit.append(target.combatant_id)
                result.damage_results.append({
                    'target_id': target.combatant_id,
                    'damage': max(0, dmg), 'saved': save.success,
                })
            elif effect == 'automatic' and damage_formula:
                result.targets_hit.append(target.combatant_id)
                result.damage_results.append({
                    'target_id': target.combatant_id,
                    'damage': max(0, DiceEngine.roll(damage_formula).total),
                })

        return result
