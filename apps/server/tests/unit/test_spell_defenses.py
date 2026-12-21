import pytest
from core_table.combat import Combatant, CombatPhase, CombatState
from core_table.conditions import ActiveCondition, ConditionType
from core_table.session_rules import SessionRules
from core_table.table import CoverZone, VirtualTable
from service.attack_resolver import AttackResolver
from service.combat_engine import CombatEngine


@pytest.mark.parametrize(('stored', 'requested'), [
    ('dexterity', 'DEX'), ('dex', 'dexterity'),
    ('strength', 'str'), ('constitution', 'con'),
    ('intelligence', 'int'), ('wisdom', 'wis'), ('charisma', 'cha'),
])
def test_saving_throw_uses_canonical_ability_modifier(monkeypatch, stored, requested):
    monkeypatch.setattr('core_table.dice.random.randint', lambda _low, _high: 10)
    target = Combatant(combatant_id='target', entity_id='target', name='Target',
                       save_modifiers={stored: 5})
    result = AttackResolver(SessionRules.defaults('test')).resolve_saving_throw(target, requested, 15)
    assert result.success
    assert result.roll is not None
    assert result.roll.total == 15


@pytest.mark.parametrize('bonus', [0, -3])
def test_explicit_save_bonus_overrides_canonical_modifier(monkeypatch, bonus):
    monkeypatch.setattr('core_table.dice.random.randint', lambda _low, _high: 10)
    target = Combatant(combatant_id='target', entity_id='target', name='Target',
                       save_modifiers={'dexterity': 20})
    result = AttackResolver(SessionRules.defaults('test')).resolve_saving_throw(target, 'dex', 15, bonus)
    assert not result.success
    assert result.roll is not None
    assert result.roll.total == 10 + bonus


@pytest.mark.parametrize('attack_roll', [False, True], ids=['saving-throw', 'attack-roll'])
@pytest.mark.parametrize(('trait', 'damage'), [
    (None, 8), ('damage_resistances', 4), ('damage_immunities', 0), ('damage_vulnerabilities', 16),
])
def test_spell_damage_applies_the_targets_typed_defenses(monkeypatch, attack_roll, trait, damage):
    monkeypatch.setattr('core_table.dice.random.randint', lambda _low, high: min(high, 10))
    caster = Combatant(combatant_id='caster', entity_id='caster', name='Caster', spell_slots={1: 2})
    target = Combatant(combatant_id='target', entity_id='target', name='Target', hp=40, max_hp=40,
                       armor_class=5)
    if trait:
        setattr(target, trait, ['fire'])
    state = CombatState(combat_id='spell-defenses', session_id='spell-defenses', table_id='table',
                        phase=CombatPhase.ACTIVE, combatants=[caster, target])
    monkeypatch.setitem(CombatEngine._active, 'spell-defenses', state)

    result = CombatEngine.execute_spell(
        'spell-defenses', 'caster', 'Test fire spell', 1, ['target'], damage_formula='1d8',
        save_ability='dex', save_dc=99, damage_type='fire', requires_attack_roll=attack_roll,
    )

    assert 'error' not in result
    assert target.hp == 40 - damage
    assert result['damage_results'][0]['damage_before_defenses'] == 8
    assert result['damage_results'][0]['damage'] == damage
    assert state.action_log[-1].damage_dealt == damage
    assert state.action_log[-1].target_ids == ['target']
    assert [entry['target_id'] for entry in result['concentration_effects']] == ['target']
    assert caster.spell_slots[1] == 1
    assert not caster.has_action


def test_spell_saving_throw_reduces_damage_using_the_targets_modifier(monkeypatch):
    monkeypatch.setattr('core_table.dice.random.randint', lambda _low, high: min(high, 10))
    caster = Combatant(combatant_id='caster', entity_id='caster', name='Caster', spell_slots={1: 1})
    target = Combatant(combatant_id='target', entity_id='target', name='Target', hp=20, max_hp=20,
                       save_modifiers={'dexterity': 5})
    state = CombatState(combat_id='spell-save', session_id='spell-save', table_id='table',
                        phase=CombatPhase.ACTIVE, combatants=[caster, target])
    monkeypatch.setitem(CombatEngine._active, 'spell-save', state)

    result = CombatEngine.execute_spell(
        'spell-save', 'caster', 'Test save spell', 1, ['target'], damage_formula='1d8',
        save_ability='dex', save_dc=15, damage_type='fire',
    )

    assert result['damage_results'][0]['saved']
    assert result['damage_results'][0]['damage_before_defenses'] == 4
    assert target.hp == 16


@pytest.mark.parametrize(('tier', 'ability', 'enforce_cover', 'dc', 'covered_saves'), [
    ('half', 'dexterity', True, 14, True),
    ('half', 'dexterity', True, 15, False),
    ('three_quarters', 'DEX', True, 17, True),
    ('three_quarters', 'DEX', False, 14, False),
    ('three_quarters', 'wisdom', True, 14, False),
])
def test_spell_save_uses_partial_cover_per_target(monkeypatch, tier, ability, enforce_cover, dc, covered_saves):
    monkeypatch.setattr('core_table.dice.random.randint', lambda _low, _high: 10)
    table = VirtualTable('Cover test', 500, 500)
    for sprite_id, position in [('caster', [100, 100]), ('covered', [200, 100]), ('open', [100, 200])]:
        table.add_entity({'sprite_id': sprite_id, 'position': position, 'layer': 'tokens'})
    table.cover_zones = [CoverZone(zone_id='cover', shape_type='rect',
                                 coords=[150, 80, 20, 40], cover_tier=tier)]
    caster = Combatant(combatant_id='caster', entity_id='caster')
    targets = [
        Combatant(combatant_id=identifier, entity_id=identifier, hp=20, max_hp=20,
                  save_modifiers={'dexterity': 2, 'wisdom': 2})
        for identifier in ['covered', 'open']
    ]
    state = CombatState(combat_id='cover', session_id='cover', table_id=str(table.table_id),
                        phase=CombatPhase.ACTIVE, combatants=[caster, *targets])
    monkeypatch.setitem(CombatEngine._active, 'cover', state)
    rules = SessionRules(session_id='cover', enforce_cover=enforce_cover)

    result = CombatEngine.execute_spell(
        'cover', 'caster', 'Test save spell', 0, ['covered', 'open'], damage_formula='8',
        save_ability=ability, save_dc=dc, effect='saving_throw', save_half=True, rules=rules, table=table,
    )

    assert [entry['saved'] for entry in result['damage_results']] == [covered_saves, False]
    assert [target.hp for target in targets] == [16 if covered_saves else 12, 12]


@pytest.mark.parametrize('save_half', [False, True])
def test_stunned_target_takes_full_spell_damage_before_resistance(monkeypatch, save_half):
    monkeypatch.setattr('core_table.dice.random.randint', lambda _low, _high: 20)
    caster = Combatant(combatant_id='caster', entity_id='caster')
    stunned = Combatant(combatant_id='stunned', entity_id='stunned', hp=20, max_hp=20,
                        damage_resistances=['fire'],
                        conditions=[ActiveCondition('status', ConditionType.STUNNED, 'dm', 'permanent')])
    other = Combatant(combatant_id='other', entity_id='other', hp=20, max_hp=20)
    state = CombatState(combat_id='saves', session_id='saves', table_id='table', phase=CombatPhase.ACTIVE,
                        combatants=[caster, stunned, other])
    monkeypatch.setitem(CombatEngine._active, 'saves', state)

    result = CombatEngine.execute_spell('saves', 'caster', 'Flame', 0, ['stunned', 'other'], damage_formula='8',
                                        effect='saving_throw', damage_type='fire', save_ability='dex',
                                        save_dc=10, save_half=save_half)

    other_damage = 4 if save_half else 0
    assert result['damage_results'] == [
        {'target_id': 'stunned', 'saved': False, 'damage_before_defenses': 8, 'damage': 4},
        {'target_id': 'other', 'saved': True, 'damage_before_defenses': other_damage, 'damage': other_damage},
    ]
    assert (stunned.hp, other.hp) == (16, 20 - other_damage)
    assert state.action_log[-1].damage_dealt == 4 + other_damage


def test_spell_damage_totals_sum_visible_and_resisted_targets_in_the_saved_history(monkeypatch):
    caster = Combatant(combatant_id='caster', entity_id='caster', name='Caster')
    vulnerable = Combatant(combatant_id='vulnerable', entity_id='first', hp=20, max_hp=20,
                           damage_vulnerabilities=['fire'])
    resistant = Combatant(combatant_id='resistant', entity_id='second', hp=20, max_hp=20,
                          damage_resistances=['fire'])
    state = CombatState(combat_id='multi', session_id='multi', table_id='table', phase=CombatPhase.ACTIVE,
                        combatants=[caster, vulnerable, resistant])
    monkeypatch.setitem(CombatEngine._active, 'multi', state)

    result = CombatEngine.execute_spell(
        'multi', 'caster', 'Fire wave', 0, ['vulnerable', 'resistant'],
        damage_formula='5', damage_type='fire', effect='automatic',
    )

    assert result['damage_results'] == [
        {'target_id': 'vulnerable', 'damage': 10, 'damage_before_defenses': 5},
        {'target_id': 'resistant', 'damage': 2, 'damage_before_defenses': 5},
    ]
    restored_action = CombatState.from_dict(state.to_dict()).action_log[-1]
    assert restored_action.target_ids == ['vulnerable', 'resistant']
    assert restored_action.damage_dealt == 12
    assert (vulnerable.hp, resistant.hp) == (10, 18)


def test_negative_save_based_damage_is_reported_as_zero(monkeypatch):
    monkeypatch.setattr('core_table.dice.random.randint', lambda _low, _high: 10)
    caster = Combatant(combatant_id='caster', entity_id='caster')
    target = Combatant(combatant_id='target', entity_id='token', hp=20, max_hp=20)
    state = CombatState(combat_id='zero-damage', session_id='zero-damage', table_id='table',
                        phase=CombatPhase.ACTIVE, combatants=[caster, target])
    monkeypatch.setitem(CombatEngine._active, 'zero-damage', state)

    result = CombatEngine.execute_spell(
        'zero-damage', 'caster', 'Weak curse', 0, ['target'], damage_formula='1-5',
        effect='saving_throw', save_ability='wisdom', save_dc=20,
    )

    assert result['damage_results'][0]['damage'] == 0
    assert target.hp == 20


@pytest.mark.parametrize(('effect', 'save_half', 'expected_hp'), [
    ('automatic', False, 12), ('saving_throw', False, 20), ('saving_throw', True, 16),
])
def test_explicit_effects_and_nonconcentration_casts(monkeypatch, effect, save_half, expected_hp):
    monkeypatch.setattr('core_table.dice.random.randint', lambda _low, high: min(high, 10))
    caster = Combatant(combatant_id='caster', entity_id='caster', name='Caster',
                       spell_slots={1: 1}, concentration_spell='Bless')
    target = Combatant(combatant_id='target', entity_id='target', name='Target', hp=20, max_hp=20)
    state = CombatState(combat_id='effects', session_id='effects', table_id='table',
                        phase=CombatPhase.ACTIVE, combatants=[caster, target])
    monkeypatch.setitem(CombatEngine._active, 'effects', state)

    result = CombatEngine.execute_spell(
        'effects', 'caster', 'Explicit damage', 1, ['target'], damage_formula='1d8',
        save_ability='dex', save_dc=5, effect=effect, save_half=save_half,
    )

    assert 'error' not in result
    assert target.hp == expected_hp
    assert caster.spell_slots[1] == 0
    assert caster.concentration_spell == 'Bless'
