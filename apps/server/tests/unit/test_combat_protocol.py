"""Unit tests for _CombatMixin protocol handlers.

CombatEngine is patched for all tests — we verify permission gates,
validation, and correct MessageType in responses.
"""
import json
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, Mock, patch

import pytest
from core_table.combat import Combatant
from core_table.conditions import ActiveCondition, ConditionType
from core_table.dice import DiceEngine, DiceRollResult
from core_table.protocol import Message, MessageType
from core_table.server import TableManager
from core_table.session_rules import SessionRules
from core_table.table import CoverZone, VirtualTable
from service.attack_resolver import AttackResult
from service.combat_actions import available_combat_actions
from service.combat_command_service import CombatCommandService
from service.combat_engine import CombatEngine
from service.combat_persistence_service import PersistedCombatCommand
from service.combat_state_presenter import CombatStatePresenter
from service.combatant_factory import CombatantFactory, CombatantSourceError
from service.protocol.combat import _CombatMixin

# ---------------------------------------------------------------------------
# Shared stub
# ---------------------------------------------------------------------------

class _ProtoStub(_CombatMixin):
    def __init__(self, role="owner", client_info=None):
        self._role = role
        self.client_info = client_info or {
            "c1": {"user_id": 1, "role": role},
        }
        self.session_manager = SimpleNamespace(client_info=self.client_info)
        self.table_manager = MagicMock()
        self.table_manager.tables_id = {}
        self.table_manager.tables = {}
        self._rules_cache = {"TST": (SessionRules.defaults("TST"), "free_roam")}
        self.combat_persistence_service = None
        self.broadcasts = []
        self.sent = []

    def _get_client_role(self, client_id):
        return self.client_info.get(client_id, {}).get("role", self._role)

    def _get_session_code(self, msg=None) -> str:
        return "TST"

    def _get_session_id(self, msg):
        return 1

    def _get_user_id(self, msg, client_id=None):
        return self.client_info.get(client_id or "c1", {}).get("user_id", 1)

    def _get_client_info(self, client_id):
        return self.client_info.get(client_id, {})

    async def broadcast_to_session(self, message, client_id):
        self.broadcasts.append((message, client_id))

    async def broadcast_filtered(self, message, layer, client_id):
        pass

    async def send_to_client(self, message, client_id):
        self.sent.append((message, client_id))

    async def _broadcast_error(self, client_id, error_message):
        pass


def _combat_state():
    state = MagicMock()
    state.to_dict.return_value = {"active": True, "combatants": []}
    state.to_dict_for_player.return_value = {"active": True, "combatants": []}
    state.combatants = []
    state.settings.show_npc_hp_to_players = False
    return state


def _mock_persistence(version=1):
    persistence = MagicMock()
    persistence.requester_key.return_value = "user:1"

    def persist_accepted(**kwargs):
        result = dict(kwargs["result_payload"])
        result["state_version"] = version
        if isinstance(result.get("combat"), dict):
            result["combat"]["state_version"] = version
        return PersistedCombatCommand(result=result, state_version=version)

    persistence.persist_accepted.side_effect = persist_accepted
    return persistence


@pytest.mark.unit
class TestCombatStateBroadcast:
    async def test_builds_a_role_filtered_state_for_each_recipient(self):
        state = MagicMock()
        state.settings.show_npc_hp_to_players = "descriptor"
        state.to_dict.return_value = {
            "active": True,
            "combatants": [
                {
                    "combatant_id": "hidden-npc",
                    "name": "Hidden Stalker",
                    "hp": 30,
                    "is_npc": True,
                    "is_hidden": True,
                    "ai_enabled": True,
                },
                {
                    "combatant_id": "visible-npc",
                    "name": "Guard",
                    "hp": 4,
                    "is_npc": True,
                    "ai_enabled": True,
                },
            ],
        }
        state.to_dict_for_player.return_value = {
            "active": True,
            "combatants": [
                {
                    "combatant_id": "hidden-npc",
                    "name": "Hidden Stalker",
                    "is_npc": True,
                    "is_hidden": True,
                },
                {
                    "combatant_id": "visible-npc",
                    "name": "Guard",
                    "is_npc": True,
                    "hp_descriptor": "bloodied",
                },
            ],
        }
        proto = _ProtoStub(client_info={
            "dm-client": {"user_id": 1, "role": "owner"},
            "player-client": {"user_id": 7, "role": "player"},
        })

        response = await proto._broadcast_combat_state(
            state,
            MessageType.COMBAT_STATE,
            "dm-client",
        )

        assert response.data["combat"]["combatants"][0]["hp"] == 30
        player_message, recipient_id = proto.sent[0]
        player_combatants = player_message.data["combat"]["combatants"]
        assert recipient_id == "player-client"
        assert [combatant["combatant_id"] for combatant in player_combatants] == ["visible-npc"]
        assert player_combatants[0]["hp_descriptor"] == "bloodied"
        assert "ai_enabled" not in player_combatants[0]

    async def test_initiative_broadcast_filters_embedded_combat_state(self):
        state = MagicMock()
        state.settings.show_npc_hp_to_players = "none"
        state.settings.show_npc_ac_to_players = False
        state.combatants = [
            SimpleNamespace(combatant_id="hidden-npc", name="Hidden", initiative=19),
            SimpleNamespace(combatant_id="pc-1", name="Ada", initiative=12),
        ]
        state.to_dict.return_value = {
            "combatants": [
                {
                    "combatant_id": "hidden-npc",
                    "name": "Hidden",
                    "hp": 20,
                    "is_npc": True,
                    "is_hidden": True,
                },
                {
                    "combatant_id": "pc-1",
                    "name": "Ada",
                    "hp": 20,
                    "is_npc": False,
                },
            ],
            "action_log": [],
        }
        state.to_dict_for_player.return_value = state.to_dict.return_value
        proto = _ProtoStub(client_info={
            "dm-client": {"user_id": 1, "role": "owner"},
            "player-client": {"user_id": 7, "role": "player"},
        })

        response = await proto._broadcast_combat_state(
            state,
            MessageType.ACTION_RESULT,
            "dm-client",
            {
                "accepted": True,
                "sequence_id": 19,
                "applied": [{
                    "actor_id": "pc-1",
                    "action_type": "roll_initiative",
                    "result": {
                        "combatant_id": "pc-1",
                        "value": 12,
                        "order": [
                            {"combatant_id": "hidden-npc", "name": "Hidden", "initiative": 19},
                            {"combatant_id": "pc-1", "name": "Ada", "initiative": 12},
                        ],
                    },
                }],
            },
        )

        assert response.data["applied"][0]["actor_id"] == "pc-1"
        player_message, recipient_id = proto.sent[0]
        assert recipient_id == "player-client"
        assert [
            item["combatant_id"]
            for item in player_message.data["applied"][0]["result"]["order"]
        ] == ["pc-1"]
        assert [
            item["combatant_id"] for item in player_message.data["combat"]["combatants"]
        ] == ["pc-1"]


# ---------------------------------------------------------------------------
# handle_combat_state_request
# ---------------------------------------------------------------------------

@pytest.mark.unit
class TestCombatStateRequest:
    @patch("service.combat_engine.CombatEngine")
    async def test_no_combat_returns_null_combat(self, mock_engine):
        mock_engine.get_state.return_value = None
        mock_engine.restore.return_value = None
        proto = _ProtoStub(role="player")
        resp = await proto.handle_combat_state_request(Message(MessageType.COMBAT_STATE_REQUEST, {}), "c1")
        assert resp.type == MessageType.COMBAT_STATE
        assert resp.data["combat"] is None

    @patch("service.combat_engine.CombatEngine")
    async def test_dm_gets_full_state(self, mock_engine):
        mock_engine.get_state.return_value = _combat_state()
        proto = _ProtoStub(role="owner")
        resp = await proto.handle_combat_state_request(Message(MessageType.COMBAT_STATE_REQUEST, {}), "c1")
        assert resp.type == MessageType.COMBAT_STATE

    @patch("service.combat_engine.CombatEngine")
    async def test_player_gets_player_state(self, mock_engine):
        mock_engine.get_state.return_value = _combat_state()
        proto = _ProtoStub(role="player")
        resp = await proto.handle_combat_state_request(Message(MessageType.COMBAT_STATE_REQUEST, {}), "c1")
        assert resp.type == MessageType.COMBAT_STATE

    @pytest.mark.parametrize('role', ['player', 'spectator', 'owner'])
    @pytest.mark.parametrize('load_fails', [False, True])
    async def test_combat_request_uses_current_npc_visibility(self, role, load_fails, monkeypatch):
        monkeypatch.setattr(CombatEngine, '_active', {})
        monkeypatch.setattr(CombatEngine, 'persist', lambda _session: None)
        state = CombatEngine.start_combat('TST', 't1', ['sprite-npc', 'sprite-pc'])
        state.settings.show_npc_hp_to_players = 'full'
        state.settings.show_npc_ac_to_players = True
        npc, pc = state.combatants
        npc.is_npc = True
        npc.hp, npc.max_hp = 3, 12
        npc.surprised = True
        npc.concentration_spell = 'Test spell'
        npc.conditions = [ActiveCondition('c-1', ConditionType.POISONED, 'dm', 'permanent')]
        pc.conditions = [ActiveCondition('c-2', ConditionType.POISONED, 'dm', 'permanent')]
        proto = _ProtoStub(role=role)
        proto._rules_cache.clear()
        rules = SessionRules(session_id='TST', show_npc_hp_to_players='none', show_npc_conditions=False)

        def load_policy(code):
            assert code == 'TST'
            if load_fails:
                raise RuntimeError('Rules storage unavailable')
            return rules, 'combat'

        monkeypatch.setattr('service.canvas_persistence_service.load_movement_policy', load_policy)
        response = await proto.handle_combat_state_request(Message(MessageType.COMBAT_STATE_REQUEST, {}), 'c1')

        actors = {actor['combatant_id']: actor for actor in response.data['combat']['combatants']}
        protected_fields = {'hp', 'armor_class', 'conditions', 'concentration_spell', 'surprised'}
        assert protected_fields.intersection(actors[npc.combatant_id]) == (protected_fields if role == 'owner' else set())
        assert actors[pc.combatant_id]['conditions'][0]['condition_type'] == 'poisoned'
        assert bool(proto._rules_cache) == (role != 'owner' and not load_fails)

    @patch("service.combat_engine.CombatEngine")
    async def test_restore_runs_off_event_loop(self, mock_engine):
        event_loop_thread = threading.get_ident()
        worker_thread = None
        state = _combat_state()
        mock_engine.get_state.return_value = None

        def restore(_session_code):
            nonlocal worker_thread
            worker_thread = threading.get_ident()
            return state

        mock_engine.restore.side_effect = restore
        proto = _ProtoStub(role="player")

        response = await proto.handle_combat_state_request(
            Message(MessageType.COMBAT_STATE_REQUEST, {}),
            "c1",
        )

        assert response.type == MessageType.COMBAT_STATE
        assert worker_thread is not None
        assert worker_thread != event_loop_thread


@pytest.mark.unit
class TestCombatCommand:
    @pytest.fixture
    def action_scene(self, monkeypatch):
        monkeypatch.setattr(CombatEngine, '_active', {})
        table = VirtualTable('Combat policy', 1000, 1000)
        table_id = str(table.table_id)
        state = CombatEngine.start_combat('TST', table_id, [], combatants=[
            {'entity_id': 'hero', 'hp': 20, 'max_hp': 20, 'controlled_by': ['1']},
            {'entity_id': 'enemy', 'hp': 20, 'max_hp': 20, 'armor_class': 10},
        ])
        actor = next(item for item in state.combatants if item.entity_id == 'hero')
        target = next(item for item in state.combatants if item.entity_id == 'enemy')
        state.current_turn_index = state.active_combatants().index(actor)
        actor.actor_actions = [
            {'name': 'Sword', 'combat': {'kind': 'attack', 'effect': 'attack_roll',
                'damage_formula': '6', 'damage_type': 'slashing', 'range_ft': 5}},
            {'name': 'Bolt', 'combat': {'kind': 'spell', 'effect': 'attack_roll',
                'damage_formula': '6', 'damage_type': 'force', 'range_ft': 5, 'spell_level': 0}},
        ]
        actions = {item.kind: item.action_id for item in available_combat_actions(actor)}
        for sprite, x in [('hero', 100), ('enemy', 150)]:
            table.add_entity({'sprite_id': sprite, 'position': [x, 100], 'layer': 'tokens'})
        proto = _ProtoStub(client_info={
            'c1': {'user_id': 1, 'role': 'player'}, 'dm': {'user_id': 2, 'role': 'owner'},
        })
        proto.table_manager.tables_id[table_id] = table
        monkeypatch.setattr(DiceEngine, 'roll', staticmethod(lambda formula: DiceRollResult(
            total=15 if 'd20' in formula else 6, rolls=[], modifier=0, formula=formula,
        )))
        return SimpleNamespace(proto=proto, actor=actor, target=target, table=table, commands={
            'attack': {'type': 'attack', 'actor_id': actor.combatant_id,
                       'target_id': target.combatant_id, 'action_id': actions['attack']},
            'cast_spell': {'type': 'cast_spell', 'actor_id': actor.combatant_id,
                           'target_ids': [target.combatant_id], 'action_id': actions['spell']},
        })

    @pytest.fixture
    def healing_command(self, action_scene):
        scene = action_scene
        scene.actor.actor_actions.append({
            'name': 'Mend', 'action_cost': 'bonus_action',
            'combat': {'kind': 'spell', 'effect': 'healing', 'healing_formula': '1d8+2',
                       'spell_level': 1, 'range_ft': 5, 'max_targets': 2},
        })
        scene.actor.spell_slots = {1: 1}
        scene.actor.spell_attack_bonus = 7
        scene.actor.spell_save_dc = 15
        scene.actor.hp = 18
        scene.target.is_npc = False
        scene.target.hp = 0
        scene.target.death_save_failures = 2
        action = next(action for action in available_combat_actions(scene.actor) if action.effect == 'healing')
        return {
            'type': 'cast_spell', 'actor_id': scene.actor.combatant_id, 'action_id': action.action_id,
            'target_ids': [scene.actor.combatant_id, scene.target.combatant_id],
        }

    async def test_saved_healing_caps_hp_revives_dying_target_and_spends_bonus_action(
        self, action_scene, healing_command, monkeypatch,
    ):
        scene = action_scene
        scene.actor.concentration_spell = 'Blessing'
        roll = Mock(wraps=DiceEngine.roll)
        monkeypatch.setattr(DiceEngine, 'roll', roll)
        request = Message(MessageType.COMBAT_COMMAND, {'sequence_id': 70, 'commands': [healing_command]})

        response = await scene.proto.handle_combat_command(request, 'c1')

        assert response.type == MessageType.ACTION_RESULT, response.data.get('reason')
        roll.assert_called_once_with('1d8+2')
        assert Message.from_dict(response.to_dict())
        result = response.data['applied'][0]['result']
        assert {item['target_id']: item['healed'] for item in result['healing_results']} == {
            scene.actor.combatant_id: 2, scene.target.combatant_id: 6,
        }
        assert scene.actor.hp == 20 and scene.target.hp == 6
        assert scene.target.death_save_failures == 0
        assert scene.actor.actions_remaining == 1 and scene.actor.bonus_actions_remaining == 0
        assert scene.actor.spell_slots == {1: 0}
        assert scene.actor.concentration_spell == 'Blessing'

    @pytest.mark.parametrize('failure,reason', [
        ('forged', 'mechanics are resolved by the server'),
        ('defeated', 'Target is unavailable'),
        ('blocked', 'line of sight'),
        ('no-slot', 'No level-1 spell slots'),
    ])
    async def test_invalid_healing_preserves_hp_and_resources(self, action_scene, healing_command, failure, reason):
        scene = action_scene
        if failure == 'forged':
            healing_command['healing_formula'] = '99'
        elif failure == 'defeated':
            scene.target.is_defeated = True
        elif failure == 'blocked':
            scene.table.walls['wall'] = SimpleNamespace(blocks_sight=True, is_door=False,
                                                        x1=120, y1=0, x2=120, y2=200)
        else:
            scene.actor.spell_slots[1] = 0
        before = CombatEngine.get_state('TST').to_dict()

        response = await scene.proto.handle_combat_command(Message(MessageType.COMBAT_COMMAND, {
            'sequence_id': 71, 'commands': [healing_command],
        }), 'c1')

        assert response.type == MessageType.ACTION_REJECTED
        assert reason in response.data['reason']
        assert CombatEngine.get_state('TST').to_dict() == before

    async def test_manual_healing_requires_dm_and_does_not_expose_hidden_npc_hp(self, action_scene):
        scene = action_scene
        scene.target.is_npc = True
        scene.target.hp = 19
        command = {
            'type': 'cast_spell', 'actor_id': scene.actor.combatant_id,
            'target_ids': [scene.target.combatant_id], 'manual': True, 'effect': 'healing',
            'spell_name': 'Mend', 'spell_level': 0, 'healing_formula': '6',
        }
        request = Message(MessageType.COMBAT_COMMAND, {'sequence_id': 72, 'commands': [command]})
        denied = await scene.proto.handle_combat_command(request, 'c1')
        assert denied.type == MessageType.ACTION_REJECTED and 'requires a DM' in denied.data['reason']

        response = await scene.proto.handle_combat_command(request, 'dm')
        assert response.type == MessageType.ACTION_RESULT, response.data.get('reason')
        assert response.data['applied'][0]['result']['healing_results'] == [
            {'target_id': scene.target.combatant_id, 'healed': 1},
        ]
        state = CombatEngine.get_state('TST')
        public = CombatStatePresenter.message_for_client(state, 'player', 1, response.data)
        assert public['applied'][0]['result']['healing_results'] == []
        assert 'healing_done' not in public['combat']['action_log'][-1]

    @pytest.mark.parametrize('kind', ['attack', 'cast_spell'])
    async def test_range_setting_only_disables_the_distance_check(self, action_scene, kind):
        s = action_scene
        s.table.find_entity_by_sprite_id('enemy').position = (400, 100)
        command = s.commands[kind]

        async def dispatch(sequence_id):
            return await s.proto.handle_combat_command(Message(MessageType.COMBAT_COMMAND, {
                'sequence_id': sequence_id, 'commands': [command],
            }), 'c1')

        denied = await dispatch(30)
        assert denied.type == MessageType.ACTION_REJECTED
        assert 'range' in denied.data['reason']

        s.proto._rules_cache['TST'][0].enforce_range = False
        s.table.walls['wall'] = SimpleNamespace(blocks_sight=True, is_door=False,
                                                x1=200, y1=0, x2=200, y2=200)
        blocked = await dispatch(31)
        assert blocked.type == MessageType.ACTION_REJECTED
        assert 'line of sight' in blocked.data['reason']

        s.table.walls.clear()
        allowed = await dispatch(32)
        assert allowed.type == MessageType.ACTION_RESULT, allowed.data.get('reason')
        state = CombatEngine.get_state('TST')
        assert state is not None
        assert next(actor for actor in state.combatants if actor.entity_id == 'enemy').hp == 14

    async def test_attack_sight_uses_the_wall_side_and_preserves_resources_on_rejection(self, action_scene):
        s = action_scene
        wall = SimpleNamespace(blocks_sight=True, is_door=False, direction='right',
                               x1=120, y1=0, x2=120, y2=200)
        s.table.walls['wall'] = wall
        command = s.commands['attack']
        denied = await s.proto.handle_combat_command(Message(MessageType.COMBAT_COMMAND, {
            'sequence_id': 40, 'commands': [command],
        }), 'c1')
        assert denied.type == MessageType.ACTION_REJECTED
        assert 'line of sight' in denied.data['reason']

        wall.y1, wall.y2 = wall.y2, wall.y1
        allowed = await s.proto.handle_combat_command(Message(MessageType.COMBAT_COMMAND, {
            'sequence_id': 41, 'commands': [command],
        }), 'c1')
        assert allowed.type == MessageType.ACTION_RESULT, allowed.data.get('reason')

    @pytest.mark.parametrize('kind', ['attack', 'cast_spell'])
    @pytest.mark.parametrize('enforce_cover', [True, False])
    async def test_cover_setting_applies_to_attack_rolls_and_dm_preview(self, action_scene, kind, enforce_cover):
        s = action_scene
        s.table.cover_zones = [CoverZone(zone_id='cover', shape_type='rect',
                                         coords=[120, 90, 10, 20], cover_tier='full')]
        s.proto._rules_cache['TST'][0].enforce_cover = enforce_cover
        preview = await s.proto.handle_attack_preview(Message(MessageType.ATTACK_PREVIEW, {
            'table_id': str(s.table.table_id), 'attacker_id': s.actor.combatant_id, 'target_id': s.target.combatant_id,
        }), 'dm')
        assert preview.type == MessageType.ATTACK_PREVIEW_RESULT
        assert preview.data['cover'] == ('full' if enforce_cover else 'none')
        assert preview.data['hit'] is not enforce_cover

        before = CombatEngine.get_state('TST')
        assert before is not None
        snapshot = before.to_dict()
        response = await s.proto.handle_combat_command(Message(MessageType.COMBAT_COMMAND, {
            'sequence_id': 33, 'commands': [s.commands[kind]],
        }), 'c1')
        if enforce_cover:
            assert response.type == MessageType.ACTION_REJECTED
            assert response.data['reason'] == 'Target has full cover'
            after = CombatEngine.get_state('TST')
            assert after is not None and after.to_dict() == snapshot
        else:
            assert response.type == MessageType.ACTION_RESULT, response.data.get('reason')
            assert s.target.hp == 14

    async def test_attack_preview_defaults_to_the_encounter_table_and_leaves_resources_intact(self, action_scene):
        s = action_scene
        s.table.cover_zones = [CoverZone(zone_id='cover', shape_type='rect',
                                         coords=[120, 90, 10, 20], cover_tier='three_quarters')]
        request = Message(MessageType.ATTACK_PREVIEW, {
            'attacker_id': s.actor.combatant_id, 'target_id': s.target.combatant_id,
        })

        preview = await s.proto.handle_attack_preview(request, 'dm')

        assert preview.type == MessageType.ATTACK_PREVIEW_RESULT
        assert Message.from_dict(preview.to_dict())
        assert preview.data == {
            'cover': 'three_quarters', 'effective_ac': 15, 'hit': True, 'is_critical': False,
            'attack_roll': 15, 'damage_dealt': 6, 'reason': '',
        }
        assert s.target.hp == 20 and s.actor.actions_remaining == 1

    @pytest.mark.parametrize('patch_fields,expected', [
        ({'table_id': 'other-table'}, 'encounter table'),
        ({'attack_bonus': 101}, 'input'),
        ({'attack_bonus': '2'}, 'input'),
        ({'damage_formula': '1000000d8'}, 'input'),
        ({'attack_type': 'invented'}, 'input'),
        ({'extra': True}, 'input'),
    ])
    async def test_attack_preview_rejects_invalid_input_before_rolling(self, action_scene, patch_fields, expected):
        s = action_scene
        request = Message(MessageType.ATTACK_PREVIEW, {
            'attacker_id': s.actor.combatant_id, 'target_id': s.target.combatant_id, **patch_fields,
        })
        with patch.object(DiceEngine, 'roll') as roll:
            response = await s.proto.handle_attack_preview(request, 'dm')
            roll.assert_not_called()

        assert response.type == MessageType.ERROR and expected in response.data['error']

    @pytest.mark.parametrize('geometry,expected', [('wall', 'line of sight'), ('missing', 'token geometry')])
    async def test_attack_preview_requires_clear_token_geometry(self, action_scene, geometry, expected):
        s = action_scene
        if geometry == 'wall':
            s.table.walls['wall'] = SimpleNamespace(blocks_sight=True, is_door=False,
                                                    x1=125, y1=80, x2=125, y2=120)
        else:
            s.table.entities.clear()
        request = Message(MessageType.ATTACK_PREVIEW, {
            'attacker_id': s.actor.combatant_id, 'target_id': s.target.combatant_id,
        })
        with patch.object(DiceEngine, 'roll') as roll:
            response = await s.proto.handle_attack_preview(request, 'dm')
            roll.assert_not_called()
        assert response.type == MessageType.ERROR and expected in response.data['error']

    async def test_opportunity_attack_still_requires_melee_reach_with_range_disabled(self, action_scene):
        s = action_scene
        s.table.find_entity_by_sprite_id('enemy').position = (400, 100)
        s.proto._rules_cache['TST'][0].enforce_range = False
        command = {**s.commands['attack'], 'type': 'resolve_opportunity_attack'}

        response = await s.proto.handle_combat_command(Message(MessageType.COMBAT_COMMAND, {
            'sequence_id': 34, 'commands': [command],
        }), 'dm')

        assert response.type == MessageType.ACTION_REJECTED
        assert 'range' in response.data['reason']
        assert s.actor.has_reaction

    async def test_session_can_cast_without_slots(self, action_scene):
        s = action_scene
        s.actor.actor_actions[1]['combat']['spell_level'] = 1
        s.actor.spell_slots = {1: 0}
        spell = next(item for item in available_combat_actions(s.actor) if item.kind == 'spell')
        command = {**s.commands['cast_spell'], 'action_id': spell.action_id}

        rejected = await s.proto.handle_combat_command(Message(MessageType.COMBAT_COMMAND, {
            'sequence_id': 35, 'commands': [command],
        }), 'c1')
        assert rejected.type == MessageType.ACTION_REJECTED
        assert 'slots remaining' in rejected.data['reason']

        s.proto._rules_cache['TST'][0].enforce_spell_slots = False
        allowed = await s.proto.handle_combat_command(Message(MessageType.COMBAT_COMMAND, {
            'sequence_id': 36, 'commands': [command],
        }), 'c1')

        assert allowed.type == MessageType.ACTION_RESULT, allowed.data.get('reason')
        result = allowed.data['applied'][0]['result']
        assert result['slot_used'] == result['slots_remaining'] == 0
        state = CombatEngine.get_state('TST')
        assert state is not None
        assert next(actor for actor in state.combatants if actor.entity_id == 'enemy').hp == 14

    async def test_invalid_payload_returns_rejected(self):
        proto = _ProtoStub(role="player")

        resp = await proto.handle_combat_command(
            Message(MessageType.COMBAT_COMMAND, {"sequence_id": 10, "commands": []}), "c1"
        )

        assert resp.type == MessageType.ACTION_REJECTED
        assert resp.data["accepted"] is False
        assert resp.data["sequence_id"] == 10

    async def test_ending_combat_sends_only_role_filtered_final_state(self, monkeypatch):
        monkeypatch.setattr(CombatEngine, '_active', {})
        monkeypatch.setattr(CombatEngine, 'persist', lambda _session: None)
        state = CombatEngine.start_combat('TST', 't1', ['npc', 'hidden'])
        for actor in state.combatants:
            actor.is_npc = True
            actor.hp, actor.max_hp = 12, 12
        state.combatants[1].is_hidden = True
        proto = _ProtoStub(client_info={
            'dm': {'user_id': 1, 'role': 'owner'},
            'pc': {'user_id': 2, 'role': 'player'},
        })
        proto._rules_cache['TST'][0].show_npc_hp_to_players = 'none'

        response = await proto.handle_combat_command(Message(MessageType.COMBAT_COMMAND, {
            'sequence_id': 11, 'commands': [{'type': 'end_combat', 'actor_id': '__dm__'}],
        }), 'dm')

        assert response.type == MessageType.ACTION_RESULT
        assert len(response.data['combat']['combatants']) == 2
        player_message, recipient = proto.sent[0]
        assert recipient == 'pc'
        assert player_message.data['applied'][0]['action_type'] == 'end_combat'
        assert player_message.data['applied'][0]['result'] == {'ended': True}
        [npc] = player_message.data['combat']['combatants']
        assert npc['entity_id'] == 'npc' and 'hp' not in npc
        assert CombatEngine.get_state('TST') is None

    @pytest.mark.parametrize('cached,default,override,expected', [
        (True, False, None, False),
        (False, False, None, False),
        (True, False, True, True),
        (True, True, False, False),
    ])
    async def test_start_combat_inherits_encounter_defaults(self, cached, default, override, expected, monkeypatch):
        monkeypatch.setattr(CombatEngine, '_active', {})
        monkeypatch.setattr(CombatEngine, 'persist', lambda _session: None)
        proto = _ProtoStub()
        table = VirtualTable('Protocol', 1000, 1000)
        table.add_entity({'sprite_id': 'sprite-a', 'position': [0, 0], 'layer': 'tokens'})
        proto.table_manager.tables_id['t1'] = table
        rules = SessionRules.defaults('TST')
        rules.death_saves_enabled = default
        rules.critical_hit_rule = 'max_dice'
        rules.actions_per_turn, rules.bonus_actions_per_turn, rules.reactions_per_turn = 2, 0, 3
        if cached:
            proto._rules_cache['TST'] = (rules, 'free_roam')
        else:
            proto._rules_cache.clear()
            monkeypatch.setattr('service.canvas_persistence_service.load_movement_policy',
                                lambda _code: (rules, 'free_roam'))
        command = {'type': 'start_combat', 'actor_id': '__encounter__', 'table_id': 't1', 'entity_ids': ['sprite-a']}
        if override is not None:
            command['settings'] = {'death_saves_enabled': override, 'critical_hit_rule': 'double_total',
                                   'actions_per_turn': 4}

        started = await proto.handle_combat_command(Message(MessageType.COMBAT_COMMAND, {
            'sequence_id': 20, 'commands': [command],
        }), 'c1')

        assert started.type == MessageType.ACTION_RESULT, started.data.get('reason')
        assert started.data['combat']['settings']['death_saves_enabled'] is expected
        expected_critical = 'max_dice' if override is None else 'double_total'
        assert started.data['combat']['settings']['critical_hit_rule'] == expected_critical
        [actor] = started.data['combat']['combatants']
        expected_actions = 2 if override is None else 4
        assert (actor['actions_remaining'], actor['bonus_actions_remaining'], actor['reactions_remaining']) == (
            expected_actions, 0, 3,
        )
        rules.death_saves_enabled = not expected
        rules.critical_hit_rule = 'double_dice'
        rules.actions_per_turn = 0
        turn = await proto.handle_combat_command(Message(MessageType.COMBAT_COMMAND, {
            'sequence_id': 21, 'commands': [{'type': 'end_turn', 'actor_id': actor['combatant_id']}],
        }), 'c1')
        assert turn.type == MessageType.ACTION_RESULT
        requested = await proto.handle_combat_state_request(Message(MessageType.COMBAT_STATE_REQUEST, {}), 'c1')
        assert requested.data['combat']['settings']['death_saves_enabled'] is expected
        assert requested.data['combat']['settings']['critical_hit_rule'] == expected_critical
        assert requested.data['combat']['combatants'][0]['actions_remaining'] == expected_actions

    async def test_start_combat_rejects_unknown_critical_hit_rule(self, monkeypatch):
        monkeypatch.setattr(CombatEngine, '_active', {})
        proto = _ProtoStub()
        command = {'type': 'start_combat', 'actor_id': '__encounter__', 'table_id': 't1',
                   'settings': {'critical_hit_rule': 'unsupported'}}

        response = await proto.handle_combat_command(Message(MessageType.COMBAT_COMMAND, {
            'sequence_id': 20, 'commands': [command],
        }), 'c1')

        assert response.type == MessageType.ACTION_REJECTED
        assert response.data['reason'] == 'Unsupported critical hit rule'
        assert CombatEngine.get_state('TST') is None

    async def test_dm_grants_add_to_counts_and_reject_invalid_amounts(self, action_scene):
        s = action_scene
        command = {'type': 'dm_override', 'actor_id': s.actor.combatant_id, 'override_type': 'grant_resource',
                   'resource': 'bonus_action'}
        for sequence, amount in enumerate((0, -1, 1.5, 1_000_000), start=25):
            denied = await s.proto.handle_combat_command(Message(MessageType.COMBAT_COMMAND, {
                'sequence_id': sequence, 'commands': [{**command, 'value': amount}],
            }), 'dm')
            assert denied.type == MessageType.ACTION_REJECTED
        accepted = await s.proto.handle_combat_command(Message(MessageType.COMBAT_COMMAND, {
            'sequence_id': 29, 'commands': [{**command, 'value': 2}],
        }), 'dm')
        assert accepted.type == MessageType.ACTION_RESULT
        actor = next(item for item in accepted.data['combat']['combatants'] if item['entity_id'] == 'hero')
        assert actor['bonus_actions_remaining'] == 3

    @pytest.mark.parametrize('restriction', ['cached_session', 'stored_session', 'encounter'])
    async def test_end_turn_setting_blocks_player_and_allows_dm(self, restriction, monkeypatch):
        monkeypatch.setattr(CombatEngine, '_active', {})
        monkeypatch.setattr(CombatEngine, 'persist', lambda _session: None)
        state = CombatEngine.start_combat('TST', 't1', ['sprite-a', 'sprite-b'])
        actor, successor = state.combatants
        actor.controlled_by = ['1']
        proto = _ProtoStub(client_info={
            'c1': {'user_id': 1, 'role': 'player'},
            'dm': {'user_id': 2, 'role': 'owner'},
        })
        if restriction == 'encounter':
            state.settings.allow_player_end_turn = False
        elif restriction == 'cached_session':
            proto._rules_cache['TST'][0].allow_player_end_turn = False
        else:
            proto._rules_cache.clear()
            rules = SessionRules.defaults('TST')
            rules.allow_player_end_turn = False
            monkeypatch.setattr('service.canvas_persistence_service.load_movement_policy',
                                lambda _code: (rules, 'combat'))
        command = {'type': 'end_turn', 'actor_id': actor.combatant_id}

        denied = await proto.handle_combat_command(Message(MessageType.COMBAT_COMMAND, {
            'sequence_id': 21, 'commands': [command],
        }), 'c1')

        assert denied.type == MessageType.ACTION_REJECTED
        assert 'end turns' in denied.data['reason']
        current = CombatEngine.get_state('TST')
        assert current is not None and current.get_current_combatant() is not None
        assert current.current_turn_index == 0

        allowed = await proto.handle_combat_command(Message(MessageType.COMBAT_COMMAND, {
            'sequence_id': 22, 'commands': [command],
        }), 'dm')
        assert allowed.type == MessageType.ACTION_RESULT
        final = CombatEngine.get_state('TST')
        assert final is not None
        assert final.is_combatant_turn(successor.combatant_id)

    async def test_attack_command_applies_and_broadcasts_result(self):
        CombatEngine._active.pop("TST", None)
        state = CombatEngine.start_combat(
            "TST",
            "t1",
            [],
            combatants=[
                {
                    "entity_id": "sprite-a",
                    "name": "Ada",
                    "hp": 20,
                    "max_hp": 20,
                    "armor_class": 12,
                    "movement_speed": 30,
                    "controlled_by": ["1"],
                },
                {
                    "entity_id": "sprite-b",
                    "name": "Borin",
                    "hp": 20,
                    "max_hp": 20,
                    "armor_class": 10,
                    "movement_speed": 30,
                    "controlled_by": ["2"],
                },
            ],
        )
        state.current_turn_index = 0
        attacker = state.combatants[0]
        target = state.combatants[1]
        attacker.actor_actions = [{'name': 'Sword', 'combat': {'kind': 'attack', 'effect': 'attack_roll',
            'damage_formula': '1d6', 'damage_type': 'slashing', 'range_ft': 5.0}}]
        proto = _ProtoStub(client_info={
            "c1": {"user_id": 1, "role": "player"},
            "c2": {"user_id": 2, "role": "player"},
        })

        table = VirtualTable('Protocol', 1000, 1000)
        for index, actor in enumerate(state.combatants):
            table.add_entity({'sprite_id': actor.entity_id, 'position': [index * 50, 0], 'layer': 'tokens'})
        proto.table_manager.tables_id['t1'] = table
        with patch.object(CombatEngine, "apply_damage", return_value={"new_hp": 15}):
            with patch("service.attack_resolver.AttackResolver") as resolver:
                resolver.return_value.resolve_attack.return_value = AttackResult(hit=True, damage_dealt=5)
                resp = await proto.handle_combat_command(
                    Message(MessageType.COMBAT_COMMAND, {
                        "sequence_id": 11,
                        "commands": [{
                            "type": "attack",
                            "actor_id": attacker.combatant_id,
                            "target_id": target.combatant_id,
                            "action_id": available_combat_actions(attacker)[0].action_id,
                        }],
                    }),
                    "c1",
                )

        assert resp.type == MessageType.ACTION_RESULT
        assert resp.data["accepted"] is True
        assert resp.data["sequence_id"] == 11
        assert resp.data["applied"][0]["action_type"] == "attack"
        assert proto.sent[0][0].type == MessageType.ACTION_RESULT
        assert proto.sent[0][1] == "c2"
        live_state = CombatEngine.get_state("TST")
        assert live_state is not None
        assert live_state.combatants[0].has_action is False

    async def test_duplicate_command_returns_only_to_requesting_client(self):
        CombatEngine._active.pop("TST", None)
        state = CombatEngine.start_combat(
            "TST",
            "t1",
            [],
            combatants=[{
                "entity_id": "sprite-a",
                "name": "Ada",
                "hp": 20,
                "max_hp": 20,
                "controlled_by": ["1"],
            }],
        )
        actor = state.combatants[0]
        persistence = MagicMock()
        persistence.requester_key.return_value = "user:1"
        persistence.find_result.return_value = PersistedCombatCommand(
            result={
                "accepted": True,
                "sequence_id": 17,
                "applied": [{"action_type": "dash", "actor_id": actor.combatant_id}],
                "combat": state.to_dict(),
                "state_version": 4,
            },
            state_version=4,
            duplicate=True,
            command_payload=CombatCommandService().parse_envelope({
                "sequence_id": 17,
                "commands": [{"type": "dash", "actor_id": actor.combatant_id}],
            }).receipt_payload(),
        )
        proto = _ProtoStub(client_info={
            "c1": {"user_id": 1, "role": "player"},
            "c2": {"user_id": 2, "role": "player"},
        })
        proto.combat_persistence_service = persistence

        response = await proto.handle_combat_command(
            Message(MessageType.COMBAT_COMMAND, {
                "sequence_id": 17,
                "commands": [{
                    "type": "dash",
                    "actor_id": actor.combatant_id,
                }],
            }),
            "c1",
        )

        assert response.type == MessageType.ACTION_RESULT
        assert response.data["duplicate"] is True
        assert response.data["state_version"] == 4
        assert proto.sent == []
        assert actor.has_action is True

    async def test_move_command_stages_movement_until_acceptance(self):
        CombatEngine._active.pop("TST", None)
        state = CombatEngine.start_combat(
            "TST",
            "t1",
            [],
            combatants=[{
                "entity_id": "sprite-a",
                "name": "Ada",
                "hp": 20,
                "max_hp": 20,
                "armor_class": 12,
                "movement_speed": 30,
                "controlled_by": ["1"],
            }],
        )
        state.current_turn_index = 0
        actor = state.combatants[0]
        proto = _ProtoStub(role="player")
        proto.actions = MagicMock()
        proto.actions.move_sprite = AsyncMock(return_value=MagicMock(success=True, message="ok"))
        proto.table_manager = TableManager()
        table = proto.table_manager.create_table("Combat", 640, 640)
        table.table_id = "t1"
        proto.table_manager.add_table(table)
        table.grid_cell_px = 64
        entity = table.add_entity({"sprite_id": "sprite-a", "position": [32, 32], "layer": "tokens"})
        proto.combat_persistence_service = _mock_persistence()
        proto.combat_persistence_service.find_result.return_value = None

        resp = await proto.handle_combat_command(
            Message(MessageType.COMBAT_COMMAND, {
                "sequence_id": 13,
                "commands": [{
                    "type": "move",
                    "actor_id": actor.combatant_id,
                    "table_id": "t1",
                    "from_x": 32,
                    "from_y": 32,
                    "target_x": 96,
                    "target_y": 32,
                    "cost_ft": 30,
                }],
            }),
            "c1",
        )

        assert resp.type == MessageType.ACTION_RESULT
        live_state = CombatEngine.get_state("TST")
        assert live_state is not None
        assert live_state.combatants[0].movement_remaining == 25
        assert resp.data["applied"][0]["result"]["cost_ft"] == 5
        assert resp.data["applied"][0]["result"]["declared_cost_ft"] == 30
        proto.actions.move_sprite.assert_not_awaited()
        assert entity.position == (96, 32)

# ---------------------------------------------------------------------------
# handle_ai_action
# ---------------------------------------------------------------------------

@pytest.mark.unit
class TestAiAction:
    @patch("service.npc_ai.NPCAIEngine")
    @patch("service.combat_engine.CombatEngine")
    async def test_ai_suggestion_is_returned_only_to_requesting_dm(
        self,
        mock_engine,
        mock_ai_engine,
    ):
        combatant = Combatant("npc-1", "sprite-npc", is_npc=True, hp=10, max_hp=10)
        state = _combat_state()
        state.combatants = [combatant]
        mock_engine.get_state.return_value = state
        mock_ai_engine.decide_action.return_value = SimpleNamespace(
            action_type="attack",
            target_id="pc-1",
            move_to=None,
            reasoning="Lowest armor class",
        )
        proto = _ProtoStub(client_info={
            "dm-client": {"user_id": 1, "role": "owner"},
            "player-client": {"user_id": 7, "role": "player"},
        })

        response = await proto.handle_ai_action(
            Message(MessageType.AI_ACTION, {"combatant_id": "npc-1"}),
            "dm-client",
        )

        assert response.type == MessageType.AI_SUGGESTION
        assert response.data["decision"]["reasoning"] == "Lowest armor class"
        assert Message.from_dict(response.to_dict())
        assert proto.sent == []
        assert proto.broadcasts == []

    @pytest.mark.parametrize('role,payload,actor,expected', [
        ('player', {'combatant_id': 'actor'}, {'is_npc': True, 'hp': 10}, 'DMs only'),
        ('owner', {'combatant_id': 5}, {'is_npc': True, 'hp': 10}, 'Invalid NPC suggestion request'),
        ('owner', {'combatant_id': 'actor', 'behavior': 'aggressive'}, {'is_npc': True, 'hp': 10}, 'Invalid NPC suggestion request'),
        ('owner', {'combatant_id': 'actor'}, {'is_npc': False, 'hp': 10}, 'An eligible NPC is required'),
        ('owner', {'combatant_id': 'actor'}, {'is_npc': True, 'hp': 0}, 'An eligible NPC is required'),
    ])
    async def test_ai_suggestions_require_valid_input_and_an_eligible_npc(self, monkeypatch, role, payload, actor, expected):
        state = _combat_state()
        state.combatants = [Combatant('actor', 'sprite', **actor)]
        monkeypatch.setattr(CombatEngine, 'get_state', lambda _code: state)
        proto = _ProtoStub(role=role)

        with patch('service.npc_ai.NPCAIEngine.decide_action') as decide:
            response = await proto.handle_ai_action(Message(MessageType.AI_ACTION, payload), 'c1')

        assert response.type == MessageType.ERROR
        assert response.data['error'] == expected
        decide.assert_not_called()


# ---------------------------------------------------------------------------
# handle_cover_zones_sync
# ---------------------------------------------------------------------------

@pytest.mark.unit
class TestCoverZoneSync:
    async def test_sync_returns_zones(self):
        proto = _ProtoStub(role="player")
        table = MagicMock()
        zone = CoverZone.from_dict({"zone_id": "z1", "shape_type": "circle", "coords": [-5, 10, 10]})
        table.cover_zones = [zone]
        proto.table_manager = MagicMock()
        proto.table_manager.tables_id = {"t1": table}
        resp = await proto.handle_cover_zones_sync(
            Message(MessageType.COVER_ZONES_SYNC, {"table_id": "t1"}), "c1"
        )
        assert resp.type == MessageType.COVER_ZONES_SYNC
        assert resp.data == {"zones": [zone.to_dict()]}
        assert Message.from_dict(resp.to_dict())

    @pytest.mark.parametrize("data", [{"table_id": 1}, {"zones": []}, {"table_id": "t1", "unknown": True}])
    async def test_sync_rejects_malformed_requests_before_lookup(self, data):
        proto = _ProtoStub(role="player")
        proto._get_table_by_id = MagicMock()

        resp = await proto.handle_cover_zones_sync(Message(MessageType.COVER_ZONES_SYNC, data), "c1")

        assert resp.type == MessageType.ERROR
        proto._get_table_by_id.assert_not_called()

    async def test_sync_no_table_returns_empty_list(self):
        proto = _ProtoStub(role="player")
        proto.table_manager = MagicMock()
        proto.table_manager.tables_id = {}
        proto.table_manager.tables = {}
        resp = await proto.handle_cover_zones_sync(
            Message(MessageType.COVER_ZONES_SYNC, {"table_id": "missing"}), "c1"
        )
        assert resp.type == MessageType.COVER_ZONES_SYNC
        assert resp.data["zones"] == []


@pytest.mark.parametrize('problem', ['missing', 'archived', 'invalid_json', 'outage'])
def test_database_combat_sources_fail_closed_without_client_fallback(test_db, test_game_session, monkeypatch, problem):
    from database.models import SessionCharacter
    from sqlalchemy.orm import sessionmaker
    from utils.time import utc_now
    proto = _ProtoStub()
    table = SimpleNamespace(entities={'token': SimpleNamespace(character_id='source', hp=99, max_hp=99, ac=99)})
    proto.table_manager = SimpleNamespace(db_session=test_db, tables_id={'table': table}, tables={})
    monkeypatch.setattr(proto, '_get_session_id', lambda _msg: test_game_session.id)
    factory = sessionmaker(bind=test_db.get_bind())
    if problem != 'missing':
        test_db.add(SessionCharacter(character_id='source', session_id=test_game_session.id,
            owner_user_id=test_game_session.owner_id, character_name='Hero',
            archived_at=utc_now() if problem == 'archived' else None,
            character_data='{broken' if problem == 'invalid_json' else json.dumps({'data': {'stats': {'hp': 5}}})))
        test_db.commit()
    def unavailable():
        raise OSError('PRIVATE connection details')
    monkeypatch.setattr('service.protocol.combat.SessionLocal', unavailable if problem == 'outage' else factory)
    with pytest.raises(CombatantSourceError) as error:
        CombatantFactory().build_many(['token'], [{'entity_id': 'token', 'hp': 500}],
            proto._combatant_factory_context(Message(MessageType.COMBAT_COMMAND, {}), 'table'))
    assert 'PRIVATE' not in str(error.value)


