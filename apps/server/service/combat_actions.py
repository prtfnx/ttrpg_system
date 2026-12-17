"""Explicit executable definitions drawn only from the encounter's saved actors."""

from hashlib import sha256
from typing import Literal

from core_table.combat import Combatant
from core_table.dice import validate_dice_formula
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator

DamageType = Literal[
    'acid', 'bludgeoning', 'cold', 'fire', 'force', 'lightning', 'necrotic',
    'piercing', 'poison', 'psychic', 'radiant', 'slashing', 'thunder',
]
Ability = Literal['strength', 'dexterity', 'constitution', 'intelligence', 'wisdom', 'charisma']
ActionEffect = Literal['attack_roll', 'saving_throw', 'automatic', 'healing']


class CombatActionDefinition(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, frozen=True, allow_inf_nan=False)

    schema_version: Literal[1] = 1
    name: str = Field(min_length=1, max_length=120)
    kind: Literal['attack', 'spell']
    effect: ActionEffect
    damage_formula: str | None = Field(default=None, min_length=1, max_length=200)
    damage_type: DamageType | None = None
    range_ft: float = Field(gt=0, le=100_000)
    attack_type: Literal['melee', 'ranged'] = 'melee'
    attack_bonus: int = Field(default=0, ge=-100, le=100)
    spell_level: int = Field(default=0, ge=0, le=9)
    save_ability: Ability | None = None
    save_dc: int = Field(default=0, ge=0, le=100)
    save_half: bool = False
    is_concentration: bool = False
    max_targets: int = Field(default=1, ge=1, le=20)
    action_cost: Literal['action', 'bonus_action'] = 'action'
    healing_formula: str | None = Field(default=None, min_length=1, max_length=200)

    @field_validator('damage_formula', 'healing_formula')
    @classmethod
    def valid_dice(cls, value: str | None) -> str | None:
        if value is not None:
            validate_dice_formula(value)
        return value

    @field_validator('name')
    @classmethod
    def valid_name(cls, value: str) -> str:
        if not value.strip():
            raise ValueError('Action name must not be blank')
        return value.strip()

    @model_validator(mode='after')
    def consistent_effect(self):
        if self.effect == 'healing':
            if (self.kind != 'spell' or self.healing_formula is None or self.damage_formula is not None
                    or self.damage_type is not None or self.attack_bonus or self.save_dc or self.is_concentration):
                raise ValueError('Healing requires a spell with a healing formula and no damage or concentration')
        elif self.healing_formula is not None or self.damage_formula is None or self.damage_type is None:
            raise ValueError('Damage effects require a damage formula and type')
        if self.kind == 'attack' and (
            self.effect != 'attack_roll' or self.spell_level or self.max_targets != 1
            or self.is_concentration or self.save_ability is not None or self.save_half
        ):
            raise ValueError('Weapon attacks require one attack-roll target')
        if self.effect == 'saving_throw' and self.save_ability is None:
            raise ValueError('Saving-throw effects require an ability')
        if self.effect != 'saving_throw' and (self.save_ability is not None or self.save_half):
            raise ValueError('Save settings require a saving-throw effect')
        return self

    @property
    def action_id(self) -> str:
        # Include resolved actor spell statistics; a reference cannot silently
        # change mechanics when its source changes.
        # Preserve the identity of saved plans for ordinary actions.
        excluded = set()
        if self.action_cost == 'action':
            excluded.add('action_cost')
        if self.healing_formula is None:
            excluded.add('healing_formula')
        return 'action_' + sha256(self.model_dump_json(exclude=excluded).encode()).hexdigest()[:24]

    def to_public(self) -> dict:
        excluded = {'healing_formula'} if self.healing_formula is None else None
        return {'action_id': self.action_id, **self.model_dump(mode='json', exclude=excluded)}


def available_combat_actions(actor: Combatant) -> list[CombatActionDefinition]:
    definitions: dict[str, CombatActionDefinition] = {}
    for raw in getattr(actor, 'actor_actions', [])[:64]:
        if not isinstance(raw, dict):
            continue
        structured = raw.get('combat')
        if not isinstance(structured, dict):
            # Descriptive compendium text is not executable rules metadata.
            continue
        try:
            action = CombatActionDefinition.model_validate({**structured, 'name': raw.get('name'),
                                                            'action_cost': raw.get('action_cost', 'action')})
            if action.kind == 'spell' and action.effect != 'healing':
                # The encounter's actor, never client input, owns spell bonuses.
                resolved = action.model_dump()
                resolved['attack_bonus'] = actor.spell_attack_bonus
                resolved['save_dc'] = actor.spell_save_dc if action.effect == 'saving_throw' else 0
                action = CombatActionDefinition.model_validate(resolved)
                if action.effect == 'saving_throw' and action.save_dc <= 0:
                    continue
        except (ValidationError, ValueError, TypeError):
            continue
        definitions[action.action_id] = action
    return list(definitions.values())


def find_combat_action(actor: Combatant, action_id: str) -> CombatActionDefinition | None:
    return next((action for action in available_combat_actions(actor) if action.action_id == action_id), None)
