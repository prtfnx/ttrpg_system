"""Resolve action references and validate geometry before spending combat resources."""

import math
from dataclasses import replace

from core_table.combat import ActionCost
from core_table.session_rules import SessionRules
from pydantic import ValidationError
from service.attack_resolver import AttackResolver
from service.combat_actions import CombatActionDefinition, find_combat_action
from service.combat_geometry import combat_token_position, feet_per_pixel, has_clear_sight
from utils.roles import is_dm

DAMAGE_MECHANICS = frozenset({
    'attack_bonus', 'damage_formula', 'damage_type', 'attack_type',
    'save_ability', 'save_dc', 'requires_attack_roll', 'is_concentration', 'save_half',
})
MECHANICAL_FIELDS = DAMAGE_MECHANICS | {'range_ft', 'spell_name', 'spell_level', 'effect', 'healing_formula'}


class ActionCommandRejected(ValueError):
    pass


def resolve_definition(command, actor, role):
    kind = 'spell' if command.type.value == 'cast_spell' else 'attack'
    if command.action_id:
        if command.manual or MECHANICAL_FIELDS.intersection(command.model_fields_set):
            raise ActionCommandRejected('Action mechanics are resolved by the server')
        action = find_combat_action(actor, command.action_id)
        if action is None or action.kind != kind:
            raise ActionCommandRejected('Executable action reference is unavailable')
        return action
    if not command.manual or not is_dm(role):
        raise ActionCommandRejected('Choose a supported action; manual resolution requires a DM')
    effect = command.effect or ('attack_roll' if kind == 'attack' or command.requires_attack_roll
                                else 'saving_throw' if command.save_ability else None)
    if effect is None:
        raise ActionCommandRejected('Manual spells require an explicit supported effect')
    if effect == 'saving_throw' and command.save_dc <= 0:
        raise ActionCommandRejected('Saving throws require a positive difficulty class')
    try:
        definition = {
            'name': command.spell_name or 'Manual attack', 'kind': kind, 'effect': effect,
            'range_ft': command.range_ft, 'spell_level': command.spell_level if kind == 'spell' else 0,
            'max_targets': 20 if kind == 'spell' else 1, 'healing_formula': command.healing_formula,
        }
        if effect == 'healing':
            if DAMAGE_MECHANICS.intersection(command.model_fields_set):
                raise ActionCommandRejected('Manual healing requires only healing mechanics')
        else:
            definition.update(
                damage_formula=command.damage_formula, damage_type=command.damage_type,
                attack_bonus=command.attack_bonus, attack_type=command.attack_type,
                save_ability=command.save_ability or None, save_dc=command.save_dc,
                save_half=command.save_half if effect == 'saving_throw' else False,
                is_concentration=command.is_concentration,
            )
        return CombatActionDefinition.model_validate(definition)
    except ValidationError as exc:
        raise ActionCommandRejected('Manual action mechanics are invalid') from exc


def validate_targets(actor, targets, table, action, role, *, enforce_range=True, enforce_cover=False):
    if table is None:
        raise ActionCommandRejected('Encounter table is unavailable')
    if not 1 <= len(targets) <= action.max_targets:
        raise ActionCommandRejected('Action target count is invalid')
    if len({target.combatant_id for target in targets}) != len(targets):
        raise ActionCommandRejected('Action targets must be distinct')
    try:
        scale = feet_per_pixel(table)
    except ValueError as exc:
        raise ActionCommandRejected(str(exc)) from exc
    start = combat_token_position(table, actor.entity_id)
    if start is None:
        raise ActionCommandRejected('Combat token geometry is unavailable')
    for target in targets:
        if target.is_defeated or target.is_hidden and not is_dm(role):
            raise ActionCommandRejected('Target is unavailable')
        end = combat_token_position(table, target.entity_id)
        if end is None:
            raise ActionCommandRejected('Combat token geometry is unavailable')
        if enforce_range and math.dist(start, end) * scale > action.range_ft + 1e-6:
            raise ActionCommandRejected('Target is outside the action range')
        if actor is target and action.effect == 'healing':
            continue
        if not has_clear_sight(table, start, end, actor.entity_id):
            raise ActionCommandRejected('Action line of sight is blocked')
        if enforce_cover and AttackResolver.resolve_cover(start, end, table) == 'full':
            raise ActionCommandRejected('Target has full cover')


def apply_combat_action(service, command, context, state, actor_id):
    opportunity = command.type.value == 'resolve_opportunity_attack'
    if opportunity and not command.use_reaction:
        return {'resolved': True, 'passed': True, 'attacker': actor_id, 'target': command.target_id}
    if opportunity and not is_dm(context.role) and not context.reaction_authorized:
        return {'error': 'Opportunity attack timing requires DM manual resolution'}
    spell = command.type.value == 'cast_spell'
    if not spell and not command.target_id:
        return {'error': 'target_id required'}
    identifiers = command.target_ids if spell else [command.target_id]
    actor = service._get_combatant(state, actor_id)
    targets = []
    for identifier in identifiers:
        target_id = service._resolve_combatant_id(state, identifier)
        if target_id is None:
            return {'error': 'target_id not found'}
        targets.append(service._get_combatant(state, target_id))
    if actor is None or not actor.can_take_action():
        return {'error': 'Combatant cannot act'}
    rules = replace(context.session_rules or SessionRules.defaults(context.session_code),
                    critical_hit_rule=state.settings.critical_hit_rule)
    try:
        if command.table_id is not None and command.table_id != state.table_id:
            raise ActionCommandRejected('Actions must use the encounter table')
        action = resolve_definition(command, actor, context.role)
        table = context.table_lookup(state.table_id)
        validate_targets(actor, targets, table, action, context.role,
                         enforce_range=opportunity or rules.enforce_range is not False,
                         enforce_cover=rules.enforce_cover is not False)
        if opportunity and (action.attack_type != 'melee' or action.action_cost != 'action'):
            raise ActionCommandRejected('Opportunity attacks require a melee attack that uses an action')
    except ActionCommandRejected as exc:
        return {'error': str(exc)}
    action_cost = ActionCost(action.action_cost)
    if spell:
        return service._engine.execute_spell(
            context.session_code, caster_id=actor_id, spell_name=action.name, spell_level=action.spell_level,
            target_ids=[target.combatant_id for target in targets], damage_formula=action.damage_formula or '',
            save_ability=action.save_ability or '', save_dc=action.save_dc,
            damage_type=action.damage_type or 'bludgeoning', healing_formula=action.healing_formula,
            requires_attack_roll=action.effect == 'attack_roll', attack_bonus=action.attack_bonus,
            is_concentration=action.is_concentration, effect=action.effect, save_half=action.save_half, table=table,
            attack_type=action.attack_type, rules=rules, action_cost=action_cost,
        )
    assert action.damage_formula is not None and action.damage_type is not None
    if not opportunity:
        return service._engine.execute_attack(
            context.session_code, attacker_id=actor_id, target_id=targets[0].combatant_id,
            attack_bonus=action.attack_bonus, damage_formula=action.damage_formula, damage_type=action.damage_type,
            attack_type=action.attack_type, weapon_range_ft=action.range_ft, table=table, rules=rules,
            action_cost=action_cost,
        )
    if not actor.adjust_turn_resource(ActionCost.REACTION, -1):
        return {'error': 'Reaction already used'}
    resolver = AttackResolver(rules)
    result = resolver.resolve_attack(actor, targets[0], action.attack_bonus, action.damage_formula,
                                     action.damage_type, combat=state, table=table)
    payload = {'hit': result.hit, 'damage': 0, 'damage_roll': result.damage_dealt, 'attacker': actor_id,
               'target': targets[0].combatant_id, 'reason': result.reason}
    if result.hit:
        damage_result = service._engine.apply_damage(
            context.session_code, targets[0].combatant_id, result.damage_dealt, action.damage_type,
        )
        payload.update(damage=damage_result.get('damage_dealt', 0), damage_result=damage_result)
    return payload
