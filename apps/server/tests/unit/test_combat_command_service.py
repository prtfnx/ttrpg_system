# pyright: reportOptionalMemberAccess=false

import asyncio
import threading
from dataclasses import replace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from core_table.conditions import ActiveCondition, ConditionType
from core_table.dice import DiceRollResult
from core_table.table import VirtualTable
from service.attack_resolver import AttackResult
from service.combat_actions import available_combat_actions
from service.combat_command_service import (
    CombatCommandContext,
    CombatCommandService,
)
from service.combat_engine import CombatEngine
from service.combat_persistence_service import CombatJournalEntry, PersistedCombatCommand


def _table():
    table = VirtualTable('Commands', 1000, 1000)
    table.add_entity({'sprite_id': 'sprite-a', 'position': [0, 0], 'layer': 'tokens'})
    table.add_entity({'sprite_id': 'sprite-b', 'position': [50, 0], 'layer': 'tokens'})
    return table


def _action(actor, kind='attack'):
    return next(action.action_id for action in available_combat_actions(actor) if action.kind == kind)


def _context(role: str = "owner", user_id: int | None = 1) -> CombatCommandContext:
    return CombatCommandContext(
        session_code="cmd",
        client_id="c1",
        role=role,
        user_id=user_id,
        table_lookup=lambda _: _table(),
    )


@pytest.mark.parametrize('kind', ['start_combat', 'add_combatant'])
async def test_unavailable_combatant_sources_reject_without_persisting_or_changing_state(kind):
    from service.combatant_factory import CombatantSourceError
    state = _state()[0]
    before = state.to_dict()
    def failed(*_args):
        raise CombatantSourceError('Saved character data could not be loaded')
    context = replace(_context(), build_combatants=failed)
    persistence = MagicMock()
    persistence.find_result.return_value = None
    service = CombatCommandService(persistence=persistence)
    envelope = service.parse_envelope({'sequence_id': 123, 'commands': [{'type': kind,
        'actor_id': '__dm__', 'table_id': state.table_id, 'entity_id': 'new-token', 'entity_ids': ['new-token']}]})
    result = await service.apply_async(envelope, context)
    assert not result.accepted and 'could not be loaded' in result.reason
    assert CombatEngine.get_state('cmd').to_dict() == before
    persistence.persist_accepted.assert_not_called()


async def test_add_combatant_cannot_take_a_token_from_a_different_table():
    state = _state()[0]
    before = state.to_dict()
    context = replace(_context(), build_combatants=MagicMock())
    service = CombatCommandService()
    result = await service.apply_async(service.parse_envelope({'sequence_id': 124,
        'commands': [{'type': 'add_combatant', 'actor_id': '__dm__', 'entity_id': 'foreign-token', 'table_id': 'other'}]}), context)
    assert not result.accepted and 'active combat table' in result.reason
    assert CombatEngine.get_state('cmd').to_dict() == before
    context.build_combatants.assert_not_called()


def _state():
    CombatEngine._active.pop("cmd", None)
    state = CombatEngine.start_combat(
        "cmd",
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
    for actor in state.combatants:
        actor.actor_actions = [
            {'name': 'Sword', 'combat': {'kind': 'attack', 'effect': 'attack_roll',
                'damage_formula': '1d6+2', 'damage_type': 'slashing', 'range_ft': 5.0, 'attack_bonus': 5}},
            {'name': 'Test bolt', 'combat': {'kind': 'spell', 'effect': 'automatic',
                'damage_formula': '1d4', 'damage_type': 'force', 'range_ft': 120.0, 'spell_level': 1}},
        ]
    return state, state.combatants[0], state.combatants[1]


def test_player_command_executes_attack_for_owned_current_combatant():
    state, attacker, target = _state()
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 7,
        "commands": [{
            "type": "attack",
            "actor_id": attacker.combatant_id,
            "target_id": target.combatant_id,
            "action_id": _action(attacker),
        }],
    })

    with patch.object(CombatEngine, "apply_damage", return_value={"new_hp": 15}):
        with patch("service.attack_resolver.AttackResolver") as resolver:
            resolver.return_value.resolve_attack.return_value = AttackResult(hit=True, damage_dealt=5)
            result = service.apply(envelope, _context(role="player"))

    assert result.accepted is True
    assert result.sequence_id == 7
    assert result.applied[0]["action_type"] == "attack"
    assert CombatEngine.get_state("cmd").combatants[0].has_action is False


def test_command_accepts_token_ids_and_applies_to_combatants():
    state, attacker, target = _state()
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 8,
        "commands": [{
            "type": "attack",
            "actor_id": attacker.entity_id,
            "target_id": target.entity_id,
            "action_id": _action(attacker),
        }],
    })

    with patch.object(CombatEngine, "apply_damage", return_value={"new_hp": 15}):
        with patch("service.attack_resolver.AttackResolver") as resolver:
            resolver.return_value.resolve_attack.return_value = AttackResult(hit=True, damage_dealt=5)
            result = service.apply(envelope, _context(role="player"))

    assert result.accepted is True
    assert result.applied[0]["actor_id"] == attacker.combatant_id
    assert CombatEngine.get_state("cmd").combatants[0].has_action is False


def test_player_command_rejects_unowned_combatant():
    state, attacker, target = _state()
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 1,
        "commands": [{
            "type": "attack",
            "actor_id": attacker.combatant_id,
            "target_id": target.combatant_id,
        }],
    })

    result = service.apply(envelope, _context(role="player", user_id=99))

    assert result.accepted is False
    assert result.reason == "You do not control this combatant"
    assert result.failed_index == 0


async def test_dm_starts_combat_with_server_built_combatants():
    CombatEngine._active.pop("cmd", None)
    build_combatants = MagicMock(return_value=[{
        "entity_id": "sprite-a",
        "name": "Server Ada",
        "hp": 17,
        "max_hp": 19,
        "armor_class": 14,
        "movement_speed": 35,
        "controlled_by": ["1"],
    }])
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 101,
        "commands": [{
            "type": "start_combat",
            "actor_id": "__dm__",
            "table_id": "t1",
            "entity_ids": ["sprite-a"],
            "combatants": [{
                "entity_id": "sprite-a",
                "character_id": "char-a",
                "name": "Client Ada",
            }],
        }],
    })

    result = await service.apply_async(envelope, CombatCommandContext(
        session_code="cmd",
        client_id="c1",
        role="owner",
        user_id=1,
        build_combatants=build_combatants,
    ))

    state = CombatEngine.get_state("cmd")
    assert result.accepted is True
    assert result.applied[0]["action_type"] == "start_combat"
    assert state is not None
    assert state.table_id == "t1"
    assert state.combatants[0].name == "Server Ada"
    assert state.combatants[0].hp == 17
    build_combatants.assert_called_once_with(
        "t1",
        ["sprite-a"],
        [{"entity_id": "sprite-a", "character_id": "char-a", "name": "Client Ada"}],
    )


async def test_player_cannot_start_combat_command():
    CombatEngine._active.pop("cmd", None)
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 102,
        "commands": [{
            "type": "start_combat",
            "actor_id": "__dm__",
            "table_id": "t1",
        }],
    })

    result = await service.apply_async(envelope, _context(role="player"))

    assert result.accepted is False
    assert result.reason == "DMs only"
    assert CombatEngine.get_state("cmd") is None


async def test_dm_adds_combatant_with_server_built_payload():
    state, _actor, _target = _state()
    build_combatants = MagicMock(return_value=[{
        "entity_id": "sprite-c",
        "name": "Server Cora",
        "hp": 22,
        "max_hp": 22,
        "armor_class": 16,
        "movement_speed": 30,
        "controlled_by": ["3"],
    }])
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 103,
        "commands": [{
            "type": "add_combatant",
            "actor_id": "__dm__",
            "entity_id": "sprite-c",
            "combatants": [{
                "entity_id": "sprite-c",
                "character_id": "char-c",
                "name": "Client Cora",
            }],
        }],
    })

    result = await service.apply_async(envelope, CombatCommandContext(
        session_code="cmd",
        client_id="c1",
        role="owner",
        user_id=1,
        build_combatants=build_combatants,
    ))

    added = CombatEngine.get_state("cmd").combatants[-1]
    assert result.accepted is True
    assert result.applied[0]["action_type"] == "add_combatant"
    assert result.applied[0]["actor_id"] == added.combatant_id
    assert added.entity_id == "sprite-c"
    assert added.name == "Server Cora"
    assert added.hp == 22
    build_combatants.assert_called_once_with(
        state.table_id,
        ["sprite-c"],
        [{"entity_id": "sprite-c", "character_id": "char-c", "name": "Client Cora"}],
    )


async def test_dm_ends_combat_through_command():
    _state()
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 104,
        "commands": [{
            "type": "end_combat",
            "actor_id": "__dm__",
        }],
    })

    result = await service.apply_async(envelope, _context(role="owner"))

    assert result.accepted is True
    assert result.applied[0]["action_type"] == "end_combat"
    assert result.applied[0]["result"]["ended"] is True
    assert result.combat is not None
    assert result.combat["phase"] == "ended"
    assert CombatEngine.get_state("cmd") is None


async def test_dm_sets_terrain_through_command_without_active_combat():
    CombatEngine._active.pop("cmd", None)
    table = MagicMock()
    table.difficult_terrain_cells = {(1, 1)}
    save_table = MagicMock(return_value=None)
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 105,
        "commands": [{
            "type": "set_terrain",
            "actor_id": "__dm__",
            "table_id": "t1",
            "mode": "add",
            "cells": [[2, 3]],
        }],
    })

    result = await service.apply_async(envelope, CombatCommandContext(
        session_code="cmd",
        client_id="c1",
        role="owner",
        user_id=1,
        table_lookup=lambda table_id: table if table_id == "t1" else None,
        save_table=save_table,
    ))

    assert result.accepted is True
    assert result.applied[0]["action_type"] == "set_terrain"
    assert (1, 1) in table.difficult_terrain_cells
    assert (2, 3) in table.difficult_terrain_cells
    assert sorted(result.applied[0]["result"]["difficult_terrain"]) == [[1, 1], [2, 3]]
    save_table.assert_called_once_with("t1")


async def test_player_cannot_set_table_environment_command():
    CombatEngine._active.pop("cmd", None)
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 106,
        "commands": [{
            "type": "set_terrain",
            "actor_id": "__dm__",
            "table_id": "t1",
            "mode": "clear",
        }],
    })

    result = await service.apply_async(envelope, _context(role="player"))

    assert result.accepted is False
    assert result.reason == "DMs only"


async def test_dm_adds_and_removes_cover_zone_through_commands():
    CombatEngine._active.pop("cmd", None)
    table = MagicMock()
    table.cover_zones = []
    service = CombatCommandService()
    zone = {
        "zone_id": "z1",
        "shape_type": "rect",
        "coords": [0, 0, 10, 10],
        "cover_tier": "half",
        "label": "Crates",
    }

    add_result = await service.apply_async(service.parse_envelope({
        "sequence_id": 107,
        "commands": [{
            "type": "add_cover_zone",
            "actor_id": "__dm__",
            "table_id": "t1",
            "zone": zone,
        }],
    }), CombatCommandContext(
        session_code="cmd",
        client_id="c1",
        role="owner",
        user_id=1,
        table_lookup=lambda table_id: table if table_id == "t1" else None,
    ))
    remove_result = await service.apply_async(service.parse_envelope({
        "sequence_id": 108,
        "commands": [{
            "type": "remove_cover_zone",
            "actor_id": "__dm__",
            "table_id": "t1",
            "zone_id": "z1",
        }],
    }), CombatCommandContext(
        session_code="cmd",
        client_id="c1",
        role="owner",
        user_id=1,
        table_lookup=lambda table_id: table if table_id == "t1" else None,
    ))

    assert add_result.accepted is True
    assert add_result.applied[0]["result"]["zone"]["zone_id"] == "z1"
    assert remove_result.accepted is True
    assert table.cover_zones == []


async def test_invalid_cover_geometry_leaves_table_unmodified_and_unsaved():
    CombatEngine._active.pop("cmd", None)
    table = MagicMock()
    original = [MagicMock(zone_id="z1")]
    table.cover_zones = original
    save_table = MagicMock()
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 109,
        "commands": [{
            "type": "add_cover_zone",
            "actor_id": "__dm__",
            "table_id": "t1",
            "zone": {"zone_id": "z1", "shape_type": "circle", "coords": [0, 0, "bad"]},
        }],
    })

    result = await service.apply_async(envelope, CombatCommandContext(
        session_code="cmd",
        client_id="c1",
        role="owner",
        user_id=1,
        table_lookup=lambda _: table,
        save_table=save_table,
    ))

    assert result.accepted is False
    assert result.reason == "Invalid cover zone: Cover coordinates must be finite and bounded"
    assert table.cover_zones is original
    save_table.assert_not_called()


async def test_cover_zone_persistence_failure_rolls_back():
    CombatEngine._active.pop("cmd", None)
    existing = MagicMock()
    existing.zone_id = "keep"
    table = MagicMock()
    table.cover_zones = [existing]
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 109,
        "commands": [{
            "type": "add_cover_zone",
            "actor_id": "__dm__",
            "table_id": "t1",
            "zone": {
                "zone_id": "z1",
                "shape_type": "rect",
                "coords": [0, 0, 10, 10],
            },
        }],
    })

    result = await service.apply_async(envelope, CombatCommandContext(
        session_code="cmd",
        client_id="c1",
        role="owner",
        user_id=1,
        table_lookup=lambda table_id: table if table_id == "t1" else None,
        save_table=lambda _table_id: "Failed to persist table state",
    ))

    assert result.accepted is False
    assert result.reason == "Failed to persist table state"
    assert table.cover_zones == [existing]


@pytest.mark.parametrize("active_combat", [False, True])
@pytest.mark.parametrize("commands", [
    [{"type": "set_terrain", "actor_id": "__dm__", "table_id": "t1", "cells": [[1, 1]]},
     {"type": "set_terrain", "actor_id": "__dm__", "table_id": "missing", "cells": [[2, 2]]}],
    [{"type": "dash", "actor_id": "sprite-a"},
     {"type": "remove_cover_zone", "actor_id": "__dm__", "table_id": "t1", "zone_id": "z1"}],
])
async def test_environment_batches_rejected_before_any_mutation_or_save(active_combat, commands):
    CombatEngine._active.pop("cmd", None)
    before = _state()[0].to_dict() if active_combat else None
    lookup, save = MagicMock(), MagicMock()
    persistence = MagicMock()
    service = CombatCommandService(persistence=persistence)
    result = await service.apply_async(service.parse_envelope({
        "sequence_id": 110, "commands": commands,
    }), CombatCommandContext(
        session_code="cmd", client_id="c1", role="owner", user_id=1,
        table_lookup=lookup, save_table=save,
    ))
    assert not result.accepted
    assert "must be sent individually" in result.reason
    lookup.assert_not_called()
    save.assert_not_called()
    persistence.persist_accepted.assert_not_called()
    current = CombatEngine.get_state("cmd")
    assert (current.to_dict() if current else None) == before


@pytest.mark.parametrize("command", [
    {"type": "set_terrain", "actor_id": "__dm__", "table_id": "t1", "cells": [[1, 1]]},
    {"type": "add_cover_zone", "actor_id": "__dm__", "table_id": "t1", "zone": {"zone_id": "z1", "shape_type": "rect", "coords": [0, 0, 10, 10]}},
    {"type": "remove_cover_zone", "actor_id": "__dm__", "table_id": "t1", "zone_id": "z1"},
])
async def test_live_environment_edit_requires_transaction_draft(command):
    state, _, _ = _state()
    before = state.to_dict()
    lookup, save = MagicMock(), MagicMock()
    persistence = MagicMock()
    service = CombatCommandService(persistence=persistence)
    result = await service.apply_async(service.parse_envelope({
        "sequence_id": 111, "commands": [command],
    }), CombatCommandContext(
        session_code="cmd", client_id="c1", role="owner", user_id=1,
        table_lookup=lookup, save_table=save,
    ))
    assert not result.accepted
    assert result.reason == "Combat environment persistence unavailable"
    lookup.assert_not_called()
    save.assert_not_called()
    persistence.find_result.assert_not_called()
    persistence.persist_accepted.assert_not_called()
    assert CombatEngine.get_state("cmd").to_dict() == before


@pytest.mark.parametrize("command_type", ["dash", "roll_initiative", "roll_death_save", "resolve_opportunity_attack"])
@pytest.mark.parametrize("role", ["spectator", "unknown"])
async def test_noninteractive_controller_cannot_mutate_combat_or_replay_a_command(command_type, role):
    state, actor, _ = _state()
    before = state.to_dict()
    persistence = MagicMock()
    service = CombatCommandService(persistence=persistence)
    envelope = service.parse_envelope({"sequence_id": 112, "commands": [{
        "type": command_type, "actor_id": actor.combatant_id,
    }]})
    for result in (service.apply(envelope, _context(role=role)),
                   await service.apply_async(envelope, _context(role=role))):
        assert not result.accepted
        assert "interactive role" in result.reason
    persistence.find_result.assert_not_called()
    persistence.persist_accepted.assert_not_called()
    assert CombatEngine.get_state("cmd").to_dict() == before


def test_player_cannot_apply_dm_override_to_owned_actor():
    state, actor, _target = _state()
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 20,
        "commands": [{
            "type": "dm_override",
            "actor_id": actor.combatant_id,
            "override_type": "set_hp",
            "value": 5,
        }],
    })

    result = service.apply(envelope, _context(role="player"))

    assert result.accepted is False
    assert result.reason == "DMs only"
    assert CombatEngine.get_state("cmd").combatants[0].hp == 20


def test_dm_override_applies_outside_actor_turn():
    state, actor, target = _state()
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 21,
        "commands": [{
            "type": "dm_override",
            "actor_id": target.combatant_id,
            "override_type": "set_hp",
            "value": 7,
        }],
    })

    result = service.apply(envelope, _context(role="owner"))

    assert result.accepted is True
    assert result.applied[0]["result"] == {
        "override_type": "set_hp",
        "combatant_id": target.combatant_id,
        "hp": 7,
    }
    assert CombatEngine.get_state("cmd").combatants[1].hp == 7
    assert CombatEngine.get_state("cmd").get_current_combatant().combatant_id == actor.combatant_id


def test_dm_override_batch_updates_resources_atomically():
    state, actor, target = _state()
    target.temp_hp = 5
    target.has_action = False
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 22,
        "commands": [
            {
                "type": "dm_override",
                "actor_id": target.combatant_id,
                "override_type": "apply_damage",
                "value": 8,
                "damage_type": "force",
            },
            {
                "type": "dm_override",
                "actor_id": target.combatant_id,
                "override_type": "set_temp_hp",
                "value": 3,
            },
            {
                "type": "dm_override",
                "actor_id": target.combatant_id,
                "override_type": "grant_resource",
                "resource": "action",
            },
            {
                "type": "dm_override",
                "actor_id": target.combatant_id,
                "override_type": "grant_resource",
                "resource": "movement",
                "value": 10,
            },
        ],
    })

    result = service.apply(envelope, _context(role="owner"))

    updated = CombatEngine.get_state("cmd").combatants[1]
    assert result.accepted is True
    assert updated.hp == 17
    assert updated.temp_hp == 3
    assert updated.has_action is True
    assert updated.movement_remaining == 40


def test_invalid_dm_override_rolls_back_earlier_override():
    state, actor, target = _state()
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 23,
        "commands": [
            {
                "type": "dm_override",
                "actor_id": target.combatant_id,
                "override_type": "set_hp",
                "value": 4,
            },
            {
                "type": "dm_override",
                "actor_id": target.combatant_id,
                "override_type": "grant_resource",
            },
        ],
    })

    result = service.apply(envelope, _context(role="owner"))

    assert result.accepted is False
    assert result.failed_index == 1
    assert result.reason == "resource required"
    assert CombatEngine.get_state("cmd").combatants[1].hp == 20


def test_dm_override_updates_conditions_traits_and_surprise_atomically():
    state, _actor, target = _state()
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 24,
        "commands": [
            {
                "type": "dm_override",
                "actor_id": target.combatant_id,
                "override_type": "add_condition",
                "condition_type": "poisoned",
                "duration": 2,
                "source": "trap",
            },
            {
                "type": "dm_override",
                "actor_id": target.combatant_id,
                "override_type": "set_damage_traits",
                "resistances": ["fire"],
                "vulnerabilities": ["cold"],
                "immunities": ["poison"],
            },
            {
                "type": "dm_override",
                "actor_id": target.combatant_id,
                "override_type": "set_surprised",
                "surprised": True,
            },
        ],
    })

    result = service.apply(envelope, _context(role="owner"))

    updated = CombatEngine.get_state("cmd").combatants[1]
    assert result.accepted is True
    assert updated.conditions[0].condition_type.value == "poisoned"
    assert updated.conditions[0].duration_remaining == 2
    assert updated.conditions[0].source == "trap"
    assert updated.damage_resistances == ["fire"]
    assert updated.damage_vulnerabilities == ["cold"]
    assert updated.damage_immunities == ["poison"]
    assert updated.surprised is True


def test_dm_override_removes_condition_from_selected_combatant():
    state, _actor, target = _state()
    CombatEngine.add_condition("cmd", target.combatant_id, "prone")
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 25,
        "commands": [{
            "type": "dm_override",
            "actor_id": target.combatant_id,
            "override_type": "remove_condition",
            "condition_type": "prone",
        }],
    })

    result = service.apply(envelope, _context(role="owner"))

    assert result.accepted is True
    assert CombatEngine.get_state("cmd").combatants[1].conditions == []


def test_invalid_condition_rolls_back_earlier_trait_override():
    state, _actor, target = _state()
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 26,
        "commands": [
            {
                "type": "dm_override",
                "actor_id": target.combatant_id,
                "override_type": "set_damage_traits",
                "resistances": ["fire"],
            },
            {
                "type": "dm_override",
                "actor_id": target.combatant_id,
                "override_type": "add_condition",
                "condition_type": "not-a-condition",
            },
        ],
    })

    result = service.apply(envelope, _context(role="owner"))

    assert result.accepted is False
    assert result.failed_index == 1
    assert result.reason == "Unknown condition: not-a-condition"
    assert CombatEngine.get_state("cmd").combatants[1].damage_resistances == []


@pytest.mark.parametrize('auto_sort', [False, True])
def test_player_rolls_owned_initiative_outside_their_turn(auto_sort, monkeypatch):
    monkeypatch.setattr(CombatEngine, 'persist', lambda _session: None)
    state, actor, target = _state()
    actor.initiative = 15
    actor.has_action = False
    state.settings.auto_sort_initiative = auto_sort
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 27,
        "commands": [{
            "type": "roll_initiative",
            "actor_id": target.combatant_id,
        }],
    })

    with patch('service.combat_engine.DiceEngine.roll',
               return_value=DiceRollResult(formula='1d20', rolls=[20], modifier=0, total=20)):
        result = service.apply(envelope, _context(role="player", user_id=2))

    assert result.accepted is True
    assert result.applied[0]["result"]["combatant_id"] == target.combatant_id
    assert target.initiative == 20
    assert state.combatants == ([target, actor] if auto_sort else [actor, target])
    assert state.get_current_combatant() is actor
    assert not actor.has_action


def test_player_cannot_reroll_assigned_initiative():
    state, _actor, target = _state()
    target.initiative = 12
    before = state.to_dict()
    service = CombatCommandService()
    envelope = service.parse_envelope({'sequence_id': 27, 'commands': [{
        'type': 'roll_initiative', 'actor_id': target.combatant_id,
    }]})

    with patch('service.combat_engine.DiceEngine.roll') as roll:
        result = service.apply(envelope, _context(role='player', user_id=2))
        roll.assert_not_called()

    assert not result.accepted and result.reason == 'Initiative is already assigned'
    assert CombatEngine.get_state('cmd').to_dict() == before


def test_player_cannot_roll_unowned_initiative():
    state, _actor, target = _state()
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 28,
        "commands": [{
            "type": "roll_initiative",
            "actor_id": target.combatant_id,
        }],
    })

    result = service.apply(envelope, _context(role="player", user_id=99))

    assert result.accepted is False
    assert result.reason == "You do not control this combatant"
    assert target.initiative is None


def test_player_rolls_owned_death_save_outside_their_turn():
    state, _actor, target = _state()
    target.hp = 0
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 36,
        "commands": [{
            "type": "roll_death_save",
            "actor_id": target.combatant_id,
        }],
    })

    with patch("service.combat_engine.DiceEngine.roll", return_value=MagicMock(total=15)):
        result = service.apply(envelope, _context(role="player", user_id=2))

    assert result.accepted is True
    assert result.applied[0]["action_type"] == "roll_death_save"
    assert result.applied[0]["result"]["combatant_id"] == target.combatant_id
    assert result.applied[0]["result"]["result"] == "success"
    assert CombatEngine.get_state("cmd").combatants[1].death_save_successes == 1


def test_player_cannot_roll_unowned_death_save():
    state, _actor, target = _state()
    target.hp = 0
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 37,
        "commands": [{
            "type": "roll_death_save",
            "actor_id": target.combatant_id,
        }],
    })

    result = service.apply(envelope, _context(role="player", user_id=99))

    assert result.accepted is False
    assert result.reason == "You do not control this combatant"
    assert CombatEngine.get_state("cmd").combatants[1].death_save_successes == 0


def test_death_save_rejects_combatant_that_is_not_downed():
    state, _actor, target = _state()
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 38,
        "commands": [{
            "type": "roll_death_save",
            "actor_id": target.combatant_id,
        }],
    })

    result = service.apply(envelope, _context(role="owner"))

    assert result.accepted is False
    assert result.reason == "Cannot roll — combatant is not downed"
    assert CombatEngine.get_state("cmd").combatants[1].death_save_successes == 0


def test_dm_sets_initiative_and_removes_combatant_outside_turn():
    state, _actor, target = _state()
    service = CombatCommandService()
    set_result = service.apply(service.parse_envelope({
        "sequence_id": 29,
        "commands": [{
            "type": "set_initiative",
            "actor_id": target.combatant_id,
            "initiative": 18,
        }],
    }), _context(role="owner"))

    remove_result = service.apply(service.parse_envelope({
        "sequence_id": 30,
        "commands": [{
            "type": "remove_combatant",
            "actor_id": target.combatant_id,
        }],
    }), _context(role="owner"))

    assert set_result.accepted is True
    assert set_result.applied[0]["result"]["value"] == 18
    assert remove_result.accepted is True
    assert len(CombatEngine.get_state("cmd").combatants) == 1


@pytest.mark.parametrize('command_fields', [
    {'type': 'remove_combatant'},
    {'type': 'dm_override', 'override_type': 'set_hp', 'value': 0},
])
@pytest.mark.parametrize('outgoing_index', [0, 1])
async def test_losing_current_actor_starts_successor_turn(command_fields, outgoing_index, monkeypatch):
    state, first, second = _state()
    state.current_turn_index = outgoing_index
    outgoing, successor = (first, second) if outgoing_index == 0 else (second, first)
    successor.has_action = successor.has_bonus_action = successor.has_reaction = False
    successor.movement_remaining = 4
    successor.is_dodging = successor.is_disengaging = True
    successor.attacks_used_this_action = 1
    condition = ActiveCondition('one-round', ConditionType.POISONED, 'test', 'rounds', 1)
    successor.conditions = [condition]
    monkeypatch.setattr(CombatEngine, 'persist', lambda _session: None)
    service = CombatCommandService()
    command = {**command_fields, 'actor_id': outgoing.combatant_id}

    result = await service.apply_async(service.parse_envelope({
        'sequence_id': 55, 'commands': [command],
    }), _context())

    assert result.accepted
    assert state.get_current_combatant() is successor
    assert state.round_number == 1 + outgoing_index
    assert successor.conditions == ([condition] if outgoing_index == 0 else [])
    assert successor.has_action and successor.has_bonus_action and successor.has_reaction
    assert successor.movement_remaining == successor.movement_speed
    assert not successor.is_dodging and not successor.is_disengaging
    assert successor.attacks_used_this_action == 0


def test_dm_skip_turn_requires_current_actor_and_advances_turn():
    state, actor, target = _state()
    service = CombatCommandService()
    wrong_actor = service.apply(service.parse_envelope({
        "sequence_id": 31,
        "commands": [{
            "type": "skip_turn",
            "actor_id": target.combatant_id,
        }],
    }), _context(role="owner"))

    accepted = service.apply(service.parse_envelope({
        "sequence_id": 32,
        "commands": [{
            "type": "skip_turn",
            "actor_id": actor.combatant_id,
        }],
    }), _context(role="owner"))

    assert wrong_actor.accepted is False
    assert wrong_actor.reason == "Can only skip the current turn"
    assert accepted.accepted is True
    assert (
        CombatEngine.get_state("cmd").get_current_combatant().combatant_id
        == target.combatant_id
    )


def test_player_cannot_remove_combatant():
    state, actor, _target = _state()
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 33,
        "commands": [{
            "type": "remove_combatant",
            "actor_id": actor.combatant_id,
        }],
    })

    result = service.apply(envelope, _context(role="player", user_id=1))

    assert result.accepted is False
    assert result.reason == "DMs only"
    assert len(CombatEngine.get_state("cmd").combatants) == 2


def test_player_cannot_revert_combat_action():
    state, actor, _target = _state()
    persistence = MagicMock()
    persistence.requester_key.return_value = "user:1"
    persistence.find_result.return_value = None
    service = CombatCommandService(persistence=persistence)
    envelope = service.parse_envelope({
        "sequence_id": 39,
        "commands": [{
            "type": "revert_action",
            "actor_id": "__dm__",
        }],
    })

    result = service.apply(envelope, _context(role="player", user_id=1))

    assert result.accepted is False
    assert result.reason == "DMs only"
    persistence.last_action.assert_not_called()


def test_dm_revert_rejects_empty_journal():
    state, actor, _target = _state()
    persistence = MagicMock()
    persistence.requester_key.return_value = "user:1"
    persistence.find_result.return_value = None
    persistence.last_action.return_value = None
    service = CombatCommandService(persistence=persistence)
    envelope = service.parse_envelope({
        "sequence_id": 40,
        "commands": [{
            "type": "revert_action",
            "actor_id": "__dm__",
        }],
    })

    result = service.apply(envelope, _context(role="owner"))

    assert result.accepted is False
    assert result.reason == "Nothing to revert"
    persistence.persist_accepted.assert_not_called()


def test_dm_revert_restores_prior_state_and_persists_revert():
    state, actor, _target = _state()
    state.state_version = 3
    state_before_damage = state.to_dict()
    actor.hp = 7
    state.state_version = 4
    persistence = MagicMock()
    persistence.requester_key.return_value = "user:1"
    persistence.find_result.return_value = None
    persistence.last_action.return_value = CombatJournalEntry(
        command_type="dm_override",
        state_before=state_before_damage,
        state_version=4,
    )

    def persist(**kwargs):
        result = dict(kwargs["result_payload"])
        result["state_version"] = 5
        if isinstance(result.get("combat"), dict):
            result["combat"] = dict(result["combat"])
            result["combat"]["state_version"] = 5
        return PersistedCombatCommand(result=result, state_version=5)

    persistence.persist_accepted.side_effect = persist
    service = CombatCommandService(persistence=persistence)
    envelope = service.parse_envelope({
        "sequence_id": 41,
        "commands": [{
            "type": "revert_action",
            "actor_id": "__dm__",
        }],
    })

    result = service.apply(envelope, _context(role="owner"))

    persisted = persistence.persist_accepted.call_args.kwargs
    live_state = CombatEngine.get_state("cmd")
    assert result.accepted is True
    assert result.applied[0]["action_type"] == "revert_action"
    assert result.applied[0]["actor_id"] is None
    assert result.applied[0]["result"]["reverted"] is True
    assert result.applied[0]["result"]["reverted_command_type"] == "dm_override"
    assert live_state.combatants[0].hp == 20
    assert live_state.state_version == 5
    assert persisted["command_type"] == "revert_action"
    assert persisted["actor_id"] is None
    assert persisted["state_before"]["combatants"][0]["hp"] == 7
    assert persisted["state_after"]["combatants"][0]["hp"] == 20


def test_dm_resolves_supported_opportunity_attack_outside_the_actors_turn():
    state, target, attacker = _state()
    persistence = MagicMock()
    persistence.requester_key.return_value = "user:2"
    persistence.find_result.return_value = None

    def persist(**kwargs):
        result = dict(kwargs["result_payload"])
        result["state_version"] = 6
        if isinstance(result.get("combat"), dict):
            result["combat"] = dict(result["combat"])
            result["combat"]["state_version"] = 6
        return PersistedCombatCommand(result=result, state_version=6)

    persistence.persist_accepted.side_effect = persist
    service = CombatCommandService(persistence=persistence)
    envelope = service.parse_envelope({
        "sequence_id": 42,
        "commands": [{
            "type": "resolve_opportunity_attack",
            "actor_id": attacker.combatant_id,
            "target_id": target.combatant_id,
            "action_id": _action(attacker),
        }],
    })

    with patch("service.combat_action_commands.AttackResolver") as resolver:
        resolver.return_value.resolve_attack.return_value = AttackResult(
            hit=True,
            damage_dealt=5,
            reason="Hit",
        )
        result = service.apply(envelope, _context(role="owner", user_id=2))

    persisted = persistence.persist_accepted.call_args.kwargs
    live_state = CombatEngine.get_state("cmd")
    assert result.accepted is True
    assert result.applied[0]["action_type"] == "resolve_opportunity_attack"
    assert result.applied[0]["result"]["hit"] is True
    assert live_state.combatants[1].has_reaction is False
    assert live_state.combatants[0].hp == 15
    assert persisted["command_type"] == "resolve_opportunity_attack"
    assert persisted["state_before"]["combatants"][1]["has_reaction"] is True
    assert persisted["state_after"]["combatants"][1]["has_reaction"] is False
    assert persisted["state_before"]["combatants"][0]["hp"] == 20
    assert persisted["state_after"]["combatants"][0]["hp"] == 15


def test_opportunity_attack_pass_does_not_spend_reaction():
    state, target, attacker = _state()
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 43,
        "commands": [{
            "type": "resolve_opportunity_attack",
            "actor_id": attacker.combatant_id,
            "target_id": target.combatant_id,
            "use_reaction": False,
        }],
    })

    result = service.apply(envelope, _context(role="player", user_id=2))

    assert result.accepted is True
    assert result.applied[0]["result"]["passed"] is True
    assert CombatEngine.get_state("cmd").combatants[1].has_reaction is True
    assert CombatEngine.get_state("cmd").combatants[0].hp == 20


def test_player_cannot_resolve_unowned_opportunity_attack():
    state, target, attacker = _state()
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 44,
        "commands": [{
            "type": "resolve_opportunity_attack",
            "actor_id": attacker.combatant_id,
            "target_id": target.combatant_id,
        }],
    })

    result = service.apply(envelope, _context(role="player", user_id=99))

    assert result.accepted is False
    assert result.reason == "You do not control this combatant"
    assert CombatEngine.get_state("cmd").combatants[1].has_reaction is True


def test_opportunity_attack_persistence_failure_rolls_back_reaction_and_damage():
    state, target, attacker = _state()
    persistence = MagicMock()
    persistence.requester_key.return_value = "user:2"
    persistence.find_result.return_value = None
    persistence.persist_accepted.side_effect = RuntimeError("database unavailable")
    service = CombatCommandService(persistence=persistence)
    envelope = service.parse_envelope({
        "sequence_id": 45,
        "commands": [{
            "type": "resolve_opportunity_attack",
            "actor_id": attacker.combatant_id,
            "target_id": target.combatant_id,
            "action_id": _action(attacker),
        }],
    })

    with patch("service.attack_resolver.AttackResolver") as resolver:
        resolver.return_value.resolve_attack.return_value = AttackResult(
            hit=True,
            damage_dealt=5,
            reason="Hit",
        )
        result = service.apply(envelope, _context(role="owner", user_id=2))

    live_state = CombatEngine.get_state("cmd")
    assert result.accepted is False
    assert result.reason == "Failed to persist combat command"
    assert live_state.combatants[1].has_reaction is True
    assert live_state.combatants[0].hp == 20


def test_dm_configures_ai_and_restores_spell_slot_atomically():
    state, _actor, target = _state()
    target.ai_enabled = False
    target.ai_behavior = "tactical"
    target.spell_slots = {1: 0}
    target.spell_slots_max = {1: 2}
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 34,
        "commands": [
            {
                "type": "dm_override",
                "actor_id": target.combatant_id,
                "override_type": "configure_ai",
                "ai_enabled": True,
                "ai_behavior": "defensive",
            },
            {
                "type": "dm_override",
                "actor_id": target.combatant_id,
                "override_type": "restore_spell_slot",
                "slot_level": 1,
            },
        ],
    })

    result = service.apply(envelope, _context(role="owner"))

    updated = CombatEngine.get_state("cmd").combatants[1]
    assert result.accepted is True
    assert updated.ai_enabled is True
    assert updated.ai_behavior == "defensive"
    assert updated.spell_slots[1] == 1


def test_invalid_ai_behavior_rolls_back_spell_slot_restore():
    state, _actor, target = _state()
    target.spell_slots = {1: 0}
    target.spell_slots_max = {1: 1}
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 35,
        "commands": [
            {
                "type": "dm_override",
                "actor_id": target.combatant_id,
                "override_type": "restore_spell_slot",
                "slot_level": 1,
            },
            {
                "type": "dm_override",
                "actor_id": target.combatant_id,
                "override_type": "configure_ai",
                "ai_behavior": "chaotic-random",
            },
        ],
    })

    result = service.apply(envelope, _context(role="owner"))

    assert result.accepted is False
    assert result.failed_index == 1
    assert result.reason == "Unknown AI behavior: chaotic-random"
    assert CombatEngine.get_state("cmd").combatants[1].spell_slots[1] == 0


def test_command_batch_rolls_back_when_later_command_fails():
    state, actor, _target = _state()
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 2,
        "commands": [
            {"type": "dash", "actor_id": actor.combatant_id},
            {"type": "attack", "actor_id": actor.combatant_id},
        ],
    })

    result = service.apply(envelope, _context(role="owner"))
    restored_actor = CombatEngine.get_state("cmd").combatants[0]

    assert result.accepted is False
    assert result.failed_index == 1
    assert result.reason == "target_id required"
    assert restored_actor.has_action is True
    assert restored_actor.movement_remaining == 30


async def test_planned_move_attack_end_turn_resolves_as_one_batch():
    state, actor, target = _state()
    move_sprite = AsyncMock(return_value={"success": True, "message": "ok"})
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 3,
        "commands": [
            {
                "type": "move",
                "actor_id": actor.entity_id,
                "table_id": "t1",
                "from_x": 0,
                "from_y": 0,
                "target_x": 64,
                "target_y": 0,
                "cost_ft": 10,
            },
            {
                "type": "attack",
                "actor_id": actor.combatant_id,
                "target_id": target.combatant_id,
                "action_id": _action(actor),
            },
            {
                "type": "end_turn",
                "actor_id": actor.combatant_id,
            },
        ],
    })

    context = CombatCommandContext(
        session_code="cmd",
        client_id="c1",
        role="player",
        user_id=1,
        table_lookup=lambda _: _table(),
        move_sprite=move_sprite,
        validate_move=lambda *_args: {
            "success": True,
            "movement_cost": 10,
            "opportunity_attack_triggers": [],
        },
    )
    with patch.object(CombatEngine, "apply_damage", return_value={"new_hp": 15}):
        with patch("service.attack_resolver.AttackResolver") as resolver:
            resolver.return_value.resolve_attack.return_value = AttackResult(
                hit=True,
                damage_dealt=5,
            )
            result = await service.apply_async(envelope, context)

    current_state = CombatEngine.get_state("cmd")
    assert result.accepted is True
    assert [item["action_type"] for item in result.applied] == [
        "move",
        "attack",
        "end_turn",
    ]
    assert current_state.combatants[0].movement_remaining == 20
    assert current_state.combatants[0].has_action is False
    assert current_state.get_current_combatant().combatant_id == target.combatant_id
    move_sprite.assert_awaited_once()


def test_planned_spell_consumes_action_and_spell_slot():
    state, caster, target = _state()
    caster.spell_slots = {1: 1}
    caster.spell_slots_max = {1: 1}
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 4,
        "commands": [{
            "type": "cast_spell",
            "actor_id": caster.combatant_id,
            "action_id": _action(caster, "spell"),
            "target_ids": [target.combatant_id],
        }],
    })

    result = service.apply(envelope, _context(role="player"))

    current_caster = CombatEngine.get_state("cmd").combatants[0]
    assert result.accepted is True
    assert result.applied[0]["action_type"] == "cast_spell"
    assert current_caster.has_action is False
    assert current_caster.spell_slots[1] == 0


async def test_move_command_rejects_failed_validation_before_moving_token():
    state, actor, _target = _state()
    move_sprite = AsyncMock(return_value={"success": True, "message": "ok"})
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 6,
        "commands": [{
            "type": "move",
            "actor_id": actor.combatant_id,
            "table_id": "t1",
            "from_x": 0,
            "from_y": 0,
            "target_x": 64,
            "target_y": 0,
            "cost_ft": 10,
        }],
    })

    result = await service.apply_async(envelope, CombatCommandContext(
        session_code="cmd",
        client_id="c1",
        role="player",
        user_id=1,
        move_sprite=move_sprite,
        validate_move=lambda *_args: {
            "success": False,
            "message": "Path blocked",
            "movement_cost": 10,
        },
    ))

    assert result.accepted is False
    assert result.reason == "Path blocked"
    assert CombatEngine.get_state("cmd").combatants[0].movement_remaining == 30
    move_sprite.assert_not_awaited()


@pytest.mark.parametrize('condition,hp,defeated', [
    (ConditionType.STUNNED, 20, False),
    (ConditionType.UNCONSCIOUS, 20, False),
    (ConditionType.GRAPPLED, 20, False),
    (ConditionType.RESTRAINED, 20, False),
    (None, 0, False),
    (None, 20, True),
])
async def test_ineligible_combat_movement_rejects_before_validating_route(condition, hp, defeated):
    state, actor, _ = _state()
    state.settings.skip_defeated = False
    actor.hp = hp
    actor.is_defeated = defeated
    if condition is not None:
        actor.conditions = [ActiveCondition('blocking', condition, 'test', 'permanent')]
    before = state.to_dict()
    validator = MagicMock(return_value={'success': True, 'movement_cost': 5, 'opportunity_attacks_enabled': False})
    move_sprite = AsyncMock(return_value={'success': True})
    service = CombatCommandService()
    envelope = service.parse_envelope({'sequence_id': 186, 'commands': [{
        'type': 'move', 'actor_id': actor.combatant_id, 'table_id': state.table_id,
        'from_x': 0, 'from_y': 0, 'target_x': 50, 'target_y': 0,
    }]})

    rejected = await service.apply_async(envelope, replace(
        _context(role='player'), validate_move=validator, move_sprite=move_sprite,
    ))

    assert not rejected.accepted and rejected.reason == 'Combatant cannot move'
    assert CombatEngine.get_state('cmd').to_dict() == before
    validator.assert_not_called()
    move_sprite.assert_not_awaited()


@pytest.mark.parametrize('kind,condition', [
    ('dash', ConditionType.STUNNED),
    ('dash', ConditionType.GRAPPLED),
    ('dodge', ConditionType.INCAPACITATED),
    ('disengage', ConditionType.PETRIFIED),
])
def test_ineligible_utility_does_not_spend_resources_or_block_end_turn(kind, condition, monkeypatch):
    monkeypatch.setattr(CombatEngine, 'persist', lambda _session: None)
    state, actor, successor = _state()
    actor.conditions = [ActiveCondition('blocking', condition, 'test', 'permanent')]
    before = state.to_dict()
    service = CombatCommandService()
    context = _context(role='player')
    rejected = service.apply(service.parse_envelope({'sequence_id': 187, 'commands': [{
        'type': kind, 'actor_id': actor.combatant_id,
    }]}), context)
    assert not rejected.accepted
    assert CombatEngine.get_state('cmd').to_dict() == before

    ended = service.apply(service.parse_envelope({'sequence_id': 188, 'commands': [{
        'type': 'end_turn', 'actor_id': actor.combatant_id,
    }]}), context)
    assert ended.accepted
    assert CombatEngine.get_state('cmd').is_combatant_turn(successor.combatant_id)


async def test_untrusted_warning_metadata_cannot_create_reactions_between_party_members():
    state, actor, target = _state()
    move_sprite = AsyncMock(return_value={"success": True, "message": "ok"})
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 9,
        "commands": [{
            "type": "move",
            "actor_id": actor.combatant_id,
            "table_id": "t1",
            "from_x": 0,
            "from_y": 0,
            "target_x": 64,
            "target_y": 0,
            "cost_ft": 10,
        }],
    })

    result = await service.apply_async(envelope, CombatCommandContext(
        session_code="cmd",
        client_id="c1",
        role="player",
        user_id=1,
        move_sprite=move_sprite,
        validate_move=lambda *_args: {
            "success": True,
            "movement_cost": 10,
            "opportunity_attack_triggers": [{
                "combatant_id": target.combatant_id,
                "name": target.name,
            }],
        },
    ))

    assert result.accepted is True
    assert CombatEngine.get_state("cmd").pending_movement is None
    assert CombatEngine.get_state("cmd").combatants[0].movement_remaining == 20
    move_sprite.assert_awaited_once()


async def test_move_command_applies_after_confirming_opportunity_attack_warning():
    state, actor, target = _state()
    move_sprite = AsyncMock(return_value={"success": True, "message": "ok"})
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 10,
        "commands": [{
            "type": "move",
            "actor_id": actor.combatant_id,
            "table_id": "t1",
            "from_x": 0,
            "from_y": 0,
            "target_x": 64,
            "target_y": 0,
            "cost_ft": 10,
            "confirm_opportunity_attacks": True,
        }],
    })

    result = await service.apply_async(envelope, CombatCommandContext(
        session_code="cmd",
        client_id="c1",
        role="player",
        user_id=1,
        move_sprite=move_sprite,
        validate_move=lambda *_args: {
            "success": True,
            "movement_cost": 10,
            "opportunity_attack_triggers": [{
                "combatant_id": target.combatant_id,
                "name": target.name,
            }],
        },
    ))

    assert result.accepted is True
    assert CombatEngine.get_state("cmd").combatants[0].movement_remaining == 20
    move_sprite.assert_awaited_once()


async def test_move_command_spends_movement_and_moves_token():
    state, actor, _target = _state()
    move_sprite = AsyncMock(return_value={"success": True, "message": "ok"})
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 4,
        "commands": [{
            "type": "move",
            "actor_id": actor.combatant_id,
            "table_id": "t1",
            "from_x": 0,
            "from_y": 0,
            "target_x": 64,
            "target_y": 0,
            "cost_ft": 1,
        }],
    })

    result = await service.apply_async(envelope, CombatCommandContext(
        session_code="cmd",
        client_id="c1",
        role="player",
        user_id=1,
        move_sprite=move_sprite,
        validate_move=lambda *_args: {"success": True, "movement_cost": 10},
    ))

    assert result.accepted is True
    assert CombatEngine.get_state("cmd").combatants[0].movement_remaining == 20
    assert result.applied[0]["result"]["cost_ft"] == 10
    assert result.applied[0]["result"]["declared_cost_ft"] == 1
    assert CombatEngine.get_state("cmd").action_log[-1].action_type == "move"
    assert CombatEngine.get_state("cmd").action_log[-1].state_before["movement_remaining"] == 30
    move_sprite.assert_awaited_once()


async def test_move_command_rolls_back_token_move_when_later_command_fails():
    state, actor, _target = _state()
    move_sprite = AsyncMock(return_value={"success": True, "message": "ok"})
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 5,
        "commands": [
            {
                "type": "move",
                "actor_id": actor.combatant_id,
                "table_id": "t1",
                "from_x": 0,
                "from_y": 0,
                "target_x": 64,
                "target_y": 0,
                "cost_ft": 10,
            },
            {"type": "attack", "actor_id": actor.combatant_id},
        ],
    })

    result = await service.apply_async(envelope, CombatCommandContext(
        session_code="cmd",
        client_id="c1",
        role="owner",
        user_id=1,
        move_sprite=move_sprite,
        validate_move=lambda *_args: {"success": True, "movement_cost": 10},
    ))
    restored_actor = CombatEngine.get_state("cmd").combatants[0]

    assert result.accepted is False
    assert result.failed_index == 1
    assert restored_actor.movement_remaining == 30
    assert move_sprite.await_count == 2
    assert move_sprite.await_args_list[1].args[2] == {"x": 64.0, "y": 0.0}
    assert move_sprite.await_args_list[1].args[3] == {"x": 0.0, "y": 0.0}


def test_end_turn_command_advances_to_next_combatant():
    state, actor, target = _state()
    service = CombatCommandService()
    envelope = service.parse_envelope({
        "sequence_id": 3,
        "commands": [{"type": "end_turn", "actor_id": actor.combatant_id}],
    })

    result = service.apply(envelope, _context(role="player"))

    assert result.accepted is True
    assert CombatEngine.get_state("cmd").get_current_combatant().combatant_id == target.combatant_id


@pytest.mark.parametrize('kind', ['help', 'hide'])
async def test_unsupported_utility_does_not_spend_or_persist(kind):
    state, actor, _ = _state()
    before = state.to_dict()
    persistence = MagicMock()
    persistence.find_result.return_value = None
    service = CombatCommandService(persistence=persistence)
    envelope = service.parse_envelope({'sequence_id': 189, 'commands': [{
        'type': kind, 'actor_id': actor.combatant_id,
    }]})

    result = await service.apply_async(envelope, _context(role='player'))

    assert not result.accepted
    assert result.reason == f'Unsupported combat utility: {kind}'
    assert CombatEngine.get_state('cmd').to_dict() == before
    persistence.persist_accepted.assert_not_called()


def test_invalid_payload_is_rejected_before_application():
    service = CombatCommandService()

    try:
        service.parse_envelope({"sequence_id": 1, "commands": []})
    except Exception as exc:
        assert "commands" in str(exc)
    else:
        raise AssertionError("Expected validation error")


def test_accepted_command_is_persisted_with_before_and_after_snapshots():
    state, actor, _target = _state()
    persistence = MagicMock()
    persistence.requester_key.return_value = "user:1"
    persistence.find_result.return_value = None

    def persist(**kwargs):
        result = dict(kwargs["result_payload"])
        result["state_version"] = 1
        return PersistedCombatCommand(result=result, state_version=1)

    persistence.persist_accepted.side_effect = persist
    service = CombatCommandService(persistence=persistence)
    envelope = service.parse_envelope({
        "sequence_id": 14,
        "commands": [{"type": "dash", "actor_id": actor.combatant_id}],
    })

    result = service.apply(envelope, _context(role="player"))

    persisted = persistence.persist_accepted.call_args.kwargs
    assert result.accepted is True
    assert result.state_version == 1
    assert CombatEngine.get_state("cmd").state_version == 1
    assert persisted["state_before"]["combatants"][0]["has_action"] is True
    assert persisted["state_after"]["combatants"][0]["has_action"] is False
    assert persisted["command_type"] == "dash"
    assert persisted["requester_key"] == "user:1"


def test_duplicate_command_returns_stored_result_without_mutating_state():
    state, actor, _target = _state()
    persistence = MagicMock()
    persistence.requester_key.return_value = "user:1"
    persistence.find_result.return_value = PersistedCombatCommand(
        result={
            "accepted": True,
            "sequence_id": 15,
            "applied": [{"action_type": "dash", "actor_id": actor.combatant_id}],
            "combat": state.to_dict(),
            "state_version": 3,
        },
        state_version=3,
        duplicate=True,
        command_payload=CombatCommandService().parse_envelope({
            "sequence_id": 15,
            "commands": [{"type": "dash", "actor_id": actor.combatant_id}],
        }).model_dump(mode="json"),
    )
    service = CombatCommandService(persistence=persistence)
    envelope = service.parse_envelope({
        "sequence_id": 15,
        "commands": [{"type": "dash", "actor_id": actor.combatant_id}],
    })

    result = service.apply(envelope, _context(role="player"))

    assert result.accepted is True
    assert result.duplicate is True
    assert result.state_version == 3
    assert CombatEngine.get_state("cmd").combatants[0].has_action is True
    persistence.persist_accepted.assert_not_called()


async def test_persistence_failure_rolls_back_combat_and_token_movement():
    state, actor, _target = _state()
    move_sprite = AsyncMock(return_value={"success": True, "message": "ok"})
    persistence = MagicMock()
    persistence.requester_key.return_value = "user:1"
    persistence.find_result.return_value = None
    persistence.persist_accepted.side_effect = RuntimeError("database unavailable")
    service = CombatCommandService(persistence=persistence)
    envelope = service.parse_envelope({
        "sequence_id": 16,
        "commands": [{
            "type": "move",
            "actor_id": actor.combatant_id,
            "table_id": "t1",
            "from_x": 0,
            "from_y": 0,
            "target_x": 64,
            "target_y": 0,
            "cost_ft": 10,
        }],
    })

    result = await service.apply_async(
        envelope,
        CombatCommandContext(
            session_code="cmd",
            client_id="c1",
            role="player",
            user_id=1,
            move_sprite=move_sprite,
            validate_move=lambda *_args: {"success": True, "movement_cost": 10},
        ),
    )

    assert result.accepted is False
    assert result.reason == "Failed to persist combat command"
    assert CombatEngine.get_state("cmd").combatants[0].movement_remaining == 30
    assert move_sprite.await_count == 2


async def test_async_duplicate_lookup_and_journal_write_run_off_event_loop():
    state, actor, _target = _state()
    event_loop_thread = threading.get_ident()
    worker_threads = {}
    persistence = MagicMock()
    persistence.requester_key.return_value = "user:1"

    def find_result(*_args):
        worker_threads["find"] = threading.get_ident()
        return None

    def persist_accepted(**kwargs):
        worker_threads["persist"] = threading.get_ident()
        result = dict(kwargs["result_payload"])
        result["state_version"] = 1
        return PersistedCombatCommand(result=result, state_version=1)

    persistence.find_result.side_effect = find_result
    persistence.persist_accepted.side_effect = persist_accepted
    service = CombatCommandService(persistence=persistence)
    envelope = service.parse_envelope({
        "sequence_id": 301,
        "commands": [{"type": "dash", "actor_id": actor.combatant_id}],
    })

    result = await service.apply_async(envelope, _context(role="player"))

    assert result.accepted is True
    assert set(worker_threads) == {"find", "persist"}
    assert all(thread_id != event_loop_thread for thread_id in worker_threads.values())
    assert state.state_version == 1


async def test_slow_combat_persistence_does_not_block_event_loop():
    _state_value, actor, _target = _state()
    started = threading.Event()
    release = threading.Event()
    persistence = MagicMock()
    persistence.requester_key.return_value = "user:1"
    persistence.find_result.return_value = None

    def persist_accepted(**kwargs):
        started.set()
        release.wait(timeout=2)
        return PersistedCombatCommand(
            result=kwargs["result_payload"],
            state_version=1,
        )

    persistence.persist_accepted.side_effect = persist_accepted
    service = CombatCommandService(persistence=persistence)
    envelope = service.parse_envelope({
        "sequence_id": 305,
        "commands": [{"type": "dash", "actor_id": actor.combatant_id}],
    })
    task = asyncio.create_task(
        service.apply_async(envelope, _context(role="player"))
    )
    try:
        for _ in range(100):
            if started.is_set():
                break
            await asyncio.sleep(0.001)

        assert started.is_set()
        await asyncio.sleep(0)
        assert not task.done()
    finally:
        release.set()

    result = await task
    assert result.accepted is True


async def test_async_combat_callbacks_run_off_event_loop():
    CombatEngine._active.pop("cmd", None)
    event_loop_thread = threading.get_ident()
    worker_threads = {}
    table = MagicMock()
    table.difficult_terrain_cells = set()

    def save_table(_table_id):
        worker_threads["save_table"] = threading.get_ident()
        return None

    terrain_service = CombatCommandService()
    terrain_result = await terrain_service.apply_async(
        terrain_service.parse_envelope({
            "sequence_id": 302,
            "commands": [{
                "type": "set_terrain",
                "actor_id": "__dm__",
                "table_id": "t1",
                "cells": [[1, 2]],
            }],
        }),
        CombatCommandContext(
            session_code="cmd",
            client_id="c1",
            role="owner",
            user_id=1,
            table_lookup=lambda _table_id: table,
            save_table=save_table,
        ),
    )

    CombatEngine._active.pop("cmd", None)

    def build_combatants(_table_id, _entity_ids, combatants):
        worker_threads["build_combatants"] = threading.get_ident()
        return [{**combatant, 'hp': 20, 'max_hp': 20} for combatant in combatants]

    persistence = MagicMock()
    persistence.requester_key.return_value = "user:1"
    persistence.find_result.return_value = None
    persistence.persist_accepted.side_effect = lambda **kwargs: PersistedCombatCommand(
        result=kwargs["result_payload"],
        state_version=1,
    )
    start_service = CombatCommandService(persistence=persistence)
    start_result = await start_service.apply_async(
        start_service.parse_envelope({
            "sequence_id": 303,
            "commands": [{
                "type": "start_combat",
                "actor_id": "__dm__",
                "table_id": "t1",
                "combatants": [{"entity_id": "sprite-1", "name": "Ada"}],
            }],
        }),
        CombatCommandContext(
            session_code="cmd",
            client_id="c1",
            role="owner",
            user_id=1,
            build_combatants=build_combatants,
        ),
    )

    state = CombatEngine.get_state("cmd")
    actor = state.combatants[0]

    def validate_move(*_args):
        worker_threads["validate_move"] = threading.get_ident()
        return {"success": True, "movement_cost": 5}

    move_result = await start_service.apply_async(
        start_service.parse_envelope({
            "sequence_id": 304,
            "commands": [{
                "type": "move",
                "actor_id": actor.combatant_id,
                "table_id": "t1",
                "from_x": 0,
                "from_y": 0,
                "target_x": 10,
                "target_y": 0,
            }],
        }),
        CombatCommandContext(
            session_code="cmd",
            client_id="c1",
            role="owner",
            user_id=1,
            move_sprite=AsyncMock(return_value={"success": True, "message": "ok"}),
            validate_move=validate_move,
        ),
    )

    assert terrain_result.accepted is True
    assert start_result.accepted is True
    assert move_result.accepted is True
    assert set(worker_threads) == {
        "save_table",
        "build_combatants",
        "validate_move",
    }
    assert all(thread_id != event_loop_thread for thread_id in worker_threads.values())
