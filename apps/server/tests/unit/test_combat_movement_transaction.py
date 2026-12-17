"""Combat movement must not escape acceptance through an earlier table save."""
import asyncio
import copy
import json
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from core_table.dice import DiceEngine, DiceRollResult
from core_table.protocol import Message, MessageType
from core_table.server import TableManager
from core_table.session_rules import SessionRules
from database import crud, models
from service import combat_persistence_service as persistence_module
from service.combat_engine import CombatEngine
from service.combat_persistence_service import CombatPersistenceService
from service.combat_state_presenter import CombatStatePresenter
from service.protocol.base import ServerProtocol
from sqlalchemy.orm import Session, sessionmaker


@pytest.fixture
def game(test_db, test_db_engine, test_game_session, monkeypatch):
    factory = sessionmaker(bind=test_db_engine, expire_on_commit=False)
    monkeypatch.setattr("database.database.SessionLocal", factory)
    code, owner = test_game_session.session_code, test_game_session.owner_id
    manager = TableManager(test_db)
    table = manager.create_table("Combat", 1000, 1000)
    table.grid_cell_px = 50
    hero = table.add_entity({"sprite_id": "hero", "position": [100, 100], "layer": "tokens",
                             "hp": 20, "max_hp": 20, "controlled_by": [owner]})
    enemy = table.add_entity({"sprite_id": "enemy", "position": [250, 100], "layer": "tokens", "hp": 20})
    crud.save_table_to_db(test_db, table, test_game_session.id)
    state = CombatEngine.start_combat(code, str(table.table_id), [], combatants=[
        {"entity_id": hero.sprite_id, "hp": 20, "max_hp": 20, "controlled_by": [str(owner)]},
        {"entity_id": enemy.sprite_id, "hp": 20, "max_hp": 20, "armor_class": 10},
    ])
    state.current_turn_index = next(i for i, member in enumerate(state.combatants) if member.entity_id == "hero")
    persistence = CombatPersistenceService(factory)
    saved = persistence.persist_accepted(
        session_code=code, requester_key=f"user:{owner}", sequence_id=1, actor_id=None,
        command_type="start_combat", command_payload={}, result_payload={"accepted": True},
        state_before={}, state_after=state.to_dict(), created_by=owner,
    )
    state.state_version = saved.state_version
    session = SimpleNamespace(session_code=code, game_session_db_id=test_game_session.id,
                              client_info={"dm": {"user_id": owner, "role": "owner"}})
    delivered = []

    async def send(message, client_id):
        delivered.append((message, client_id))

    proto = ServerProtocol(manager, session_manager=session, transport_send=send)
    proto.combat_persistence_service = persistence
    rules = SessionRules.defaults(code)
    rules.movement_mode = "free"
    proto._rules_cache[code] = (rules, "free_roam")
    proto.actions.move_sprite = AsyncMock(side_effect=AssertionError("Combat must not save a separate move"))
    monkeypatch.setattr(DiceEngine, "roll", staticmethod(lambda formula: DiceRollResult(
        total=30 if "d20" in formula else 3, rolls=[10] if "d20" in formula else [3],
        modifier=20 if "d20" in formula else 0, formula=formula,
    )))

    def move(start=100, target=150, **fields):
        return {"type": "move", "actor_id": hero.sprite_id, "table_id": str(table.table_id),
                "from_x": start, "from_y": 100, "target_x": target, "target_y": 100, **fields}

    def attack(**fields):
        return {"type": "attack", "manual": True, "actor_id": hero.sprite_id, "target_id": enemy.sprite_id,
                "table_id": str(table.table_id), "attack_bonus": 20, "damage_formula": "1d4", "range_ft": 5, **fields}

    async def command(commands, sequence=2, **preconditions):
        request = Message(MessageType.COMBAT_COMMAND, {
            "sequence_id": sequence, "commands": commands, **preconditions,
        })
        await proto.handle_client(request, "dm")
        return next(message for message, client in reversed(delivered)
                    if client == "dm" and message.causation_id == request.message_id)

    try:
        yield SimpleNamespace(factory=factory, code=code, table=table, hero=hero, enemy=enemy,
                              proto=proto, state=state, move=move, attack=attack, command=command, delivered=delivered)
    finally:
        CombatEngine._active.pop(code, None)


def assert_rejected_unchanged(game, before):
    state = CombatEngine.get_state(game.code)
    assert state is not None and state.to_dict() == before
    assert game.hero.position == (100, 100)
    with game.factory() as db:
        assert db.query(models.Entity).filter_by(sprite_id="hero").one().position_x == 100
        assert db.query(models.CombatEncounter).one().state_version == 1
        assert db.query(models.CombatActionJournal).count() == 1
    game.proto.actions.move_sprite.assert_not_awaited()


async def test_rejected_later_action_never_writes_movement(game):
    before = copy.deepcopy(game.state.to_dict())
    response = await game.command([game.move(), game.attack(target_id="missing")])
    assert response.type == MessageType.ACTION_REJECTED and response.data["failed_index"] == 1
    assert_rejected_unchanged(game, before)


async def test_faction_edit_is_private_and_round_trips_through_the_encounter_journal(game):
    change = {'type': 'dm_override', 'actor_id': 'hero',
              'override_type': 'set_reaction_faction', 'reaction_faction': 'city-guard'}
    accepted = await game.command([change])
    assert accepted.type == MessageType.ACTION_RESULT
    CombatEngine._active.pop(game.code)
    restored = CombatEngine.restore(game.code)
    assert restored is not None and restored.state_version == 2
    assert next(actor for actor in restored.combatants if actor.entity_id == 'hero').reaction_faction == 'city-guard'
    view = CombatStatePresenter.for_client(restored, 'player')
    assert view is not None and all('reaction_faction' not in item for item in view['combatants'])

    retry = await game.command([change])
    assert retry.type == MessageType.ACTION_RESULT and retry.data['duplicate']
    reset = await game.command([{**change, 'reaction_faction': None}], sequence=3)
    assert reset.type == MessageType.ACTION_RESULT
    assert all('reaction_faction' not in item for item in reset.data['combat']['combatants'])
    with game.factory() as db:
        row = db.query(models.CombatActionJournal).filter_by(sequence_id=3).one()
        assert json.loads(row.command_payload_json)['commands'][0]['reaction_faction'] is None


async def test_existing_command_receipts_omit_unused_mechanics_extensions(game):
    command = {'type': 'dm_override', 'actor_id': 'hero', 'override_type': 'set_hp', 'value': 12}
    response = await game.command([command])
    assert response.type == MessageType.ACTION_RESULT
    with game.factory() as db:
        row = db.query(models.CombatActionJournal).filter_by(sequence_id=2).one()
        persisted = json.loads(row.command_payload_json)['commands'][0]
        assert 'reaction_faction' not in persisted
        assert 'healing_formula' not in persisted
    retry = await game.command([command])
    assert retry.type == MessageType.ACTION_RESULT and retry.data['duplicate']


async def test_healing_is_atomic_and_replay_keeps_its_committed_amount(game):
    hurt = {'type': 'dm_override', 'actor_id': 'hero', 'override_type': 'set_hp', 'value': 12}
    assert (await game.command([hurt])).type == MessageType.ACTION_RESULT
    state = CombatEngine.get_state(game.code)
    assert state is not None
    before = state.to_dict()
    heal = {'type': 'cast_spell', 'actor_id': 'hero', 'manual': True, 'effect': 'healing',
            'spell_level': 0, 'spell_name': 'Mend', 'healing_formula': '1d4', 'target_ids': ['hero']}
    rejected = await game.command([heal, game.attack(target_id='missing')], sequence=3)
    assert rejected.type == MessageType.ACTION_REJECTED
    assert CombatEngine.get_state(game.code).to_dict() == before

    accepted = await game.command([heal], sequence=4)
    assert accepted.type == MessageType.ACTION_RESULT
    CombatEngine._active.pop(game.code)
    restored = CombatEngine.restore(game.code)
    assert restored is not None
    hero = next(actor for actor in restored.combatants if actor.entity_id == 'hero')
    assert hero.hp == 15 and hero.actions_remaining == 0
    assert restored.action_log[-1].healing_done == 3

    replay = await game.command([heal], sequence=4)
    assert replay.type == MessageType.ACTION_RESULT and replay.data['duplicate']
    assert replay.data['applied'] == accepted.data['applied']
    wrong_formula = await game.command([{**heal, 'healing_formula': '1d8'}], sequence=4)
    assert wrong_formula.type == MessageType.ACTION_REJECTED
    assert hero.hp == 15


@pytest.mark.parametrize("mixed_batch", [False, True])
async def test_legacy_revert_leaves_move_and_spent_resources_intact(game, mixed_batch):
    commands = [game.move(target=200)]
    if mixed_batch:
        commands.append(game.attack())
    assert (await game.command(commands)).type == MessageType.ACTION_RESULT
    with game.factory() as db:
        db.query(models.CombatActionJournal).filter_by(sequence_id=2).one().movement_effects_json = None
        db.commit()
    before = CombatEngine.get_state(game.code)
    assert before is not None

    result = await game.command([{"type": "revert_action", "actor_id": "__dm__"}], sequence=3)

    assert result.type == MessageType.ACTION_REJECTED
    assert "no recovery data" in result.data["reason"]
    after = CombatEngine.get_state(game.code)
    assert after is not None and after.to_dict() == before.to_dict()
    assert game.hero.position == (200, 100)
    with game.factory() as db:
        assert db.query(models.Entity).filter_by(sprite_id="hero").one().position_x == 200
        assert db.query(models.CombatActionJournal).count() == 2


@pytest.mark.parametrize('mixed_batch', [False, True])
async def test_revert_restores_committed_movement_and_encounter_once_after_reload(game, mixed_batch):
    commands = [game.move(target=200)] if not mixed_batch else [game.move(), game.move(start=150, target=200), game.attack()]
    assert (await game.command(commands)).type == MessageType.ACTION_RESULT
    assert game.hero.position == (200, 100)
    CombatEngine._active.pop(game.code)
    restored = CombatEngine.restore(game.code)
    assert restored is not None and restored.state_version == 2

    undo = [{"type": "revert_action", "actor_id": "__dm__"}]
    result = await game.command(undo, sequence=3)

    assert result.type == MessageType.ACTION_RESULT, result.data
    assert result.data['state_version'] == 3
    combatants = {actor['entity_id']: actor for actor in result.data['combat']['combatants']}
    assert combatants['hero']['movement_remaining'] == 30
    assert combatants['enemy']['hp'] == 20
    assert game.hero.position == (100, 100)
    retry = await game.command(undo, sequence=3)
    assert retry.type == MessageType.ACTION_RESULT and retry.data['duplicate']
    assert (await game.command(undo, sequence=4)).type == MessageType.ACTION_REJECTED
    with game.factory() as db:
        assert db.query(models.Entity).filter_by(sprite_id='hero').one().position_x == 100
        assert db.query(models.CombatEncounter).one().state_version == 3
        assert db.query(models.CombatActionJournal).count() == 3


async def test_revert_rolls_back_all_inverse_moves_if_a_saved_destination_is_occupied(game):
    assert (await game.command([game.move(), game.move(start=150, target=200)])).type == MessageType.ACTION_RESULT
    with game.factory() as db:
        table = db.query(models.VirtualTable).one()
        db.add(models.Entity(table_id=table.id, entity_id=90, sprite_id='occupant', name='Occupant',
                             position_x=100, position_y=100, layer='tokens'))
        db.commit()

    result = await game.command([{"type": "revert_action", "actor_id": "__dm__"}], sequence=3)

    assert result.type == MessageType.ACTION_REJECTED
    state = CombatEngine.get_state(game.code)
    assert state is not None and state.state_version == 2
    assert next(actor for actor in state.combatants if actor.entity_id == 'hero').movement_remaining == 20
    assert game.hero.position == (200, 100)
    with game.factory() as db:
        assert db.query(models.Entity).filter_by(sprite_id='hero').one().position_x == 200
        assert db.query(models.CombatEncounter).one().state_version == 2
        assert db.query(models.CombatActionJournal).count() == 2


async def test_revert_preserves_a_token_position_edited_after_the_recorded_move(game):
    assert (await game.command([game.move()])).type == MessageType.ACTION_RESULT
    game.table.move_entity(game.hero.entity_id, (175, 100))
    with game.factory() as db:
        crud.save_table_to_db(db, game.table, db.query(models.GameSession).one().id)

    result = await game.command([{"type": "revert_action", "actor_id": "__dm__"}], sequence=3)

    assert result.type == MessageType.ACTION_REJECTED
    assert "changed after the recorded action" in result.data["reason"]
    assert game.hero.position == (175, 100)
    with game.factory() as db:
        assert db.query(models.Entity).filter_by(sprite_id="hero").one().position_x == 175
        assert db.query(models.CombatEncounter).one().state_version == 2
        assert db.query(models.CombatActionJournal).count() == 2


async def test_revert_rejects_a_stale_encounter_version(game):
    assert (await game.command([game.move()])).type == MessageType.ACTION_RESULT
    before = CombatEngine.get_state(game.code)
    assert before is not None
    result = await game.command(
        [{"type": "revert_action", "actor_id": "__dm__"}], sequence=3,
        combat_id=before.combat_id, expected_state_version=1,
    )
    assert result.type == MessageType.ACTION_REJECTED
    assert result.data["details"]["code"] == "combat_state_conflict"
    assert result.data["combat"]["state_version"] == 2
    assert game.hero.position == (150, 100)


async def test_failure_after_staging_movement_rolls_back_journal_and_token(game, monkeypatch):
    before = copy.deepcopy(game.state.to_dict())
    stage = persistence_module.stage_combat_movements

    def fail(db, session_id, movements):
        stage(db, session_id, movements)
        assert db.query(models.Entity).filter_by(sprite_id="hero").one().position_x == 200
        assert db.query(models.CombatActionJournal).count() == 2
        raise RuntimeError("Failed after movement and journal flush")

    monkeypatch.setattr(persistence_module, "stage_combat_movements", fail)
    response = await game.command([game.move(target=200), game.attack()])
    assert response.type == MessageType.ACTION_REJECTED
    assert_rejected_unchanged(game, before)


async def test_multiple_moves_and_attack_commit_once_and_survive_restart(game):
    commands = [game.move(), game.move(start=150, target=200), game.attack()]
    response = await game.command(commands)
    assert response.type == MessageType.ACTION_RESULT, response.data
    assert response.data["state_version"] == 2
    assert response.data["applied"][2]["result"]["damage_dealt"] == 3
    assert game.hero.position == (200, 100)
    assert game.table.find_entity_by_sprite_id("hero") is game.hero
    with game.factory() as db:
        row = db.query(models.Entity).filter_by(sprite_id="hero").one()
        assert row.position_x == 200
        restored_table, success = crud.load_table_from_db(db, str(game.table.table_id))
        assert success and restored_table is not None
        restored_hero = restored_table.find_entity_by_sprite_id("hero")
        assert restored_hero is not None and restored_hero.position == (200, 100)
        assert db.query(models.CombatActionJournal).count() == 2
    replay = await game.command(commands)
    assert replay.type == MessageType.ACTION_RESULT and replay.data["duplicate"]
    assert game.hero.position == (200, 100)
    CombatEngine._active.pop(game.code)
    restored = CombatEngine.restore(game.code)
    assert restored is not None and restored.state_version == 2
    assert next(c for c in restored.combatants if c.entity_id == "enemy").hp == 17
    assert next(c for c in restored.combatants if c.entity_id == "hero").movement_remaining == 20


async def test_movement_does_not_overwrite_durable_stats_from_another_owner(game):
    with game.factory() as db:
        db.query(models.Entity).filter_by(sprite_id="hero").one().hp = 17
        db.commit()
    response = await game.command([game.move()])
    assert response.type == MessageType.ACTION_RESULT, response.data
    with game.factory() as db:
        row = db.query(models.Entity).filter_by(sprite_id="hero").one()
        assert (row.hp, row.position_x) == (17, 150)


async def test_combat_prices_the_integer_endpoint_it_persists(game):
    response = await game.command([game.move(target=150.75, path=[[100, 100], [150.75, 100]])])
    assert response.type == MessageType.ACTION_RESULT, response.data
    move = response.data["applied"][0]["result"]
    assert move["to"] == {"x": 150, "y": 100}
    assert move["cost_ft"] == 5.0
    assert game.hero.position == (150, 100)
    with game.factory() as db:
        assert db.query(models.Entity).filter_by(sprite_id="hero").one().position_x == 150


async def test_cell_movement_persists_the_validated_endpoint_and_cost(game):
    game.proto._rules_cache[game.code][0].movement_mode = "cell"
    response = await game.command([game.move(from_x=-100, from_y=-100)])
    assert response.type == MessageType.ACTION_RESULT, response.data
    move = response.data["applied"][0]["result"]
    assert move["from"] == {"x": 100, "y": 100}
    assert move["to"] == {"x": 175, "y": 125}
    assert [list(point) for point in move["path"]] == [[100, 100], [175, 125]]
    assert move["cost_ft"] == 7.5
    assert game.hero.position == (175, 125)
    with game.factory() as db:
        row = db.query(models.Entity).filter_by(sprite_id="hero").one()
        assert (row.position_x, row.position_y) == (175, 125)


async def test_stale_durable_position_cannot_be_overwritten_by_combat(game):
    with game.factory() as db:
        db.query(models.Entity).filter_by(sprite_id="hero").one().position_x = 125
        db.commit()
    response = await game.command([game.move()])
    assert response.type == MessageType.ACTION_REJECTED
    assert game.hero.position == (100, 100)
    with game.factory() as db:
        assert db.query(models.Entity).filter_by(sprite_id="hero").one().position_x == 125
        assert db.query(models.CombatActionJournal).count() == 1


async def test_translated_polygon_geometry_commits_with_its_anchor(game):
    game.hero.obstacle_type = "polygon"
    game.hero.obstacle_data = {"vertices": [[100, 100], [110, 100], [110, 110]]}
    with game.factory() as db:
        crud.save_table_to_db(db, game.table, db.query(models.GameSession).one().id)
    response = await game.command([game.move()])
    assert response.type == MessageType.ACTION_RESULT, response.data
    expected = {"vertices": [[150, 100], [160, 100], [160, 110]]}
    assert game.hero.obstacle_data == expected
    with game.factory() as db:
        row = db.query(models.Entity).filter_by(sprite_id="hero").one()
        assert row.position_x == 150 and json.loads(row.obstacle_data) == expected


async def test_revert_restores_exact_world_geometry(game):
    original = {"vertices": [[0.1, 90], [10.1, 90]]}
    game.hero.obstacle_type = "line"
    game.hero.obstacle_data = copy.deepcopy(original)
    with game.factory() as db:
        crud.save_table_to_db(db, game.table, db.query(models.GameSession).one().id)
    assert (await game.command([game.move()])).type == MessageType.ACTION_RESULT
    assert game.hero.obstacle_data != original

    result = await game.command([{"type": "revert_action", "actor_id": "__dm__"}], sequence=3)

    assert result.type == MessageType.ACTION_RESULT, result.data
    assert game.hero.position == (100, 100) and game.hero.obstacle_data == original
    with game.factory() as db:
        row = db.query(models.Entity).filter_by(sprite_id="hero").one()
        assert row.position_x == 100 and json.loads(row.obstacle_data) == original


@pytest.mark.parametrize("fields", [{"table_id": "foreign-table"}, {"target_x": 250}])
async def test_foreign_or_occupied_destination_rejects_without_effects(game, fields):
    before = copy.deepcopy(game.state.to_dict())
    response = await game.command([game.move(**fields)])
    assert response.type == MessageType.ACTION_REJECTED
    assert_rejected_unchanged(game, before)


async def test_cancelled_movement_keeps_table_and_session_ownership_until_publication(game, monkeypatch):
    started, release = threading.Event(), threading.Event()
    stage = persistence_module.stage_combat_movements

    def delayed(db, session_id, movements):
        stage(db, session_id, movements)
        started.set()
        assert release.wait(5)

    monkeypatch.setattr(persistence_module, "stage_combat_movements", delayed)
    task = asyncio.create_task(game.command([game.move()]))

    async def admitted():
        while not started.is_set():
            await asyncio.sleep(.001)

    try:
        await asyncio.wait_for(admitted(), 2)
        task.cancel()
        await asyncio.sleep(0)
        assert not task.done()
        assert game.proto._mutation_lock.locked()
        assert game.proto.table_manager.table_write_lock(str(game.table.table_id)).locked()
        assert game.hero.position == (100, 100)
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 2)
        assert game.hero.position == (150, 100)
        state = CombatEngine.get_state(game.code)
        assert state is not None and state.state_version == 2
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)


@pytest.mark.parametrize("failure", [False, True])
async def test_environment_save_uses_detached_worker_input_and_rolls_back_failure(game, monkeypatch, failure):
    ended = await game.command([{"type": "end_combat", "actor_id": "__dm__"}])
    assert ended.type == MessageType.ACTION_RESULT
    main_thread = threading.get_ident()
    save = crud.save_table_to_db
    seen = []

    def save_snapshot(db, snapshot, session_id):
        assert threading.get_ident() != main_thread
        assert snapshot is not game.table
        assert snapshot.difficult_terrain_cells == {(1, 2)}
        seen.append(snapshot)
        if failure:
            raise RuntimeError("Injected environment transaction failure")
        return save(db, snapshot, session_id)

    monkeypatch.setattr(crud, "save_table_to_db", save_snapshot)
    response = await game.command([{"type": "set_terrain", "actor_id": "__dm__",
                                    "table_id": str(game.table.table_id), "cells": [[1, 2]]}], sequence=3)
    assert response.type == (MessageType.ACTION_REJECTED if failure else MessageType.ACTION_RESULT)
    assert len(seen) == 1
    expected = set() if failure else {(1, 2)}
    assert game.table.difficult_terrain_cells == expected
    with game.factory() as db:
        row = db.query(models.VirtualTable).filter_by(table_id=str(game.table.table_id)).one()
        assert json.loads(row.difficult_terrain_json) == ([] if failure else [[1, 2]])


async def test_cancelled_environment_save_holds_ownership_until_snapshot_settles(game, monkeypatch):
    ended = await game.command([{"type": "end_combat", "actor_id": "__dm__"}])
    assert ended.type == MessageType.ACTION_RESULT
    started, release = threading.Event(), threading.Event()
    save = crud.save_table_to_db

    def delayed(db, snapshot, session_id):
        assert snapshot is not game.table
        started.set()
        assert release.wait(5)
        return save(db, snapshot, session_id)

    monkeypatch.setattr(crud, "save_table_to_db", delayed)
    task = asyncio.create_task(game.command([{"type": "set_terrain", "actor_id": "__dm__",
        "table_id": str(game.table.table_id), "cells": [[1, 2]]}], sequence=3))

    async def admitted():
        while not started.is_set():
            await asyncio.sleep(.001)

    try:
        await asyncio.wait_for(admitted(), 2)
        task.cancel()
        await asyncio.sleep(0)
        assert not task.done() and game.proto._mutation_lock.locked()
        assert game.proto.table_manager.table_write_lock(str(game.table.table_id)).locked()
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 2)
        with game.factory() as db:
            row = db.query(models.VirtualTable).filter_by(table_id=str(game.table.table_id)).one()
            assert json.loads(row.difficult_terrain_json) == [[1, 2]]
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)


def lose_commit_response(game, monkeypatch, *, committed, unavailable=False):
    first = True

    class LostResponseSession(Session):
        def commit(self):
            nonlocal first
            if first:
                first = False
                if committed:
                    super().commit()
                else:
                    super().rollback()
                raise OSError("Lost commit response")
            return super().commit()

    persistence = game.proto.combat_persistence_service
    monkeypatch.setattr(persistence, "_session_factory", sessionmaker(
        bind=game.factory.kw["bind"], class_=LostResponseSession, expire_on_commit=False,
    ))
    resolve = persistence._resolve_commit
    if unavailable:
        def offline(*_args):
            raise OSError("Receipt database unavailable")
        monkeypatch.setattr(persistence, "_resolve_commit", offline)
    return resolve


@pytest.mark.parametrize("committed", [False, True])
async def test_lost_commit_response_is_resolved_before_acceptance_or_rejection(game, monkeypatch, committed):
    lose_commit_response(game, monkeypatch, committed=committed)
    response = await game.command([game.move()])
    assert response.type == (MessageType.ACTION_RESULT if committed else MessageType.ACTION_REJECTED)
    assert game.hero.position == ((150, 100) if committed else (100, 100))
    assert not game.proto._has_pending_combat()
    state = CombatEngine.get_state(game.code)
    assert state is not None and state.state_version == (2 if committed else 1)
    with game.factory() as db:
        assert db.query(models.CombatActionJournal).count() == (2 if committed else 1)
        assert db.query(models.Entity).filter_by(sprite_id="hero").one().position_x == (150 if committed else 100)


@pytest.mark.parametrize("committed", [False, True])
async def test_unresolved_revert_publishes_inverse_only_after_commit_is_proven(game, monkeypatch, committed):
    assert (await game.command([game.move()])).type == MessageType.ACTION_RESULT
    publish = AsyncMock(wraps=game.proto._publish_combat_movements)
    monkeypatch.setattr(game.proto, "_publish_combat_movements", publish)
    resolve = lose_commit_response(game, monkeypatch, committed=committed, unavailable=True)
    undo = [{"type": "revert_action", "actor_id": "__dm__"}]
    response = await game.command(undo, sequence=3)
    assert response.type == MessageType.ERROR and response.data["outcome"] == "unknown"
    assert game.hero.position == (150, 100) and game.proto._has_pending_combat()
    publish.assert_not_awaited()

    monkeypatch.setattr(game.proto.combat_persistence_service, "_resolve_commit", resolve)
    await game.proto.handle_client(Message(MessageType.COMBAT_STATE_REQUEST, {}), "dm")
    assert not game.proto._has_pending_combat()
    assert game.hero.position == ((100, 100) if committed else (150, 100))
    state = CombatEngine.get_state(game.code)
    assert state is not None and state.state_version == (3 if committed else 2)
    with game.factory() as db:
        assert db.query(models.CombatActionJournal).count() == (3 if committed else 2)

    replay = await game.command(undo, sequence=3)
    assert replay.type == MessageType.ACTION_RESULT
    assert bool(replay.data.get("duplicate")) is committed
    assert game.hero.position == (100, 100)
    publish.assert_awaited_once()
    publication = publish.await_args
    assert publication is not None
    [effect] = publication.args[1]
    assert effect.before == (150, 100) and effect.after == (100, 100)


@pytest.mark.parametrize("committed", [False, True])
async def test_unresolved_commit_quarantines_snapshots_and_recovers_on_next_request(
    game, test_db, test_game_session, monkeypatch, committed,
):
    from service.game_session_protocol import GameSessionProtocolService

    resolve = lose_commit_response(game, monkeypatch, committed=committed, unavailable=True)
    commands = [game.move()]
    response = await game.command(commands)
    assert response.type == MessageType.ERROR and response.data["outcome"] == "unknown"
    assert "accepted" not in response.data
    assert game.proto._has_pending_combat() and game.hero.position == (100, 100)
    assert not await game.proto.table_manager.save_table_async(str(game.table.table_id), test_game_session.id)
    # A clean dirty queue must not let final-disconnect cleanup drop quarantine.
    session = GameSessionProtocolService(game.code, test_db, test_game_session.id)
    session.server_protocol = game.proto
    session.table_manager = game.proto.table_manager
    assert not await session.save_to_database_async(dirty_only=True)
    assert not session.to_db()
    denied = await game.command([game.move(target=200)], sequence=3)
    assert denied.type == MessageType.ERROR and denied.data["outcome"] == "unknown"
    await game.proto.handle_client(Message(MessageType.PING, {}), "dm")
    assert game.delivered[-1][0].type == MessageType.PONG
    with game.factory() as db:
        assert db.query(models.CombatActionJournal).count() == (2 if committed else 1)
        assert db.query(models.Entity).filter_by(sprite_id="hero").one().position_x == (150 if committed else 100)

    monkeypatch.setattr(game.proto.combat_persistence_service, "_resolve_commit", resolve)
    request = Message(MessageType.COMBAT_STATE_REQUEST, {})
    await game.proto.handle_client(request, "dm")
    assert not game.proto._has_pending_combat()
    assert game.hero.position == ((150, 100) if committed else (100, 100))
    expected_kind = MessageType.ACTION_RESULT if committed else MessageType.ACTION_REJECTED
    assert any(message.type == expected_kind and message.data.get("sequence_id") == 2
               for message, _ in game.delivered)
    retry = await game.command(commands)
    assert retry.type == MessageType.ACTION_RESULT
    assert bool(retry.data.get("duplicate")) is committed
    assert game.hero.position == (150, 100)
    with game.factory() as db:
        assert db.query(models.CombatActionJournal).count() == 2


async def test_cancelled_recovery_retains_ownership_until_installation(game, monkeypatch):
    resolve = lose_commit_response(game, monkeypatch, committed=True, unavailable=True)
    assert (await game.command([game.move()])).type == MessageType.ERROR
    started, release = threading.Event(), threading.Event()

    def delayed(*args):
        started.set()
        assert release.wait(5)
        return resolve(*args)

    monkeypatch.setattr(game.proto.combat_persistence_service, "_resolve_commit", delayed)
    task = asyncio.create_task(game.proto.handle_client(Message(MessageType.COMBAT_STATE_REQUEST, {}), "dm"))

    async def admitted():
        while not started.is_set():
            await asyncio.sleep(.001)

    try:
        await asyncio.wait_for(admitted(), 2)
        for _ in range(2):
            task.cancel()
            await asyncio.sleep(0)
        assert not task.done() and game.proto._mutation_lock.locked()
        assert game.hero.position == (100, 100)
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 2)
        assert game.hero.position == (150, 100) and not game.proto._has_pending_combat()
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)


@pytest.mark.parametrize("unavailable", [False, True])
async def test_ended_encounter_commit_can_be_recovered_without_an_active_cache(game, monkeypatch, unavailable):
    resolve = lose_commit_response(game, monkeypatch, committed=True, unavailable=unavailable)
    response = await game.command([{"type": "end_combat", "actor_id": "__dm__"}])
    assert response.type == (MessageType.ERROR if unavailable else MessageType.ACTION_RESULT)
    assert CombatEngine.get_state(game.code) is None
    if unavailable:
        monkeypatch.setattr(game.proto.combat_persistence_service, "_resolve_commit", resolve)
        await game.proto.handle_client(Message(MessageType.COMBAT_STATE_REQUEST, {}), "dm")
    assert not game.proto._has_pending_combat()
    with game.factory() as db:
        assert db.query(models.CombatEncounter).one().phase == "ended"
        assert db.query(models.CombatActionJournal).count() == 2


async def test_recovered_end_uses_current_recipient_visibility_and_tolerates_disconnect(game, monkeypatch):
    game.proto.session_manager.client_info["watcher"] = {"user_id": 999, "role": "spectator"}
    resolve = lose_commit_response(game, monkeypatch, committed=True, unavailable=True)
    assert (await game.command([{"type": "end_combat", "actor_id": "__dm__"}])).type == MessageType.ERROR
    monkeypatch.setattr(game.proto.combat_persistence_service, "_resolve_commit", resolve)
    # Losing a former owner's authority during the outage must affect recovery.
    game.proto.session_manager.client_info["dm"]["role"] = "player"
    send = game.proto._transport_send

    async def disconnecting(message, client):
        if client == "watcher":
            raise ConnectionError("Peer disconnected during recovery notification")
        assert send is not None
        await send(message, client)

    game.proto._transport_send = disconnecting
    await game.proto.handle_client(Message(MessageType.COMBAT_STATE_REQUEST, {}), "dm")
    recovered = [message for message, client in game.delivered
                 if client == "dm" and message.type == MessageType.ACTION_RESULT]
    assert len(recovered) == 1
    enemy = next(c for c in recovered[0].data["combat"]["combatants"] if c["entity_id"] == "enemy")
    assert "hp" not in enemy and "armor_class" not in enemy
    assert not game.proto._has_pending_combat() and CombatEngine.get_state(game.code) is None
