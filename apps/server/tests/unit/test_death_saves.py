"""Tests for death saving throws in CombatEngine."""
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


def _downed(session='s', entity='e1', max_hp=10):
    state = CombatEngine.start_combat(session, 't', [entity])
    c = state.combatants[0]
    c.max_hp = max_hp
    c.hp = 0
    return state, c.combatant_id


def test_dst_triggered_on_downed_combatant():
    _, cid = _downed()
    result = CombatEngine.roll_death_save('s', cid)
    assert result is not None
    assert 'result' in result


def test_dst_not_triggered_when_above_zero_hp():
    state = CombatEngine.start_combat('s', 't', ['e'])
    state.combatants[0].hp = 5
    cid = state.combatants[0].combatant_id
    result = CombatEngine.roll_death_save('s', cid)
    assert result is None


def test_dst_3_successes_stabilize():
    _, cid = _downed()
    with patch('service.combat_engine.DiceEngine.roll') as mock:
        mock.return_value = DiceRollResult(total=15, rolls=[15], modifier=0, formula='1d20')
        CombatEngine.roll_death_save('s', cid)
        CombatEngine.roll_death_save('s', cid)
        result = CombatEngine.roll_death_save('s', cid)
    assert result is not None
    assert result['result'] == 'stable'
    state = CombatEngine.get_state('s')
    assert state is not None
    c = state.combatants[0]
    assert c.hp == 0 and not c.is_defeated
    assert c.death_save_successes == 3
    assert c.death_save_failures == 0
    assert c.is_stable()
    with patch('service.combat_engine.DiceEngine.roll') as roll:
        assert CombatEngine.roll_death_save('s', cid) is None
        roll.assert_not_called()


@pytest.mark.parametrize('amount,temp_hp,immune,breaks_stability', [
    (0, 0, False, False),
    (2, 0, True, False),
    (2, 2, False, False),
    (2, 1, False, True),
])
def test_stability_only_breaks_on_damage_after_immunity_and_absorption(amount, temp_hp, immune, breaks_stability):
    state, cid = _downed()
    actor = state.combatants[0]
    actor.death_save_successes = 3
    actor.temp_hp = temp_hp
    actor.damage_immunities = ['fire'] if immune else []

    CombatEngine.apply_damage('s', cid, amount, 'fire')

    assert actor.hp == 0 and not actor.is_defeated
    assert actor.death_save_successes == (0 if breaks_stability else 3)
    assert actor.is_stable() is not breaks_stability
    if breaks_stability:
        with patch('service.combat_engine.DiceEngine.roll',
                   return_value=DiceRollResult(total=15, rolls=[15], modifier=0, formula='1d20')):
            result = CombatEngine.roll_death_save('s', cid)
        assert result is not None and result['successes'] == 1


def test_zero_healing_preserves_stability_and_turn():
    state, cid = _downed()
    actor = state.combatants[0]
    actor.death_save_successes = 3

    assert CombatEngine.apply_healing('s', cid, 0)['new_hp'] == 0

    assert actor.is_stable() and not actor.is_defeated
    assert state.get_current_combatant() is actor


@pytest.mark.parametrize('restore_hp', ['healing', 'dm_override'])
def test_recovered_hp_resets_death_save_progress_for_next_knockout(restore_hp):
    state, cid = _downed()
    actor = state.combatants[0]
    actor.death_save_successes = 3
    if restore_hp == 'healing':
        CombatEngine.apply_healing('s', cid, 5)
    else:
        assert CombatEngine.dm_set_hp('s', cid, 5)

    assert actor.hp == 5 and not actor.is_stable()
    assert actor.death_save_successes == actor.death_save_failures == 0
    CombatEngine.apply_damage('s', cid, 5)
    assert actor.hp == 0 and not actor.is_stable() and not actor.is_defeated


def test_dst_3_failures_kill():
    _, cid = _downed()
    with patch('service.combat_engine.DiceEngine.roll') as mock:
        mock.return_value = DiceRollResult(total=5, rolls=[5], modifier=0, formula='1d20')
        CombatEngine.roll_death_save('s', cid)
        CombatEngine.roll_death_save('s', cid)
        result = CombatEngine.roll_death_save('s', cid)
    assert result is not None
    assert result['result'] == 'dead'
    state = CombatEngine.get_state('s')
    assert state is not None
    assert state.combatants[0].is_defeated


def test_defeated_combatant_cannot_roll_another_death_save():
    state, cid = _downed()
    actor = state.combatants[0]
    actor.is_defeated = True
    actor.death_save_failures = 3
    with patch('service.combat_engine.DiceEngine.roll') as roll:
        roll.return_value.total = 20
        assert CombatEngine.roll_death_save('s', cid) is None
        roll.assert_not_called()
    assert actor.hp == 0 and actor.is_defeated
    assert actor.death_save_failures == 3


def test_dst_nat20_heals_to_1hp():
    _, cid = _downed()
    with patch('service.combat_engine.DiceEngine.roll') as mock:
        mock.return_value = DiceRollResult(total=20, rolls=[20], modifier=0, formula='1d20')
        result = CombatEngine.roll_death_save('s', cid)
    assert result is not None
    assert result['result'] == 'stabilized'
    state = CombatEngine.get_state('s')
    assert state is not None
    assert state.combatants[0].hp == 1
    assert not state.combatants[0].is_stable()


def test_dst_nat1_counts_as_two_failures():
    _, cid = _downed()
    with patch('service.combat_engine.DiceEngine.roll') as mock:
        mock.return_value = DiceRollResult(total=1, rolls=[1], modifier=0, formula='1d20')
        CombatEngine.roll_death_save('s', cid)
    state = CombatEngine.get_state('s')
    assert state is not None
    assert state.combatants[0].death_save_failures == 2


def test_dst_disabled_by_session_rules():
    state = CombatEngine.start_combat('s', 't', ['e'])
    state.settings.death_saves_enabled = False
    state.combatants[0].hp = 0
    cid = state.combatants[0].combatant_id
    result = CombatEngine.roll_death_save('s', cid)
    assert result is None
