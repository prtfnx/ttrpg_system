import pytest
from core_table.combat import (
    ActionCost,
    CombatAction,
    Combatant,
    CombatPhase,
    CombatSettings,
    CombatState,
)
from core_table.session_rules import SessionRules
from service.combat_state_presenter import CombatStatePresenter


def _state() -> CombatState:
    return CombatState(
        combat_id='combat-1',
        session_id='session-1',
        table_id='table-1',
        phase=CombatPhase.ACTIVE,
        settings=CombatSettings(show_npc_hp_to_players='descriptor'),
        combatants=[
            Combatant(
                combatant_id='pc-1',
                entity_id='sprite-pc',
                name='Ada',
                hp=20,
                max_hp=20,
                armor_class=16,
                controlled_by=['7'],
            ),
            Combatant(
                combatant_id='npc-1',
                entity_id='sprite-npc',
                name='Goblin',
                hp=3,
                max_hp=12,
                armor_class=13,
                is_npc=True,
                ai_enabled=True,
                constitution_modifier=2,
                damage_resistances=['fire'],
                spell_slots={'1': 2},
                spell_save_dc=13,
                spell_attack_bonus=5,
                save_modifiers={'dexterity': 4},
                actor_actions=[{'name': 'Scimitar', 'action_cost': 'action'}],
            ),
            Combatant(
                combatant_id='npc-hidden',
                entity_id='sprite-hidden',
                name='Hidden Stalker',
                hp=30,
                max_hp=30,
                armor_class=15,
                is_npc=True,
                is_hidden=True,
                ai_enabled=True,
            ),
        ],
        action_log=[
            CombatAction(
                action_id='action-visible',
                combat_id='combat-1',
                round_number=1,
                turn_index=0,
                actor_id='pc-1',
                action_type='attack',
                action_cost=ActionCost.ACTION.value,
                target_ids=['npc-1', 'npc-hidden'],
                state_before={'combatants': [{'combatant_id': 'npc-1', 'hp': 12}]},
                is_dm_override=True,
            ),
            CombatAction(
                action_id='action-hidden',
                combat_id='combat-1',
                round_number=1,
                turn_index=0,
                actor_id='npc-hidden',
                action_type='attack',
                action_cost=ActionCost.ACTION.value,
                target_ids=['pc-1'],
                state_before={'combatants': []},
            ),
        ],
    )


def test_dm_receives_full_combat_state():
    view = CombatStatePresenter.for_client(_state(), 'owner', user_id=1)
    assert view is not None

    npc = next(c for c in view['combatants'] if c['combatant_id'] == 'npc-1')
    hidden = next(c for c in view['combatants'] if c['combatant_id'] == 'npc-hidden')
    assert npc['hp'] == 3
    assert npc['ai_enabled'] is True
    assert npc['spell_save_dc'] == 13
    assert npc['actor_actions'][0]['name'] == 'Scimitar'
    assert hidden['name'] == 'Hidden Stalker'


def test_player_receives_filtered_npc_state_and_no_hidden_npcs():
    view = CombatStatePresenter.for_client(_state(), 'player', user_id=7)
    assert view is not None

    ids = {c['combatant_id'] for c in view['combatants']}
    npc = next(c for c in view['combatants'] if c['combatant_id'] == 'npc-1')
    pc = next(c for c in view['combatants'] if c['combatant_id'] == 'pc-1')
    assert 'npc-hidden' not in ids
    assert 'hp' not in npc
    assert npc['hp_descriptor'] == 'bloodied'
    assert 'ai_enabled' not in npc
    assert 'armor_class' not in npc
    assert 'constitution_modifier' not in npc
    assert 'damage_resistances' not in npc
    assert 'spell_slots' not in npc
    assert 'spell_save_dc' not in npc
    assert 'spell_attack_bonus' not in npc
    assert 'save_modifiers' not in npc
    assert 'actor_actions' not in npc
    assert pc['hp'] == 20
    assert pc['controlled_by'] == ['7']
    assert [action['action_id'] for action in view['action_log']] == ['action-visible']
    assert view['action_log'][0]['target_ids'] == ['npc-1']
    assert 'state_before' not in view['action_log'][0]
    assert 'is_dm_override' not in view['action_log'][0]


def test_spectator_does_not_receive_control_ownership():
    view = CombatStatePresenter.for_client(_state(), 'spectator', user_id=None)
    assert view is not None

    pc = next(c for c in view['combatants'] if c['combatant_id'] == 'pc-1')
    assert 'controlled_by' not in pc


@pytest.mark.parametrize('role', ['player', 'spectator'])
def test_recent_history_hides_damage_totals_when_a_target_is_hidden(role):
    state = _state()
    mixed = state.action_log[0]
    mixed.action_type = 'spell'
    mixed.damage_dealt = 11
    mixed.rolls = [{'damage': 6}]
    visible = CombatAction(
        'action-other', state.combat_id, 1, 0, 'pc-1', 'spell', 'action',
        target_ids=['npc-1'], damage_dealt=6,
    )
    state.action_log.append(visible)

    public = CombatStatePresenter.for_client(state, role, user_id=7)['action_log']
    assert public[0]['target_ids'] == ['npc-1']
    assert 'damage_dealt' not in public[0] and 'rolls' not in public[0]
    assert public[1]['damage_dealt'] == 6
    assert CombatStatePresenter.for_client(state, 'owner')['action_log'][0]['damage_dealt'] == 11


def test_boolean_hp_visibility_is_normalized():
    state = _state()
    state.settings.show_npc_hp_to_players = False

    view = CombatStatePresenter.for_client(state, 'player', user_id=7)
    assert view is not None

    npc = next(c for c in view['combatants'] if c['combatant_id'] == 'npc-1')
    assert 'hp' not in npc
    assert 'hp_descriptor' not in npc


@pytest.mark.parametrize('role,hp_visibility,can_see', [
    ('owner', 'none', True), ('player', 'full', True), ('player', 'descriptor', False),
    ('player', 'none', False), ('spectator', 'none', False),
])
def test_npc_death_save_progress_follows_health_visibility(role, hp_visibility, can_see):
    state = _state()
    state.settings.show_npc_hp_to_players = hp_visibility
    npc = state.combatants[1]
    npc.hp = 0
    npc.death_save_successes = 3
    view = CombatStatePresenter.for_client(state, role, user_id=7)

    assert view is not None
    projected = next(c for c in view['combatants'] if c['combatant_id'] == npc.combatant_id)
    if can_see:
        assert projected['death_save_successes'] == 3
        assert projected['death_save_failures'] == 0
    else:
        assert 'death_save_successes' not in projected
        assert 'death_save_failures' not in projected


def test_player_receives_npc_ac_when_session_setting_allows_it():
    state = _state()
    state.settings.show_npc_ac_to_players = True

    view = CombatStatePresenter.for_client(state, 'player', user_id=7)
    assert view is not None

    npc = next(c for c in view['combatants'] if c['combatant_id'] == 'npc-1')
    assert npc['armor_class'] == 13


def test_malformed_stored_visibility_cannot_enable_npc_disclosure():
    rules = SessionRules.from_dict({
        'session_id': 'session-1', 'show_npc_hp_to_players': True,
        'show_npc_ac_to_players': 'false', 'show_npc_conditions': 'false',
    })

    view = CombatStatePresenter.for_client(_state(), 'player', user_id=7, session_rules=rules)

    assert view is not None
    npc = next(actor for actor in view['combatants'] if actor['combatant_id'] == 'npc-1')
    assert {'hp', 'hp_descriptor', 'armor_class', 'conditions'}.isdisjoint(npc)


def test_player_event_context_uses_only_visible_combatants():
    data = CombatStatePresenter.message_for_client(
        _state(),
        'player',
        user_id=7,
        context={
            'combatant_id': 'npc-hidden',
            'name': 'Hidden Stalker',
            'value': 18,
            'order': [
                {'combatant_id': 'npc-hidden', 'name': 'Hidden Stalker', 'initiative': 18},
                {'combatant_id': 'pc-1', 'name': 'Spoofed Name', 'initiative': 12},
            ],
            'current_combatant': {
                'combatant_id': 'npc-hidden',
                'name': 'Hidden Stalker',
                'hp': 30,
            },
            'result': {'new_hp': 4, 'temp_hp': 2, 'damage': 6},
        },
    )

    assert 'combatant_id' not in data
    assert 'name' not in data
    assert 'value' not in data
    assert [entry['combatant_id'] for entry in data['order']] == ['pc-1', 'npc-1']
    assert data['order'][0]['name'] == 'Ada'
    assert data['current_combatant'] is None
    assert data['result'] == {'damage': 6}


def test_dm_event_context_remains_complete():
    context = {
        'combatant_id': 'npc-hidden',
        'result': {'new_hp': 24},
    }

    data = CombatStatePresenter.message_for_client(
        _state(),
        'owner',
        user_id=1,
        context=context,
    )

    assert data['combatant_id'] == 'npc-hidden'
    assert data['result']['new_hp'] == 24


@pytest.mark.parametrize('role,show_details', [('owner', False), ('spectator', False), ('player', False), ('player', True)])
def test_npc_visibility_also_filters_results_and_history(role, show_details):
    state = _state()
    state.action_log[0].target_ids = ['npc-1']
    state.action_log[0].conditions_applied = ['poisoned']
    rules = SessionRules(session_id='session-1', show_npc_hp_to_players='exact' if show_details else 'descriptor',
                         show_npc_ac_to_players=show_details, show_npc_conditions=show_details)
    condition = {'condition_type': 'poisoned'}
    context = {'applied': [
        {'actor_id': 'pc-1', 'action_type': 'attack',
         'result': {'target_id': 'npc-1', 'hit': False, 'reason': 'Miss (8 vs AC 13)'}},
        {'actor_id': 'npc-1', 'action_type': 'dm_override',
         'result': {'combatant_id': 'npc-1', 'conditions': [condition], 'hp': 3}},
        {'actor_id': 'pc-1', 'action_type': 'dm_override',
         'result': {'combatant_id': 'pc-1', 'conditions': [condition], 'hp': 20}},
        {'actor_id': 'pc-1', 'action_type': 'cast_spell',
         'result': {'concentration_effects': [{
             'target_id': 'npc-1', 'concentration_broken': 'A spell', 'new_hp': 3,
         }]}},
        {'actor_id': 'npc-1', 'action_type': 'roll_death_save',
         'result': {'combatant_id': 'npc-1', 'roll': 10, 'result': 'stable', 'successes': 3, 'failures': 0}},
    ]}

    data = CombatStatePresenter.message_for_client(state, role, 7, context, session_rules=rules)

    attack, npc_edit, pc_edit, spell, save = (item['result'] for item in data['applied'])
    disclose = show_details or role == 'owner'
    assert attack['reason'] == ('Miss (8 vs AC 13)' if disclose else 'Miss')
    assert npc_edit.get('conditions') == ([condition] if disclose else None)
    assert npc_edit.get('hp') == (3 if disclose else None)
    assert pc_edit['conditions'] == [condition]
    assert pc_edit['hp'] == 20
    assert spell['concentration_effects'][0].get('concentration_broken') == ('A spell' if disclose else None)
    assert save.get('successes') == (3 if disclose else None)
    assert data['combat']['action_log'][0].get('conditions_applied') == (['poisoned'] if disclose else None)
    assert context['applied'][1]['result']['hp'] == 3


@pytest.mark.parametrize('role', ['player', 'spectator'])
@pytest.mark.parametrize('show_npc_conditions', [False, True])
def test_spell_results_project_each_target_and_keep_npc_slots_private(role, show_npc_conditions):
    state = _state()
    rules = SessionRules(session_id='session-1', show_npc_conditions=show_npc_conditions)
    spell = {
        'spell': 'Arcane burst', 'slots_remaining': 1, 'slot_used': 1,
        'targets_hit': ['pc-1', 'npc-1', 'npc-hidden'],
        'damage_results': [
            {'target_id': 'pc-1', 'damage': 6}, {'target_id': 'npc-1', 'damage': 4},
            {'target_id': 'npc-hidden', 'damage': 4},
        ],
        'concentration_effects': [
            {'target_id': 'pc-1', 'concentration_broken': 'Bless'},
            {'target_id': 'npc-1', 'concentration_broken': 'Fog'},
            {'target_id': 'npc-hidden', 'concentration_broken': 'Invisibility'},
            {'concentration_broken': 'Unattributed legacy result'},
        ],
    }
    context = {'applied': [
        {'actor_id': 'npc-1', 'action_type': 'cast_spell', 'result': spell},
        {'actor_id': 'pc-1', 'action_type': 'cast_spell', 'result': {'slots_remaining': 2}},
        {'actor_id': 'npc-1', 'action_type': 'dm_override',
         'result': {'combatant_id': 'npc-1', 'slot_level': 1, 'slots_remaining': 2}},
    ]}

    data = CombatStatePresenter.message_for_client(state, role, 7, context, session_rules=rules)

    projected, player_cast, restore = (action['result'] for action in data['applied'])
    assert 'slots_remaining' not in projected and 'slots_remaining' not in restore
    assert player_cast['slots_remaining'] == 2
    assert projected['targets_hit'] == ['pc-1', 'npc-1']
    assert projected['damage_results'] == spell['damage_results'][:2]
    player_effect, npc_effect = projected['concentration_effects']
    assert player_effect == spell['concentration_effects'][0]
    assert npc_effect == (spell['concentration_effects'][1] if show_npc_conditions else {'target_id': 'npc-1'})
    assert CombatStatePresenter.message_for_client(state, 'owner', 7, context)['applied'] == context['applied']


@pytest.mark.parametrize('action_type,field', [('attack', 'target_id'), ('resolve_opportunity_attack', 'target')])
def test_attack_outcomes_for_unseen_targets_are_private(action_type, field):
    state = _state()
    context = {'applied': [
        {'actor_id': 'pc-1', 'action_type': action_type, 'result': {
            field: 'npc-hidden', 'hit': True, 'damage': 4,
        }},
    ]}

    player = CombatStatePresenter.message_for_client(state, 'player', 7, context)
    assert player['applied'][0]['result'] == {}
    assert CombatStatePresenter.message_for_client(state, 'owner', 7, context)['applied'] == context['applied']


@pytest.mark.parametrize('role', ['player', 'spectator'])
def test_damage_trait_override_results_match_actor_visibility(role):
    state = _state()
    traits = {'damage_resistances': ['acid'], 'damage_vulnerabilities': ['cold'], 'damage_immunities': ['fire']}
    context = {'applied': [
        {'actor_id': actor_id, 'action_type': 'dm_override', 'result': {'combatant_id': actor_id, **traits}}
        for actor_id in ['npc-1', 'pc-1']
    ]}

    public = CombatStatePresenter.message_for_client(state, role, 7, context)
    assert public['applied'][0]['result'] == {'combatant_id': 'npc-1'}
    assert public['applied'][1]['result'] == {'combatant_id': 'pc-1', **traits}
    assert CombatStatePresenter.message_for_client(state, 'owner', 7, context)['applied'] == context['applied']


@pytest.mark.parametrize('role', ['player', 'spectator'])
@pytest.mark.parametrize(('source_index', 'expected_id'), [(0, None), (1, 'pc-1'), (2, 'npc-1')])
def test_hidden_turns_do_not_shift_the_visible_current_actor(role, source_index, expected_id):
    state = _state()
    hidden = state.combatants.pop()
    state.combatants.insert(0, hidden)
    state.current_turn_index = source_index
    view = CombatStatePresenter.for_client(state, role, user_id=7)
    assert view is not None
    active = [actor for actor in view['combatants'] if not actor['is_defeated']]
    if expected_id is None:
        assert view['current_turn_index'] == -1
    else:
        assert active[view['current_turn_index']]['combatant_id'] == expected_id
    assert state.current_turn_index == source_index


def test_filtered_turn_index_counts_active_actors_only():
    state = _state()
    state.combatants[0].is_defeated = True
    state.current_turn_index = 0
    view = CombatStatePresenter.for_client(state, 'player', user_id=7)
    assert view is not None
    active = [actor for actor in view['combatants'] if not actor['is_defeated']]
    assert active[view['current_turn_index']]['combatant_id'] == 'npc-1'


@pytest.mark.parametrize('role', ['player', 'spectator'])
@pytest.mark.parametrize('source_index', [0, 1, 2])
def test_public_turn_projection_respects_disabled_defeated_skipping(role, source_index):
    state = _state()
    state.settings.skip_defeated = False
    state.combatants[0].is_defeated = True
    state.current_turn_index = source_index
    current = state.get_current_combatant()
    assert current is not None
    view = CombatStatePresenter.for_client(state, role, user_id=7)
    assert view is not None
    if current.is_hidden:
        assert view['current_turn_index'] == -1
    else:
        assert view['combatants'][view['current_turn_index']]['combatant_id'] == current.combatant_id
