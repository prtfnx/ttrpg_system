"""Terrain and cover changes belong to combat's acceptance transaction."""
import json
import time
from unittest.mock import AsyncMock

import pytest
from core_table.protocol import Message, MessageType
from core_table.table import CoverZone
from database import crud, models
from service import combat_persistence_service as persistence_module
from service.combat_engine import CombatEngine
from service.combat_environment import CombatEnvironmentDraft, stage_combat_environment
from tests.unit.test_combat_movement_transaction import game as game
from tests.unit.test_combat_movement_transaction import lose_commit_response


def test_environment_draft_writes_and_publishes_only_its_fields(game):
    draft = CombatEnvironmentDraft(game.table)
    zone = CoverZone.from_dict({"zone_id": "crate", "shape_type": "rect", "coords": [100, 50, 20, 40]})
    draft.cover_zones.append(zone)
    draft.difficult_terrain_cells.add((2, 1))
    change = draft.change()

    with game.factory() as db:
        row = db.query(models.VirtualTable).one()
        row.grid_color_hex = "#a1b2c3"
        stage_combat_environment(db, row.session_id, change)
        db.commit()
        assert row.grid_color_hex == "#a1b2c3"
        assert crud.load_difficult_terrain(row.difficult_terrain_json) == {(2, 1)}
        assert crud.load_cover_zones(row.cover_zones_json, row.table_id) == [zone]

    assert game.table.cover_zones == []
    assert game.table.difficult_terrain_cells == set()
    change.publish(game.table)
    assert game.table.cover_zones == [zone]
    assert game.table.difficult_terrain_cells == {(2, 1)}
    assert game.table.find_entity_by_sprite_id(game.hero.sprite_id) is game.hero


def test_environment_delta_rejects_stale_or_foreign_table(game):
    draft = CombatEnvironmentDraft(game.table)
    draft.difficult_terrain_cells.add((2, 1))
    change = draft.change()

    with game.factory() as db:
        row = db.query(models.VirtualTable).one()
        with pytest.raises(ValueError, match="does not belong"):
            stage_combat_environment(db, row.session_id + 1, change)
        row.difficult_terrain_json = json.dumps([[4, 4]])
        db.commit()
        with pytest.raises(ValueError, match="Terrain changed"):
            stage_combat_environment(db, row.session_id, change)
        assert crud.load_difficult_terrain(row.difficult_terrain_json) == {(4, 4)}


def terrain(game, **overrides):
    return {"type": "set_terrain", "actor_id": "__dm__", "table_id": game.state.table_id,
            "cells": [[3, 2]], **overrides}


async def test_live_edit_advances_encounter_and_publishes_terrain_to_players(game):
    game.proto.table_manager.save_table_async = AsyncMock(side_effect=AssertionError("Unexpected full-table save"))
    game.proto.session_manager.client_info["player"] = {"user_id": 999, "role": "player"}
    response = await game.command([terrain(game)])

    assert response.type == MessageType.ACTION_RESULT, response.data
    assert response.data["state_version"] == 2
    assert game.table.difficult_terrain_cells == {(3, 2)}
    player = next(message for message, client in game.delivered if client == "player"
                  and message.type == MessageType.ACTION_RESULT)
    update = player.data["applied"][0]["result"]
    assert update["occlusion_geometry"]["difficult_terrain_cells"] == [[3, 2]]
    assert Message.from_dict(player.to_dict())
    assert game.proto.table_manager.save_table_async.await_count == 0
    with game.factory() as db:
        table, success = crud.load_table_from_db(db, game.state.table_id)
        assert success and table is not None and table.difficult_terrain_cells == {(3, 2)}
        assert db.query(models.CombatEncounter).one().state_version == 2
        assert db.query(models.CombatActionJournal).count() == 2

    move = await game.command([game.move(target=200)], sequence=3)
    assert move.type == MessageType.ACTION_RESULT, move.data
    hero = next(actor for actor in move.data["combat"]["combatants"] if actor["entity_id"] == "hero")
    assert hero["movement_remaining"] == 15


async def test_live_cover_round_trip_and_duplicate_receipt(game):
    zone = {"zone_id": "crate", "shape_type": "rect", "coords": [155, 80, 20, 40], "cover_tier": "full"}
    add = {"type": "add_cover_zone", "actor_id": "__dm__", "table_id": game.state.table_id, "zone": zone}
    remove = {"type": "remove_cover_zone", "actor_id": "__dm__", "table_id": game.state.table_id, "zone_id": "crate"}
    assert (await game.command([add])).type == MessageType.ACTION_RESULT
    assert game.table.cover_zones == [CoverZone.from_dict(zone)]
    with game.factory() as db:
        table, success = crud.load_table_from_db(db, game.state.table_id)
        assert success and table is not None and table.cover_zones == game.table.cover_zones

    actors = {actor.entity_id: actor.combatant_id for actor in game.state.combatants}
    preview = await game.proto.handle_attack_preview(Message(MessageType.ATTACK_PREVIEW, {
        "attacker_id": actors["hero"], "target_id": actors["enemy"], "attack_type": "ranged",
    }), "dm")
    assert preview.type == MessageType.ATTACK_PREVIEW_RESULT
    assert preview.data["cover"] == "full" and preview.data["damage_dealt"] == 0
    blocked = await game.command([game.attack(attack_type="ranged", range_ft=30)], sequence=3)
    assert blocked.type == MessageType.ACTION_REJECTED and blocked.data["reason"] == "Target has full cover"
    state = CombatEngine.get_state(game.code)
    assert state is not None and state.state_version == 2
    assert next(actor for actor in state.combatants if actor.entity_id == "hero").actions_remaining == 1
    revert = await game.command([{"type": "revert_action", "actor_id": "__dm__"}], sequence=3)
    assert revert.type == MessageType.ACTION_REJECTED
    assert "terrain or cover controls" in revert.data["reason"]
    assert (await game.command([remove], sequence=4)).type == MessageType.ACTION_RESULT
    duplicate = await game.command([add])
    assert duplicate.type == MessageType.ACTION_RESULT and duplicate.data["duplicate"]
    assert game.table.cover_zones == []
    with game.factory() as db:
        assert db.query(models.CombatEncounter).one().state_version == 3
        assert db.query(models.CombatActionJournal).count() == 3


async def test_failed_environment_transaction_does_not_change_live_or_saved_state(game, monkeypatch):
    stage = persistence_module.stage_combat_environment

    def fail(db, session_id, change):
        stage(db, session_id, change)
        db.flush()
        assert db.query(models.CombatActionJournal).count() == 2
        assert db.query(models.VirtualTable).one().difficult_terrain_json == "[[3, 2]]"
        assert game.table.difficult_terrain_cells == set()
        raise RuntimeError("Failed after staging the environment")

    monkeypatch.setattr(persistence_module, "stage_combat_environment", fail)
    assert (await game.command([terrain(game)])).type == MessageType.ACTION_REJECTED
    state = CombatEngine.get_state(game.code)
    assert state is not None and state.state_version == 1
    assert game.table.difficult_terrain_cells == set()
    with game.factory() as db:
        assert db.query(models.CombatActionJournal).count() == 1
        assert crud.load_difficult_terrain(db.query(models.VirtualTable).one().difficult_terrain_json) == set()


@pytest.mark.parametrize("overrides,reason", [
    ({"table_id": "other"}, "encounter table"),
    ({"mode": "replace"}, "Unknown terrain mode"),
    ({"cells": [[1.5, 0]]}, "Invalid terrain cells"),
    ({"cells": [[True, 0]]}, "Invalid terrain cells"),
    ({"cells": [[2**31, 0]]}, "Invalid terrain cells"),
])
async def test_rejected_environment_inputs_do_not_create_receipts(game, overrides, reason):
    response = await game.command([terrain(game, **overrides)])
    assert response.type == MessageType.ACTION_REJECTED and reason in response.data["reason"]
    assert game.table.difficult_terrain_cells == set()
    with game.factory() as db:
        assert db.query(models.CombatActionJournal).count() == 1


async def test_environment_edit_waits_for_pending_reaction(game):
    game.state.pending_movement = {"movement_id": "move", "actor_id": game.state.combatants[0].combatant_id,
                                   "expires_at": time.time() + 60, "triggers": []}
    response = await game.command([terrain(game)])
    assert response.type == MessageType.ACTION_REJECTED
    assert "pending reactions" in response.data["reason"]
    state = CombatEngine.get_state(game.code)
    assert state is not None and state.pending_movement == game.state.pending_movement
    assert game.table.difficult_terrain_cells == set()


async def test_terrain_limit_checks_the_table_total_and_allows_legacy_cleanup(game):
    game.table.difficult_terrain_cells = {(col, 0) for col in range(8193)}
    with game.factory() as db:
        row = db.query(models.VirtualTable).one()
        row.difficult_terrain_json = json.dumps(sorted(game.table.difficult_terrain_cells))
        db.commit()

    remove = await game.command([terrain(game, mode="remove", cells=[[8192, 0]])])
    assert remove.type == MessageType.ACTION_RESULT
    assert len(game.table.difficult_terrain_cells) == 8192

    reject = await game.command([terrain(game, cells=[[8192, 0]])], sequence=3)
    assert reject.type == MessageType.ACTION_REJECTED and "8192" in reject.data["reason"]
    assert len(game.table.difficult_terrain_cells) == 8192
    with game.factory() as db:
        assert len(crud.load_difficult_terrain(db.query(models.VirtualTable).one().difficult_terrain_json)) == 8192
        assert db.query(models.CombatActionJournal).count() == 2


@pytest.mark.parametrize("committed", [False, True])
@pytest.mark.parametrize("edit", ["terrain", "cover"])
async def test_environment_recovery_publishes_only_proven_commit(game, monkeypatch, committed, edit):
    resolve = lose_commit_response(game, monkeypatch, committed=committed, unavailable=True)
    zone = {"zone_id": "crate", "shape_type": "rect", "coords": [100, 50, 20, 40]}
    command = terrain(game) if edit == "terrain" else {
        "type": "add_cover_zone", "actor_id": "__dm__", "table_id": game.state.table_id, "zone": zone,
    }
    unknown = await game.command([command])
    assert unknown.type == MessageType.ERROR and unknown.data["outcome"] == "unknown"
    assert game.proto._has_pending_combat()
    assert game.table.difficult_terrain_cells == set() and game.table.cover_zones == []

    monkeypatch.setattr(game.proto.combat_persistence_service, "_resolve_commit", resolve)
    await game.proto.handle_client(Message(MessageType.COMBAT_STATE_REQUEST, {}), "dm")
    assert not game.proto._has_pending_combat()
    assert game.table.difficult_terrain_cells == ({(3, 2)} if committed and edit == "terrain" else set())
    assert game.table.cover_zones == ([CoverZone.from_dict(zone)] if committed and edit == "cover" else [])

    expected = MessageType.ACTION_RESULT if committed else MessageType.ACTION_REJECTED
    receipt = next(message for message, _ in game.delivered
                   if message.type == expected and message.data.get("sequence_id") == 2)
    assert receipt.data["resync_required"]
    assert Message.from_dict(receipt.to_dict())
    if committed and edit == "terrain":
        geometry = receipt.data["applied"][0]["result"]["occlusion_geometry"]
        assert geometry["difficult_terrain_cells"] == [[3, 2]]

    retry = await game.command([command])
    assert retry.type == MessageType.ACTION_RESULT
    assert bool(retry.data.get("duplicate")) is committed
    with game.factory() as db:
        assert db.query(models.CombatEncounter).one().state_version == 2
        assert db.query(models.CombatActionJournal).count() == 2
