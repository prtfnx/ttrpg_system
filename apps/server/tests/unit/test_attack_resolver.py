"""Tests for AttackResolver."""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '../..'))

from types import SimpleNamespace
from unittest.mock import patch

import pytest
from core_table.combat import Combatant, CombatState
from core_table.conditions import ActiveCondition, ConditionType
from core_table.dice import DiceRollResult
from core_table.session_rules import SessionRules
from core_table.table import VirtualTable
from service.attack_resolver import AttackResolver
from service.combat_engine import CombatEngine


@pytest.fixture
def rules():
    return SessionRules.defaults('test')


@pytest.fixture
def resolver(rules):
    return AttackResolver(rules)


def make_attacker(**kw) -> Combatant:
    return Combatant(
        combatant_id='att', entity_id='e_att', name='Attacker',
        hp=30, max_hp=30, armor_class=14, movement_speed=30, movement_remaining=30,
        **kw,
    )


def make_target(ac: int = 14, **kw) -> Combatant:
    return Combatant(
        combatant_id='tgt', entity_id='e_tgt', name='Target',
        hp=20, max_hp=20, armor_class=ac, movement_speed=30, movement_remaining=30,
        **kw,
    )


def test_attack_hit_or_miss(resolver):
    attacker = make_attacker()
    target = make_target(ac=10)
    # Pin dice: roll 10 on d20 (total=20 beats AC 10), then roll damage
    with patch('service.attack_resolver.DiceEngine.roll', side_effect=[
        DiceRollResult(total=20, rolls=[10], modifier=10, formula='1d20+10'),
        DiceRollResult(total=6,  rolls=[3],  modifier=3,  formula='1d6+3'),
    ]):
        result = resolver.resolve_attack(attacker=attacker, target=target, attack_bonus=10, damage_formula='1d6+3')
    assert result.hit is True
    assert result.damage_dealt == 6


@pytest.mark.parametrize('advantage', [False, True])
def test_attack_auto_miss_on_selected_natural_one(resolver, advantage):
    with patch('core_table.dice.random.randint', return_value=1):
        result = resolver.resolve_attack(make_attacker(), make_target(ac=1), attack_bonus=100,
                                         damage_formula='1d6', advantage=advantage)
    assert not result.hit and result.is_fumble


@pytest.mark.parametrize('condition', [ConditionType.PARALYZED, ConditionType.UNCONSCIOUS])
@pytest.mark.parametrize('attack_type', ['melee', 'ranged'])
def test_condition_grants_automatic_crit_only_to_a_melee_hit(resolver, condition, attack_type):
    status = ActiveCondition('status', condition, 'dm', 'permanent')
    with patch('core_table.dice.random.randint', side_effect=lambda _low, high: 10 if high == 20 else 3):
        result = resolver.resolve_attack(make_attacker(), make_target(conditions=[status]),
                                         attack_bonus=10, damage_formula='1d6', attack_type=attack_type)
    assert result.hit
    assert result.is_critical is (attack_type == 'melee')
    assert result.damage_dealt == (6 if attack_type == 'melee' else 3)


@pytest.mark.parametrize('attacker_prone,target_prone,attack_type,expected', [
    (False, True, 'melee', 'advantage'),
    (False, True, 'ranged', 'disadvantage'),
    (True, False, 'melee', 'disadvantage'),
    (True, True, 'melee', None),
])
def test_prone_uses_attack_type_and_combines_with_attacker_conditions(resolver, attacker_prone, target_prone,
                                                                      attack_type, expected):
    prone = ActiveCondition('prone', ConditionType.PRONE, 'dm', 'permanent')
    attacker = make_attacker(conditions=[prone] if attacker_prone else [])
    target = make_target(conditions=[prone] if target_prone else [])
    with patch('core_table.dice.random.randint', side_effect=lambda _low, high: 10 if high == 20 else 3):
        result = resolver.resolve_attack(attacker, target, 10, '1d6', attack_type=attack_type)
    assert result.attack_roll is not None
    assert result.attack_roll.advantage == expected


def test_saving_throw_success(resolver):
    target = make_target()
    result = resolver.resolve_saving_throw(combatant=target, ability='dex', dc=1, bonus=100)
    assert result.success


def test_saving_throw_failure(resolver):
    target = make_target()
    result = resolver.resolve_saving_throw(combatant=target, ability='dex', dc=30, bonus=-100)
    assert not result.success


@pytest.mark.parametrize('condition', [
    ConditionType.PARALYZED, ConditionType.PETRIFIED, ConditionType.STUNNED, ConditionType.UNCONSCIOUS,
])
@pytest.mark.parametrize('ability', ['STR', 'strength', 'dex', 'Dexterity'])
def test_condition_automatically_fails_physical_save_without_rolling(resolver, condition, ability):
    target = make_target(conditions=[ActiveCondition('status', condition, 'dm', 'permanent')])
    with patch('core_table.dice.random.randint', side_effect=AssertionError('Unexpected die roll')):
        result = resolver.resolve_saving_throw(target, ability, dc=10, bonus=100)
    assert not result.success
    assert result.roll is None
    assert result.dc == 10


@pytest.mark.parametrize(('condition', 'ability'), [
    (ConditionType.STUNNED, 'wisdom'), (ConditionType.INCAPACITATED, 'strength'),
])
def test_unaffected_saves_still_roll(resolver, condition, ability):
    target = make_target(conditions=[ActiveCondition('status', condition, 'dm', 'permanent')])
    with patch('core_table.dice.random.randint', return_value=10):
        result = resolver.resolve_saving_throw(target, ability, dc=10)
    assert result.success
    assert result.roll is not None and result.roll.total == 10


def test_dodge_applies_disadvantage(resolver):
    """Attacking a dodging target should roll with disadvantage."""
    attacker = make_attacker()
    target = make_target(is_dodging=True)

    with patch('service.attack_resolver.DiceEngine.roll_with_disadvantage') as mock_dis, \
         patch('service.attack_resolver.DiceEngine.roll') as mock_roll:
        mock_dis.return_value = DiceRollResult(formula='2d20kl1', rolls=[10, 5], modifier=0, total=5)
        mock_roll.return_value = DiceRollResult(formula='1d6', rolls=[4], modifier=0, total=4)
        resolver.resolve_attack(attacker, target, attack_bonus=0, damage_formula='1d6')

    mock_dis.assert_called_once()


def test_no_dodge_uses_normal_roll(resolver):
    """A non-dodging target should not trigger disadvantage roll."""
    attacker = make_attacker()
    target = make_target(is_dodging=False)

    with patch('service.attack_resolver.DiceEngine.roll_with_disadvantage') as mock_dis, \
         patch('service.attack_resolver.DiceEngine.roll') as mock_roll:
        mock_roll.return_value = DiceRollResult(formula='1d20', rolls=[15], modifier=0, total=15)
        resolver.resolve_attack(attacker, target, attack_bonus=0, damage_formula='1d6')

    mock_dis.assert_not_called()


@pytest.mark.parametrize(('ability', 'speed', 'condition', 'advantage'), [
    ('dexterity', 30, None, True),
    ('DEX', 30, None, True),
    ('wisdom', 30, None, False),
    ('dexterity', 0, None, False),
    ('dexterity', 30, ConditionType.GRAPPLED, False),
    ('dexterity', 30, ConditionType.INCAPACITATED, False),
])
def test_dodge_gives_advantage_to_eligible_dexterity_saves(resolver, ability, speed, condition, advantage):
    target = make_target(is_dodging=True)
    target.movement_speed = speed
    target.movement_remaining = 0
    if condition is not None:
        target.conditions.append(ActiveCondition('condition', condition, 'test', 'permanent'))

    with patch('core_table.dice.random.randint', side_effect=[5, 15]):
        result = resolver.resolve_saving_throw(target, ability, 12)

    assert result.success is advantage
    assert result.roll is not None
    assert result.roll.advantage == ('advantage' if advantage else None)


@pytest.mark.parametrize(('blinded', 'invisible'), [(True, False), (False, True)])
def test_dodge_attack_penalty_requires_seeing_the_attacker(resolver, blinded, invisible):
    attacker = make_attacker(conditions=[
        ActiveCondition('invisible', ConditionType.INVISIBLE, 'test', 'permanent'),
    ] if invisible else [])
    target = make_target(is_dodging=True, conditions=[
        ActiveCondition('blinded', ConditionType.BLINDED, 'test', 'permanent'),
    ] if blinded else [])

    with patch('core_table.dice.random.randint', side_effect=lambda _low, high: min(10, high)):
        result = resolver.resolve_attack(attacker, target, attack_bonus=0, damage_formula='4')

    assert result.attack_roll is not None
    assert result.attack_roll.advantage == ('advantage' if invisible else None)


def test_dodge_attack_penalty_uses_the_defenders_directional_sightline(resolver):
    attacker, target = make_attacker(), make_target(is_dodging=True)
    table = VirtualTable('Dodge sight', 500, 500)
    for combatant, x in [(attacker, 100), (target, 200)]:
        table.add_entity({'sprite_id': combatant.entity_id, 'position': [x, 100], 'layer': 'tokens'})
    table.walls['one-way'] = SimpleNamespace(blocks_sight=True, is_door=False, direction='left',
                                             x1=150, y1=0, x2=150, y2=200)

    with patch('core_table.dice.random.randint', side_effect=lambda _low, high: min(10, high)):
        blocked = resolver.resolve_attack(attacker, target, 0, '4', table=table)
        table.walls.clear()
        visible = resolver.resolve_attack(attacker, target, 0, '4', table=table)

    assert blocked.attack_roll is not None and blocked.attack_roll.advantage is None
    assert visible.attack_roll is not None and visible.attack_roll.advantage == 'disadvantage'


@pytest.mark.parametrize('lost_to', ['grappled', 'incapacitated', 'damage', 'hp_override'])
def test_dodge_stays_ended_after_recovering_mobility(monkeypatch, lost_to):
    monkeypatch.setattr(CombatEngine, '_active', {})
    state = CombatEngine.start_combat('dodge', 'table', [], combatants=[{'entity_id': 'actor', 'hp': 10, 'max_hp': 10}])
    actor = state.combatants[0]
    cid = actor.combatant_id
    CombatEngine.execute_utility('dodge', cid, 'dodge')
    assert actor.is_dodging

    if lost_to in {'grappled', 'incapacitated'}:
        CombatEngine.add_condition('dodge', cid, lost_to)
        CombatEngine.remove_condition('dodge', cid, lost_to)
    elif lost_to == 'damage':
        CombatEngine.apply_damage('dodge', cid, 10)
        CombatEngine.apply_healing('dodge', cid, 10)
    else:
        CombatEngine.dm_set_hp('dodge', cid, 0)
        CombatEngine.dm_set_hp('dodge', cid, 10)

    assert actor.can_dodge() and not actor.is_dodging


@pytest.mark.parametrize('attacker_faction,nearby_is_npc,nearby_faction,threat', [
    (None, True, None, True),
    (None, True, 'party', False),
    (None, False, 'rivals', True),
    (None, True, 'neutral', False),
    ('neutral', True, None, False),
])
def test_ranged_disadvantage_respects_encounter_factions(
    resolver, attacker_faction, nearby_is_npc, nearby_faction, threat,
):
    table = VirtualTable('Fight', 500, 500)
    attacker = make_attacker(reaction_faction=attacker_faction)
    defender = make_target(is_npc=True)
    nearby = Combatant('nearby', 'e_nearby', is_npc=nearby_is_npc,
                        reaction_faction=nearby_faction, hp=10, max_hp=10)
    for actor, x in ((attacker, 25), (defender, 225), (nearby, 65)):
        table.add_entity({'sprite_id': actor.entity_id, 'layer': 'tokens', 'position': [x, 25]})
    combat = CombatState('fight', 'session', str(table.table_id), combatants=[attacker, defender, nearby])
    with patch('core_table.dice.random.randint', side_effect=lambda _low, high: min(10, high)):
        result = resolver.resolve_attack(attacker, defender, 10, '1d6', attack_type='ranged',
                                         table=table, combat=combat)
    assert result.attack_roll is not None
    assert result.attack_roll.advantage == ('disadvantage' if threat else None)


def test_natural_twenty_increases_ordinary_damage(resolver):
    rolls = iter([20, 2, 5])
    with patch('core_table.dice.random.randint', side_effect=lambda *_args: next(rolls)):
        result = resolver.resolve_attack(make_attacker(), make_target(), 0, '1d6+3')
    assert result.is_critical
    assert result.damage_dealt == 10
    assert result.damage_roll.rolls == [2, 5]
