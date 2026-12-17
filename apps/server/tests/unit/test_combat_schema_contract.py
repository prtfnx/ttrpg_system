"""Canonical wire definitions must follow the authoritative domain models."""

import json
from pathlib import Path

import pytest
from core_table.combat import Combatant, CombatPhase, CombatState
from core_table.protocol import Message, MessageType
from pydantic import ValidationError
from service.combat_actions import CombatActionDefinition, available_combat_actions
from service.combat_command_service import CombatCommandEnvelope
from service.combat_state_presenter import CombatStatePresenter
from service.protocol.combat import AISuggestionRequest, AttackPreviewRequest, CombatReceiptProbe, CoverZonesSyncRequest
from tests.unit.test_combat_reactions import game as game

SCHEMA = Path(__file__).resolve().parents[4] / "packages/core-table/protocol/message.schema.json"


@pytest.mark.parametrize("model", [
    CombatCommandEnvelope, CombatReceiptProbe, AttackPreviewRequest, AISuggestionRequest, CoverZonesSyncRequest,
])
def test_canonical_combat_request_definitions_match_their_domain_models(model):
    canonical = json.loads(SCHEMA.read_text(encoding="utf-8"))["$defs"]
    expected = model.model_json_schema()
    for name, definition in expected.pop("$defs", {}).items():
        assert canonical[name] == definition, "Update the canonical combat schema and regenerate protocol bindings"
    assert canonical[model.__name__] == expected


def test_missing_command_list_is_rejected_before_application():
    with pytest.raises(ValidationError):
        CombatCommandEnvelope.model_validate({"sequence_id": 42})


def test_attack_preview_wire_enforces_closed_requests_and_complete_results():
    request = {'attacker_id': 'attacker', 'target_id': 'target'}
    result = {'hit': False, 'is_critical': False, 'attack_roll': None, 'damage_dealt': 0,
              'reason': 'Target has full cover', 'cover': 'full', 'effective_ac': 14}
    assert Message.from_dict({'type': 'attack_preview', 'data': request})
    assert Message.from_dict({'type': 'attack_preview_result', 'data': result})
    with pytest.raises(ValueError, match='Invalid protocol message'):
        Message.from_dict({'type': 'attack_preview', 'data': {**request, 'attack_bonus': '4'}})
    with pytest.raises(ValueError, match='Invalid protocol message'):
        Message.from_dict({'type': 'attack_preview_result', 'data': {**result, 'cover': 'unknown'}})


def test_npc_suggestion_wire_enforces_request_and_decision_shapes():
    request = {'type': 'ai_action', 'data': {'combatant_id': 'npc'}}
    result = {'type': 'ai_suggestion', 'data': {'combatant_id': 'npc', 'decision': {
        'action_type': 'attack', 'target_id': 'target', 'move_to': None, 'reasoning': 'Attacking the guard',
    }}}
    assert Message.from_dict(request)
    assert Message.from_dict(result)
    with pytest.raises(ValueError, match='Invalid protocol message'):
        Message.from_dict({'type': 'ai_action', 'data': {**request['data'], 'behavior': 'tactical'}})
    result['data']['decision']['move_to'] = [10]
    with pytest.raises(ValueError, match='Invalid protocol message'):
        Message.from_dict(result)


def test_cover_zone_sync_enforces_request_and_shape_specific_coordinates():
    def wire(data):
        return Message.from_dict({'type': 'cover_zones_sync', 'data': data})

    assert wire({'table_id': 'arena'})
    assert wire({'zones': []})
    zone = {'zone_id': 'circle', 'shape_type': 'circle', 'coords': [-5, 10, 10], 'cover_tier': 'half', 'label': ''}
    assert wire({'zones': [zone]})

    for data in (
        {'table_id': 7},
        {'table_id': 'arena', 'zones': []},
        {'zones': [{**zone, 'shape_type': 'rect'}]},
        {'zones': [{**zone, 'coords': [0, 0, -10]}]},
        {'zones': [{**zone, 'coords': [0, 0, '10']}]},
    ):
        with pytest.raises(ValueError, match='Invalid protocol message'):
            wire(data)


def test_available_action_schema_matches_serialized_structured_mechanics():
    canonical = json.loads(SCHEMA.read_text(encoding="utf-8"))["$defs"]["availableCombatActionWire"]
    expected = CombatActionDefinition.model_json_schema()
    expected["properties"]["action_id"] = {"type": "string", "minLength": 1, "maxLength": 96}
    ordinary_action = CombatActionDefinition(name='Sword', kind='attack', effect='attack_roll',
                                             damage_formula='1d6', damage_type='slashing', range_ft=5)
    expected["required"] = [
        name for name in expected["properties"] if name != "action_cost" and name in ordinary_action.to_public()
    ]
    assert canonical == expected


def test_ordinary_action_references_survive_the_cost_extension():
    action = CombatActionDefinition(name='Sword', kind='attack', effect='attack_roll',
                                    damage_formula='1d6', damage_type='slashing', range_ft=5)
    assert action.action_id == 'action_67855684d9e801c7fc0b687e'
    assert action.model_copy(update={'action_cost': 'bonus_action'}).action_id != action.action_id


@pytest.mark.parametrize("role", ["owner", "co_dm", "player", "trusted_player", "spectator"])
def test_real_role_projections_match_the_canonical_state_and_result_contract(role):
    actor = Combatant("actor", "sprite", name="Hero", controlled_by=["1"], hp=20, max_hp=20,
        actor_actions=[{"name": "Sword", "combat": {"kind": "attack", "effect": "attack_roll",
            "damage_formula": "1d6", "damage_type": "slashing", "range_ft": 5}}])
    assert available_combat_actions(actor)
    visible = Combatant("npc", "npc-token", name="NPC", is_npc=True, hp=10, max_hp=20)
    hidden = Combatant("hidden", "hidden-token", name="Private", is_npc=True, is_hidden=True, hp=20, max_hp=20)
    state = CombatState("encounter", "session", "table", phase=CombatPhase.ACTIVE,
        combatants=[actor, visible, hidden], current_turn_index=2)
    view = CombatStatePresenter.for_client(state, role, 1)
    assert Message.from_dict(Message(MessageType.COMBAT_STATE, {"combat": view}).to_dict())
    result = CombatStatePresenter.message_for_client(state, role, 1,
        {"accepted": True, "sequence_id": 42, "applied": [], "resync_required": True})
    assert Message.from_dict(Message(MessageType.ACTION_RESULT, result).to_dict())


@pytest.mark.parametrize("role", ["owner", "player", "spectator"])
async def test_real_pending_reaction_views_match_the_read_only_contract(game, role):
    from tests.unit.test_combat_reactions import apply, move_payload

    await apply(game, move_payload(game))
    view = CombatStatePresenter.for_client(game[1], role, 1)
    assert view is not None
    assert "command" not in view["pending_movement"]
    assert Message.from_dict(Message(MessageType.COMBAT_STATE, {"combat": view}).to_dict())
    if role == "spectator":
        assert "reaction_prompts" not in view
