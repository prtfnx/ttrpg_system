from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, field
from enum import Enum
from typing import Optional

from .conditions import INCAPACITATING, ActiveCondition
from .session_rules import TURN_RESOURCE_LIMIT_FIELDS, SessionRules, is_turn_resource_count

_IMMOBILIZING = frozenset({'grappled', 'paralyzed', 'petrified', 'restrained', 'stunned', 'unconscious'})


class CombatPhase(str, Enum):
    INACTIVE = "inactive"
    SETUP = "setup"
    ROLLING = "rolling"
    ACTIVE = "active"
    PAUSED = "paused"
    ENDED = "ended"


class DamageType(str, Enum):
    ACID = "acid"
    BLUDGEONING = "bludgeoning"
    COLD = "cold"
    FIRE = "fire"
    FORCE = "force"
    LIGHTNING = "lightning"
    NECROTIC = "necrotic"
    PIERCING = "piercing"
    POISON = "poison"
    PSYCHIC = "psychic"
    RADIANT = "radiant"
    SLASHING = "slashing"
    THUNDER = "thunder"


class ActionCost(str, Enum):
    ACTION = "action"
    BONUS_ACTION = "bonus_action"
    REACTION = "reaction"
    MOVEMENT = "movement"
    FREE = "free"
    LEGENDARY = "legendary"
    LAIR = "lair"


_TURN_RESOURCE_FLAGS = {
    'has_action': 'actions_remaining',
    'has_bonus_action': 'bonus_actions_remaining',
    'has_reaction': 'reactions_remaining',
}
_TURN_RESOURCE_COUNTERS = {
    ActionCost.ACTION: 'actions_remaining',
    ActionCost.BONUS_ACTION: 'bonus_actions_remaining',
    ActionCost.REACTION: 'reactions_remaining',
}


@dataclass
class Combatant:
    combatant_id: str
    entity_id: str
    character_id: Optional[str] = None
    name: str = ""
    initiative: Optional[float] = None
    initiative_modifier: int = 0
    actions_remaining: int = 1
    bonus_actions_remaining: int = 1
    reactions_remaining: int = 1
    has_movement: bool = True
    movement_remaining: float = 30
    movement_speed: float = 30
    hp: int = 0
    max_hp: int = 0
    temp_hp: int = 0
    armor_class: int = 10
    conditions: list[ActiveCondition] = field(default_factory=list)
    concentration_spell: Optional[str] = None
    is_npc: bool = False
    is_hidden: bool = False
    is_defeated: bool = False
    controlled_by: list[str] = field(default_factory=list)
    ai_enabled: bool = False
    ai_behavior: str = "tactical"
    death_save_successes: int = 0
    death_save_failures: int = 0
    damage_resistances: list[str] = field(default_factory=list)
    damage_vulnerabilities: list[str] = field(default_factory=list)
    damage_immunities: list[str] = field(default_factory=list)
    surprised: bool = False
    # Action-state flags (cleared each turn by CombatEngine.next_turn)
    is_dodging: bool = False
    is_disengaging: bool = False
    # Combat stats
    constitution_modifier: int = 0
    attacks_per_action: int = 1
    attacks_used_this_action: int = 0
    # Spell resources
    spell_slots: dict = field(default_factory=dict)      # {level_str: remaining}
    spell_slots_max: dict = field(default_factory=dict)  # {level_str: max}
    spell_save_dc: int = 0
    spell_attack_bonus: int = 0
    save_modifiers: dict[str, int] = field(default_factory=dict)
    actor_actions: list[dict] = field(default_factory=list)
    reaction_faction: str | None = None

    @property
    def effective_reaction_faction(self) -> str:
        return self.reaction_faction or ('opposition' if self.is_npc else 'party')

    def is_hostile_to(self, other: 'Combatant') -> bool:
        own, theirs = self.effective_reaction_faction, other.effective_reaction_faction
        return own != theirs and 'neutral' not in (own, theirs)

    def is_allied_with(self, other: 'Combatant') -> bool:
        return self.effective_reaction_faction == other.effective_reaction_faction != 'neutral'

    @property
    def has_action(self) -> bool:
        return self.actions_remaining > 0

    @has_action.setter
    def has_action(self, available: bool) -> None:
        self.actions_remaining = max(1, self.actions_remaining) if available else 0

    @property
    def has_bonus_action(self) -> bool:
        return self.bonus_actions_remaining > 0

    @has_bonus_action.setter
    def has_bonus_action(self, available: bool) -> None:
        self.bonus_actions_remaining = max(1, self.bonus_actions_remaining) if available else 0

    @property
    def has_reaction(self) -> bool:
        return self.reactions_remaining > 0

    @has_reaction.setter
    def has_reaction(self, available: bool) -> None:
        self.reactions_remaining = max(1, self.reactions_remaining) if available else 0

    def remaining_turn_resource(self, cost: ActionCost) -> int:
        return getattr(self, _TURN_RESOURCE_COUNTERS[cost])

    def adjust_turn_resource(self, cost: ActionCost, amount: int) -> bool:
        remaining = self.remaining_turn_resource(cost) + amount
        if not is_turn_resource_count(remaining):
            return False
        setattr(self, _TURN_RESOURCE_COUNTERS[cost], remaining)
        return True

    def has_attack_in_progress(self) -> bool:
        return 0 < self.attacks_used_this_action < self.attacks_per_action

    def reset_turn_resources(self, limits: CombatSettings | SessionRules) -> None:
        self.actions_remaining = limits.actions_per_turn
        self.bonus_actions_remaining = limits.bonus_actions_per_turn
        self.reactions_remaining = limits.reactions_per_turn
        self.attacks_used_this_action = 0

    def is_alive(self) -> bool:
        return not self.is_defeated

    def is_conscious(self) -> bool:
        return self.hp > 0

    def is_stable(self) -> bool:
        """Three completed saves persist until the actor takes damage or recovers HP."""
        return self.hp == 0 and self.is_alive() and self.death_save_successes >= 3

    def reset_death_saves(self) -> None:
        self.death_save_successes = 0
        self.death_save_failures = 0

    def can_act(self) -> bool:
        return not any(c.condition_type.value in INCAPACITATING for c in self.conditions)

    def can_take_action(self) -> bool:
        return self.is_alive() and self.is_conscious() and self.can_act()

    def can_move(self) -> bool:
        return self.is_alive() and self.is_conscious() and self.condition_types().isdisjoint(_IMMOBILIZING)

    def can_dodge(self) -> bool:
        return self.movement_speed > 0 and self.can_move() and self.can_act()

    def condition_types(self) -> set[str]:
        return {c.condition_type.value for c in self.conditions}

    def saving_throw_modifier(self, ability: str) -> int:
        name = ability.strip().lower()
        canonical = {
            'str': 'strength', 'dex': 'dexterity', 'con': 'constitution',
            'int': 'intelligence', 'wis': 'wisdom', 'cha': 'charisma',
        }.get(name, name)
        fallback = self.constitution_modifier if canonical == 'constitution' else 0
        return self.save_modifiers.get(canonical, self.save_modifiers.get(canonical[:3], fallback))

    def to_dict(self) -> dict:
        return {
            'combatant_id': self.combatant_id, 'entity_id': self.entity_id,
            'character_id': self.character_id, 'name': self.name,
            'initiative': self.initiative, 'initiative_modifier': self.initiative_modifier,
            'has_action': self.has_action, 'has_bonus_action': self.has_bonus_action,
            'has_reaction': self.has_reaction, 'has_movement': self.has_movement,
            'actions_remaining': self.actions_remaining,
            'bonus_actions_remaining': self.bonus_actions_remaining,
            'reactions_remaining': self.reactions_remaining,
            'movement_remaining': self.movement_remaining, 'movement_speed': self.movement_speed,
            'hp': self.hp, 'max_hp': self.max_hp, 'temp_hp': self.temp_hp,
            'armor_class': self.armor_class,
            'conditions': [c.to_dict() for c in self.conditions],
            'concentration_spell': self.concentration_spell,
            'is_npc': self.is_npc, 'is_hidden': self.is_hidden, 'is_defeated': self.is_defeated,
            'controlled_by': self.controlled_by, 'ai_enabled': self.ai_enabled,
            'ai_behavior': self.ai_behavior,
            'death_save_successes': self.death_save_successes,
            'death_save_failures': self.death_save_failures,
            'damage_resistances': self.damage_resistances,
            'damage_vulnerabilities': self.damage_vulnerabilities,
            'damage_immunities': self.damage_immunities,
            'surprised': self.surprised,
            'is_dodging': self.is_dodging,
            'is_disengaging': self.is_disengaging,
            'constitution_modifier': self.constitution_modifier,
            'attacks_per_action': self.attacks_per_action,
            'attacks_used_this_action': self.attacks_used_this_action,
            'spell_slots': self.spell_slots,
            'spell_slots_max': self.spell_slots_max,
            'spell_save_dc': self.spell_save_dc,
            'spell_attack_bonus': self.spell_attack_bonus,
            'save_modifiers': self.save_modifiers,
            'actor_actions': self.actor_actions,
            **({'reaction_faction': self.reaction_faction} if self.reaction_faction is not None else {}),
        }

    def to_dict_for_player(self, hp_visibility: str) -> dict:
        d = self.to_dict()
        d.pop('reaction_faction', None)
        if self.is_npc:
            if hp_visibility == 'none':
                d.pop('hp')
                d.pop('max_hp')
                d.pop('temp_hp')
            elif hp_visibility == 'descriptor':
                pct = (self.hp / self.max_hp) if self.max_hp else 0
                d['hp_descriptor'] = (
                    'dead' if self.hp <= 0 else
                    'bloodied' if pct <= 0.5 else
                    'wounded' if pct <= 0.75 else
                    'healthy'
                )
                d.pop('hp')
                d.pop('max_hp')
                d.pop('temp_hp')
            if 'hp' not in d:
                d.pop('death_save_successes')
                d.pop('death_save_failures')
            d.pop('ai_enabled')
            d.pop('ai_behavior')
            d.pop('controlled_by')
        return d

    @classmethod
    def from_dict(cls, data: dict) -> 'Combatant':
        values = {k: v for k, v in data.items() if k != 'conditions'}
        for flag, count in _TURN_RESOURCE_FLAGS.items():
            available = values.pop(flag, True)
            values.setdefault(count, int(available is True))
            if not is_turn_resource_count(values[count]):
                raise ValueError(f'Invalid combatant resource count: {count}')
        c = cls(**values)
        if 'actions_remaining' not in data and c.has_attack_in_progress():
            if c.has_action:
                # Legacy encounters charged the action on the final strike.
                c.actions_remaining = 0
            else:
                c.attacks_used_this_action = 0
        c.conditions = [ActiveCondition.from_dict(x) for x in data.get('conditions', [])]
        return c


@dataclass
class CombatAction:
    action_id: str
    combat_id: str
    round_number: int
    turn_index: int
    actor_id: str
    action_type: str
    action_cost: str
    target_ids: list[str] = field(default_factory=list)
    rolls: list[dict] = field(default_factory=list)
    outcome: str = ""
    damage_dealt: int = 0
    healing_done: int = 0
    conditions_applied: list[str] = field(default_factory=list)
    conditions_removed: list[str] = field(default_factory=list)
    state_before: dict = field(default_factory=dict)
    timestamp: float = 0
    is_dm_override: bool = False

    def to_dict(self) -> dict:
        return self.__dict__.copy()

    @classmethod
    def from_dict(cls, data: dict) -> 'CombatAction':
        return cls(**data)


@dataclass
class CombatSettings:
    auto_roll_npc_initiative: bool = True
    auto_sort_initiative: bool = True
    skip_defeated: bool = True
    allow_player_end_turn: bool = True
    show_npc_hp_to_players: str | bool = "descriptor"
    show_npc_ac_to_players: bool = False
    group_initiative: bool = False
    ai_auto_act: bool = False
    death_saves_enabled: bool = True
    critical_hit_rule: str = "double_dice"
    actions_per_turn: int = 1
    bonus_actions_per_turn: int = 1
    reactions_per_turn: int = 1

    def __post_init__(self) -> None:
        for name in TURN_RESOURCE_LIMIT_FIELDS:
            if not is_turn_resource_count(getattr(self, name)):
                raise ValueError(f'Invalid encounter resource limit: {name}')

    def to_dict(self) -> dict:
        return self.__dict__.copy()

    @classmethod
    def from_dict(cls, data: dict) -> 'CombatSettings':
        return cls(**{k: v for k, v in data.items() if k in cls.__dataclass_fields__})


@dataclass
class CombatState:
    combat_id: str
    session_id: str
    table_id: str
    phase: CombatPhase = CombatPhase.INACTIVE
    round_number: int = 0
    current_turn_index: int = 0
    combatants: list[Combatant] = field(default_factory=list)
    action_log: list[CombatAction] = field(default_factory=list)
    started_at: Optional[float] = None
    settings: CombatSettings = field(default_factory=CombatSettings)
    state_hash: str = ""
    state_version: int = 0

    pending_movement: Optional[dict] = None

    def active_combatants(self) -> list[Combatant]:
        if self.settings.skip_defeated:
            return [c for c in self.combatants if not c.is_defeated]
        return self.combatants

    def get_current_combatant(self) -> Optional[Combatant]:
        active = self.active_combatants()
        if not active:
            return None
        return active[self.current_turn_index % len(active)]

    def get_next_combatant(self) -> Optional[Combatant]:
        active = self.active_combatants()
        if not active:
            return None
        return active[(self.current_turn_index + 1) % len(active)]

    def is_combatant_turn(self, combatant_id: str) -> bool:
        current = self.get_current_combatant()
        return current is not None and current.combatant_id == combatant_id

    def compute_hash(self) -> str:
        data = json.dumps({
            'phase': self.phase, 'round': self.round_number,
            'turn': self.current_turn_index,
            'combatants': [c.combatant_id for c in self.combatants],
        }, sort_keys=True)
        return hashlib.md5(data.encode()).hexdigest()[:8]

    def to_dict(self) -> dict:
        return {
            'combat_id': self.combat_id, 'session_id': self.session_id,
            'table_id': self.table_id, 'phase': self.phase.value,
            'round_number': self.round_number, 'current_turn_index': self.current_turn_index,
            'combatants': [c.to_dict() for c in self.combatants],
            'action_log': [a.to_dict() for a in self.action_log[-50:]],  # last 50
            'started_at': self.started_at,
            'settings': self.settings.to_dict(),
            'state_hash': self.compute_hash(),
            'state_version': self.state_version,
            'pending_movement': self.pending_movement,
        }

    def to_dict_for_player(self, rules_hp_vis: str = 'descriptor') -> dict:
        d = self.to_dict()
        d['combatants'] = [c.to_dict_for_player(rules_hp_vis) for c in self.combatants]
        return d

    @classmethod
    def from_dict(cls, data: dict) -> 'CombatState':
        cs = cls(
            combat_id=data['combat_id'], session_id=data['session_id'],
            table_id=data['table_id'], phase=CombatPhase(data.get('phase', 'inactive')),
            round_number=data.get('round_number', 0),
            current_turn_index=data.get('current_turn_index', 0),
            started_at=data.get('started_at'),
            settings=CombatSettings.from_dict(data.get('settings', {})),
            state_hash=data.get('state_hash', ''),
            state_version=int(data.get('state_version', 0)),
            pending_movement=data.get('pending_movement'),
        )
        cs.combatants = [Combatant.from_dict(x) for x in data.get('combatants', [])]
        cs.action_log = [CombatAction.from_dict(x) for x in data.get('action_log', [])]
        return cs
