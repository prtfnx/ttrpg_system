"""Tests for concentration auto-break mechanic."""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '../..'))

from unittest.mock import patch

import pytest
from core_table.dice import DiceRollResult
from service.combat_engine import CombatEngine


@pytest.fixture(autouse=True)
def clean():
    CombatEngine._active.clear()
    yield
    CombatEngine._active.clear()


def _concentrating(session='s', hp=20, spell='Bless'):
    state = CombatEngine.start_combat(session, 't', ['e'])
    c = state.combatants[0]
    c.hp = hp
    c.max_hp = hp
    c.concentration_spell = spell
    return state, c.combatant_id


def test_concentration_save_triggered_on_damage():
    _, cid = _concentrating()
    with patch('service.combat_engine.DiceEngine.roll') as mock:
        # A roll of 12 passes the minimum DC of 10.
        mock.return_value = DiceRollResult(total=12, rolls=[12], modifier=0, formula='1d20')
        result = CombatEngine.apply_damage('s', cid, 10)
    # concentration_broken should not be in result if save passed
    assert 'concentration_broken' not in result


def test_concentration_breaks_on_failed_save():
    _, cid = _concentrating()
    with patch('service.combat_engine.DiceEngine.roll') as mock:
        # A roll of 3 fails the minimum DC of 10.
        mock.return_value = DiceRollResult(total=3, rolls=[3], modifier=0, formula='1d20')
        result = CombatEngine.apply_damage('s', cid, 10)
    assert result.get('concentration_broken') == 'Bless'
    state = CombatEngine.get_state('s')
    assert state is not None
    assert state.combatants[0].concentration_spell is None


def test_concentration_maintained_on_pass():
    _, cid = _concentrating()
    with patch('service.combat_engine.DiceEngine.roll') as mock:
        mock.return_value = DiceRollResult(total=20, rolls=[20], modifier=0, formula='1d20')
        result = CombatEngine.apply_damage('s', cid, 4)
    assert 'concentration_broken' not in result
    state = CombatEngine.get_state('s')
    assert state is not None
    assert state.combatants[0].concentration_spell == 'Bless'


def test_concentration_dc_minimum_10():
    _, cid = _concentrating()
    # 1 damage → dc should be max(10, 1//2=0) = 10
    with patch('service.combat_engine.DiceEngine.roll') as mock:
        mock.return_value = DiceRollResult(total=9, rolls=[9], modifier=0, formula='1d20')
        result = CombatEngine.apply_damage('s', cid, 1)
    # Roll 9 < dc 10 → breaks
    assert result.get('concentration_broken') == 'Bless'


def test_no_concentration_no_check():
    state = CombatEngine.start_combat('s', 't', ['e'])
    state.combatants[0].hp = 20
    state.combatants[0].max_hp = 20
    cid = state.combatants[0].combatant_id
    result = CombatEngine.apply_damage('s', cid, 5)
    assert 'concentration_broken' not in result
    assert 'concentration_saved' not in result


def test_concentration_save_includes_con_modifier():
    """Con save adds constitution_modifier to the d20 roll."""
    state = CombatEngine.start_combat('cm', 't', ['e'])
    c = state.combatants[0]
    c.hp = 20
    c.max_hp = 20
    c.concentration_spell = 'Bless'
    c.constitution_modifier = 3  # +3 bonus

    with patch('service.combat_engine.DiceEngine.roll') as mock:
        # raw 6 + 3 = 9 < dc 10 → still breaks (dc from 1 dmg → max(10, 0) = 10)
        mock.return_value = DiceRollResult(total=6, rolls=[6], modifier=0, formula='1d20')
        result = CombatEngine.apply_damage('cm', c.combatant_id, 1)

    assert result['concentration_roll']['modifier'] == 3
    assert result['concentration_roll']['total'] == 9  # 6 + 3
    assert result.get('concentration_broken') == 'Bless'


def test_constitution_modifier_can_save_concentration():
    """A high Con modifier turns a low roll into a successful save."""
    state = CombatEngine.start_combat('cm2', 't', ['e'])
    c = state.combatants[0]
    c.hp = 20
    c.max_hp = 20
    c.concentration_spell = 'Bless'
    c.constitution_modifier = 5  # +5 bonus

    with patch('service.combat_engine.DiceEngine.roll') as mock:
        # raw 5 + 5 = 10 >= dc 10 → saves (just barely)
        mock.return_value = DiceRollResult(total=5, rolls=[5], modifier=0, formula='1d20')
        result = CombatEngine.apply_damage('cm2', c.combatant_id, 1)

    assert 'concentration_broken' not in result
    assert result.get('concentration_saved') == 'Bless'


def test_concentration_saved_key_present_on_success():
    _, cid = _concentrating(session='cs')
    with patch('service.combat_engine.DiceEngine.roll') as mock:
        mock.return_value = DiceRollResult(total=20, rolls=[20], modifier=0, formula='1d20')
        result = CombatEngine.apply_damage('cs', cid, 10)
    assert result.get('concentration_saved') == 'Bless'
    assert 'concentration_broken' not in result


def test_concentration_roll_metadata_returned():
    _, cid = _concentrating(session='cr')
    with patch('service.combat_engine.DiceEngine.roll') as mock:
        mock.return_value = DiceRollResult(total=8, rolls=[8], modifier=0, formula='1d20')
        result = CombatEngine.apply_damage('cr', cid, 12)
    assert 'concentration_roll' in result
    roll = result['concentration_roll']
    assert roll['dc'] == 10
    assert roll['raw'] == 8
    assert roll['total'] == 8  # modifier=0 by default


@pytest.mark.parametrize(('damage', 'temp_hp', 'resistant', 'expected_dc', 'expected_hp'), [
    (31, 35, False, 15, 50),
    (31, 10, False, 15, 29),
    (50, 10, True, 12, 35),
])
def test_concentration_dc_counts_damage_absorbed_by_temporary_hp(damage, temp_hp, resistant, expected_dc, expected_hp):
    state, cid = _concentrating(hp=50)
    actor = state.combatants[0]
    actor.temp_hp = temp_hp
    if resistant:
        actor.damage_resistances = ['fire']

    with patch('service.combat_engine.DiceEngine.roll') as roll:
        roll.return_value = DiceRollResult(total=expected_dc, rolls=[expected_dc], modifier=0, formula='1d20')
        result = CombatEngine.apply_damage('s', cid, damage, 'fire')

    assert result['concentration_roll']['dc'] == expected_dc
    assert result['concentration_saved'] == 'Bless'
    assert actor.hp == expected_hp


@pytest.mark.parametrize('trait,amount', [('damage_immunities', 10), ('damage_resistances', 1)])
def test_zero_damage_does_not_trigger_a_concentration_save(trait, amount):
    state, cid = _concentrating()
    actor = state.combatants[0]
    setattr(actor, trait, ['fire'])

    with patch('service.combat_engine.DiceEngine.roll') as roll:
        result = CombatEngine.apply_damage('s', cid, amount, 'fire')

    roll.assert_not_called()
    assert result['damage_dealt'] == 0 and actor.concentration_spell == 'Bless'


@pytest.mark.parametrize(('modifiers', 'expected_bonus'), [
    ({'constitution': 0, 'con': 4}, 0), ({'con': 4}, 4), ({'constitution': 5}, 5), ({}, 2),
])
def test_stored_constitution_save_overrides_raw_ability_modifier(modifiers, expected_bonus):
    state, cid = _concentrating()
    actor = state.combatants[0]
    actor.constitution_modifier = 2
    actor.save_modifiers = modifiers

    with patch('service.combat_engine.DiceEngine.roll') as roll:
        roll.return_value = DiceRollResult(total=8, rolls=[8], modifier=0, formula='1d20')
        result = CombatEngine.apply_damage('s', cid, 3)

    assert result['concentration_roll']['modifier'] == expected_bonus
    assert ('concentration_saved' in result) is (8 + expected_bonus >= 10)


@pytest.mark.parametrize('is_npc', [False, True])
def test_reaching_zero_hp_breaks_concentration_without_a_roll(is_npc):
    state, cid = _concentrating(hp=5)
    actor = state.combatants[0]
    actor.is_npc = is_npc

    with patch('service.combat_engine.DiceEngine.roll') as roll:
        result = CombatEngine.apply_damage('s', cid, 5)

    roll.assert_not_called()
    assert result['concentration_broken'] == 'Bless'
    assert actor.concentration_spell is None and actor.is_defeated is is_npc


@pytest.mark.parametrize(('condition', 'breaks'), [('prone', False), ('stunned', True), ('incapacitated', True)])
def test_applying_a_condition_updates_concentration(condition, breaks):
    state, cid = _concentrating()

    result = CombatEngine.add_condition('s', cid, condition, duration=1)

    assert result.get('concentration_broken') == ('Bless' if breaks else None)
    assert state.combatants[0].concentration_spell == (None if breaks else 'Bless')


def test_dm_set_hp_to_zero_ends_concentration():
    state, cid = _concentrating()
    assert CombatEngine.dm_set_hp('s', cid, 0)
    assert state.combatants[0].concentration_spell is None
