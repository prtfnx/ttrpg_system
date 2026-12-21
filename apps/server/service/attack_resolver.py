from __future__ import annotations

import math
from dataclasses import dataclass
from typing import TYPE_CHECKING, Optional

from core_table.combat import Combatant, CombatState
from core_table.dice import DiceEngine, DiceRollResult
from core_table.pathfinding import PathfindingSystem
from core_table.session_rules import SessionRules
from service.combat_geometry import combat_token_position, feet_per_pixel, has_clear_sight

if TYPE_CHECKING:
    from core_table.table import VirtualTable


@dataclass
class AttackResult:
    hit: bool
    is_critical: bool = False
    is_fumble: bool = False
    attack_roll: Optional[DiceRollResult] = None
    damage_roll: Optional[DiceRollResult] = None
    damage_dealt: int = 0
    reason: str = ""
    cover: str = 'none'
    effective_ac: int | None = None


@dataclass
class SaveResult:
    success: bool
    roll: Optional[DiceRollResult] = None
    dc: int = 0


MELEE_CRITICAL_CONDITIONS = {'paralyzed', 'unconscious'}
COVER_BONUSES = {'half': 2, 'three_quarters': 5}


class AttackResolver:
    def __init__(self, rules: SessionRules):
        self.rules = rules

    def resolve_attack(
        self, attacker: Combatant, target: Combatant,
        attack_bonus: int, damage_formula: str,
        damage_type: str = 'bludgeoning',
        advantage: bool = False, disadvantage: bool = False,
        combat: Optional[CombatState] = None,
        attack_type: str = 'melee',
        table: Optional['VirtualTable'] = None,
    ) -> AttackResult:
        # Advantage/disadvantage from conditions
        conds = attacker.condition_types()
        target_conds = target.condition_types()
        if not conds.isdisjoint({'poisoned', 'frightened', 'blinded', 'prone'}):
            disadvantage = True
        if 'invisible' in conds:
            advantage = True
        # Prone: melee has advantage, ranged has disadvantage
        if 'prone' in target_conds:
            if attack_type == 'melee':
                advantage = True
            else:
                disadvantage = True

        if (target.is_dodging and target.can_dodge() and 'blinded' not in target_conds
                and 'invisible' not in conds and self._attacker_in_sight(attacker, target, table)):
            disadvantage = True
        if attack_type == 'ranged' and combat is not None and table is not None and 'invisible' not in conds:
            if self._has_adjacent_hostile(attacker, combat, table):
                disadvantage = True

        cover = self._cover_between(attacker, target, table)
        effective_ac = target.armor_class + COVER_BONUSES.get(cover, 0)
        result = AttackResult(hit=False, cover=cover, effective_ac=effective_ac)
        if cover == 'full':
            result.reason = 'Target has full cover'
            return result

        # Roll attack
        formula = f'1d20+{attack_bonus}' if attack_bonus >= 0 else f'1d20{attack_bonus}'
        if advantage and not disadvantage:
            roll = DiceEngine.roll_with_advantage(formula)
        elif disadvantage and not advantage:
            roll = DiceEngine.roll_with_disadvantage(formula)
        else:
            roll = DiceEngine.roll(formula)

        result.attack_roll = roll
        if roll.is_fumble:
            result.is_fumble = True
            result.reason = 'Natural 1'
            return result

        hit = roll.is_critical or (roll.total >= effective_ac)
        if not hit:
            result.reason = f'Miss ({roll.total} vs AC {effective_ac})'
            return result

        is_crit = roll.is_critical or (
            attack_type == 'melee' and not target_conds.isdisjoint(MELEE_CRITICAL_CONDITIONS)
        )
        dmg_roll = DiceEngine.roll(damage_formula)
        if is_crit:
            dmg_roll = DiceEngine.apply_critical(dmg_roll, self.rules.critical_hit_rule, is_critical=True)

        result.hit = True
        result.is_critical = is_crit
        result.damage_roll = dmg_roll
        result.damage_dealt = max(0, dmg_roll.total)
        return result

    def resolve_saving_throw(
        self, combatant: Combatant, ability: str, dc: int,
        bonus: int | None = None,
        *,
        source: Combatant | None = None,
        table: VirtualTable | None = None,
    ) -> SaveResult:
        ability_name = ability.strip().lower()
        if ability_name in {'str', 'strength', 'dex', 'dexterity'} and any(
            condition.effects().get('auto_fail_str_dex') for condition in combatant.conditions
        ):
            return SaveResult(success=False, dc=dc)
        if bonus is None:
            bonus = combatant.saving_throw_modifier(ability)
        dexterity_save = ability_name in {'dexterity', 'dex'}
        if dexterity_save and source is not None:
            bonus += COVER_BONUSES.get(self._cover_between(source, combatant, table), 0)
        formula = f'1d20{bonus:+d}'
        if dexterity_save and combatant.is_dodging and combatant.can_dodge():
            roll = DiceEngine.roll_with_advantage(formula)
        else:
            roll = DiceEngine.roll(formula)
        return SaveResult(success=roll.total >= dc, roll=roll, dc=dc)

    @staticmethod
    def _attacker_in_sight(attacker: Combatant, target: Combatant, table: VirtualTable | None) -> bool:
        if table is None:
            return True
        start = combat_token_position(table, target.entity_id)
        end = combat_token_position(table, attacker.entity_id)
        return start is not None and end is not None and has_clear_sight(table, start, end, target.entity_id)

    def _cover_between(self, source: Combatant, target: Combatant, table: VirtualTable | None) -> str:
        if table is None or self.rules.enforce_cover is False:
            return 'none'
        start = combat_token_position(table, source.entity_id)
        end = combat_token_position(table, target.entity_id)
        if start is None or end is None:
            return 'none'
        return self.resolve_cover(start, end, table)

    @staticmethod
    def resolve_cover(attacker_pos: tuple, target_pos: tuple, table: 'VirtualTable') -> str:
        """Return cover tier ('none'|'half'|'three_quarters'|'full') from cover zones on the table."""
        zones = getattr(table, 'cover_zones', [])
        if not zones:
            return 'none'
        tier_order = {'none': 0, 'half': 1, 'three_quarters': 2, 'full': 3}
        best = 'none'
        ax, ay = attacker_pos
        tx, ty = target_pos
        for zone in zones:
            if _los_blocked_by_zone(ax, ay, tx, ty, zone):
                if tier_order.get(zone.cover_tier, 0) > tier_order.get(best, 0):
                    best = zone.cover_tier
        return best

    @staticmethod
    def _has_adjacent_hostile(attacker: Combatant, combat: CombatState, table: 'VirtualTable') -> bool:
        """Find an active enemy with a clear sightline within five feet."""
        try:
            scale = feet_per_pixel(table)
        except ValueError:
            return False
        origin = combat_token_position(table, attacker.entity_id)
        if origin is None:
            return False
        for c in combat.combatants:
            if not attacker.is_hostile_to(c) or c.entity_id == attacker.entity_id or not c.can_take_action():
                continue
            position = combat_token_position(table, c.entity_id)
            if (position is not None and math.dist(position, origin) * scale <= 5 + 1e-6
                    and 'blinded' not in c.condition_types() and has_clear_sight(table, position, origin, c.entity_id)):
                return True
        return False


# ── Geometry helpers ──────────────────────────────────────────────────────────

def _los_blocked_by_zone(ax, ay, tx, ty, zone) -> bool:
    """Return True if zone intersects the LOS segment from attacker to target."""
    st = zone.shape_type
    c = zone.coords
    if st == 'rect' and len(c) == 4:
        x, y, w, h = c
        vertices = [(x, y), (x + w, y), (x + w, y + h), (x, y + h)]
    elif st == 'circle' and len(c) == 3:
        cx, cy, r = c
        # Closest point on LOS segment to circle center
        dx, dy = tx - ax, ty - ay
        seg_len_sq = dx * dx + dy * dy
        if seg_len_sq == 0:
            return math.hypot(ax - cx, ay - cy) <= r
        t = max(0.0, min(1.0, ((cx - ax) * dx + (cy - ay) * dy) / seg_len_sq))
        closest_x = ax + t * dx
        closest_y = ay + t * dy
        return math.hypot(closest_x - cx, closest_y - cy) <= r
    elif st == 'polygon' and len(c) >= 3:
        vertices = [tuple(point) for point in c]
    else:
        return False
    if PathfindingSystem.point_in_polygon((ax, ay), vertices) or PathfindingSystem.point_in_polygon((tx, ty), vertices):
        return True
    return any(PathfindingSystem.line_segments_intersect(ax, ay, tx, ty, *start, *end)
               for start, end in zip(vertices, vertices[1:] + vertices[:1]))
