"""Real protocol dispatch joins legacy sprite APIs to durable editor history."""
import asyncio
import copy
import json
import threading
import time
from collections import Counter
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from core_table.protocol import Message, MessageType
from core_table.server import TableManager
from database import crud, models
from service.protocol.base import ServerProtocol
from service.sprite_editor_commands import sprite_command_scope
from sqlalchemy import event
from sqlalchemy.orm import sessionmaker


@pytest.fixture
def protocol(monkeypatch, test_db, test_db_engine, test_game_session, test_user):
    factory = sessionmaker(bind=test_db_engine)
    monkeypatch.setattr("service.protocol.base.SessionLocal", factory)
    monkeypatch.setattr("service.protocol.canvas.SessionLocal", factory)
    monkeypatch.setattr("service.canvas_persistence_service.SessionLocal", factory)
    monkeypatch.setattr("service.wall_command_service.SessionLocal", factory)
    manager = TableManager(test_db)
    table = manager.create_table("Text history", 1000, 1000)
    assert crud.save_table_to_db(test_db, table, test_game_session.id)
    proto = ServerProtocol(manager)
    monkeypatch.setattr(proto, "_get_session_id", lambda _msg: test_game_session.id)
    monkeypatch.setattr(proto, "_get_user_id", lambda _msg, _client: test_user.id)
    monkeypatch.setattr(proto, "_get_client_role", lambda _client: "owner")
    monkeypatch.setattr(proto, "_get_session_code", lambda *_args: test_game_session.session_code)
    proto.send_to_client = AsyncMock()
    proto.broadcast_filtered = AsyncMock()
    return proto, table, factory


async def send(proto, message):
    assert await proto.handle_client(message, "client")
    return proto.send_to_client.call_args.args[0]


def create(table):
    descriptor = {"version": 1, "text": "Привіт", "font_size": 24, "font_family": "sans-serif",
        "font_weight": 400, "font_style": "normal", "color": "#ffffff", "language": "uk", "direction": "auto"}
    return Message(MessageType.SPRITE_CREATE, {"table_id": str(table.table_id), "sprite_data": {
        "sprite_id": "text", "x": 20, "y": 30, "width": 120, "height": 40, "layer": "tokens",
        "metadata": {"text_sprite": descriptor}}})


def light_settings():
    return {"isLight": True, "presetName": "Torch", "color": {"r": 1, "g": 0.6, "b": 0.2, "a": 1},
        "radius": 200, "radius_units": 20, "intensity": 1, "isOn": True}


def create_light(table, settings):
    return Message(MessageType.SPRITE_CREATE, {"table_id": str(table.table_id), "sprite_data": {
        "sprite_id": "torch", "x": 100, "y": 120, "layer": "light", "texture_path": "__LIGHT__",
        "metadata": json.dumps(settings)}})


async def test_light_edit_survives_reload_and_records_inverse(protocol):
    proto, table, factory = protocol
    original = light_settings()
    assert (await send(proto, create_light(table, original))).type == MessageType.SPRITE_RESPONSE
    edited = {**original, "isOn": False, "radius": 300, "radius_units": 30, "intensity": 0.25}
    response = await send(proto, Message(MessageType.SPRITE_UPDATE, {"table_id": str(table.table_id),
        "sprite_id": "torch", "metadata": json.dumps(edited)}))
    assert response.type == MessageType.SUCCESS
    assert json.loads(table.find_entity_by_sprite_id("torch").metadata) == edited
    assert json.loads(response.data["updates"]["metadata"]) == edited
    with factory() as db:
        loaded, success = crud.load_table_from_db(db, str(table.table_id))
        assert success and json.loads(loaded.find_entity_by_sprite_id("torch").metadata) == edited
        rows = db.query(models.CanvasCommandJournal).order_by(models.CanvasCommandJournal.id).all()
        assert len(rows) == 2
        assert json.loads(rows[1].changes[0]["before"]["metadata"]) == original
        assert json.loads(rows[1].changes[0]["after"]["metadata"]) == edited


@pytest.mark.parametrize("invalid", [
    {"isLight": False}, {"isOn": 1}, {"radius": 0}, {"radius_units": -1}, {"intensity": True},
    {"color": {"r": 1.1, "g": 0, "b": 0, "a": 1}}, {"presetName": "x" * 101}, {"unknown": True},
])
async def test_invalid_light_settings_reject_whole_command(protocol, invalid):
    proto, table, factory = protocol
    settings = light_settings()
    malformed = {**settings, **invalid}
    assert (await send(proto, create_light(table, malformed))).type == MessageType.ERROR
    assert (await send(proto, create_light(table, settings))).type == MessageType.SPRITE_RESPONSE
    response = await send(proto, Message(MessageType.SPRITE_UPDATE, {"table_id": str(table.table_id),
        "sprite_id": "torch", "metadata": malformed, "rotation": 60}))
    assert response.type == MessageType.ERROR
    with factory() as db:
        saved = db.query(models.Entity).one()
        assert json.loads(saved.entity_metadata) == settings and saved.rotation == 0
        assert db.query(models.CanvasCommandJournal).count() == 1


async def test_light_updates_require_dm_and_existing_light(protocol, monkeypatch):
    proto, table, _ = protocol
    assert (await send(proto, create(table))).type == MessageType.SPRITE_RESPONSE
    assert (await send(proto, create_light(table, light_settings()))).type == MessageType.SPRITE_RESPONSE
    update = {"table_id": str(table.table_id), "metadata": {**light_settings(), "isOn": False}}
    response = await send(proto, Message(MessageType.SPRITE_UPDATE, {**update, "sprite_id": "text"}))
    assert response.type == MessageType.ERROR
    monkeypatch.setattr(proto, "_get_client_role", lambda _client: "player")
    monkeypatch.setattr(proto, "_can_control_sprite", AsyncMock(return_value=True))
    response = await send(proto, Message(MessageType.SPRITE_UPDATE, {**update, "sprite_id": "torch"}))
    assert response.type == MessageType.ERROR
    assert json.loads(table.find_entity_by_sprite_id("torch").metadata)["isOn"] is True


async def test_normal_text_create_and_edit_enter_same_durable_history(protocol):
    proto, table, factory = protocol
    response = await send(proto, create(table))
    assert response.type == MessageType.SPRITE_RESPONSE and response.data["can_undo"]
    metadata = json.loads(table.find_entity_by_sprite_id("text").metadata)
    metadata["text_sprite"]["text"] = "Edited"
    response = await send(proto, Message(MessageType.SPRITE_UPDATE, {"table_id": str(table.table_id),
        "sprite_id": "text", "metadata": metadata, "width": 100, "height": 40, "expected_text_revision": 1}))
    assert response.type == MessageType.SUCCESS and response.data["can_undo"]
    assert response.data["table_id"] == str(table.table_id)
    with factory() as db:
        rows = db.query(models.CanvasCommandJournal).order_by(models.CanvasCommandJournal.id).all()
        assert len(rows) == 2 and all(row.kind == "sprite" for row in rows)
        assert rows[0].changes[0]["before"] is None
        assert json.loads(rows[1].changes[0]["after"]["metadata"])["text_revision"] == 2
    assert sprite_command_scope.get() is None


@pytest.fixture
def character_source(protocol, test_game_session):
    proto, table, factory = protocol
    with factory() as db:
        source = models.SessionCharacter(character_id="linked-source", session_id=test_game_session.id,
            owner_user_id=test_game_session.owner_id, character_name="Hero", version=1,
            character_data=json.dumps({"character_id": "linked-source", "name": "Hero",
                "data": {"stats": {"hp": 0, "maxHp": 30, "ac": None}}}))
        db.add(source)
        db.commit()
    # No source write belongs to sprite acceptance or publication.
    proto.actions.update_character = AsyncMock(side_effect=AssertionError("Unexpected reverse source write"))
    return proto, table, factory


@pytest.mark.parametrize("create_linked", [False, True])
async def test_binding_copies_current_source_stats_in_the_sprite_receipt_transaction(character_source, create_linked):
    proto, table, factory = character_source
    if not create_linked:
        await send(proto, Message(MessageType.SPRITE_CREATE, {"table_id": str(table.table_id), "sprite_data": {
            "sprite_id": "bound", "x": 100, "y": 100, "hp": 99, "max_hp": 99, "ac": 99}}))
        message = Message(MessageType.SPRITE_UPDATE, {"table_id": str(table.table_id), "sprite_id": "bound",
            "character_id": "linked-source"})
    else:
        message = Message(MessageType.SPRITE_CREATE, {"table_id": str(table.table_id), "sprite_data": {
            "sprite_id": "bound", "x": 100, "y": 100, "character_id": "linked-source", "hp": 99}})
    retry = copy.deepcopy(message)
    response = await send(proto, message)
    assert response.type in {MessageType.SUCCESS, MessageType.SPRITE_RESPONSE}
    entity = table.find_entity_by_sprite_id("bound")
    assert (entity.hp, entity.max_hp, entity.ac) == (0, 30, None)
    data = response.data["sprite_data"] if create_linked else response.data["updates"]
    assert (data["hp"], data["max_hp"], data["ac"]) == (0, 30, None)
    with factory() as db:
        source = db.query(models.SessionCharacter).one()
        saved = db.query(models.Entity).filter_by(sprite_id="bound").one()
        assert source.version == 1 and (saved.hp, saved.max_hp, saved.ac) == (0, 30, None)
        assert db.query(models.CanvasCommandJournal).count() == (1 if create_linked else 2)
        assert not db.query(models.CharacterLog).count()
    proto.actions.update_character.assert_not_awaited()
    replay = await send(proto, retry)
    assert replay.data["resync_required"] and "updates" not in replay.data


async def test_invalid_binding_rejects_without_token_or_journal_writes(protocol):
    proto, table, factory = protocol
    request = Message(MessageType.SPRITE_CREATE, {"table_id": str(table.table_id), "sprite_data": {
        "sprite_id": "bound", "x": 100, "y": 100, "character_id": "missing"}})
    assert (await send(proto, request)).type == MessageType.ERROR
    assert table.find_entity_by_sprite_id("bound") is None
    proto.broadcast_filtered.assert_not_awaited()
    with factory() as db:
        assert not db.query(models.Entity).count() and not db.query(models.CanvasCommandJournal).count()


async def test_linked_stat_edit_rejects_atomically_and_detach_never_changes_the_old_source(character_source):
    proto, table, factory = character_source
    await send(proto, Message(MessageType.SPRITE_CREATE, {"table_id": str(table.table_id), "sprite_data": {
        "sprite_id": "bound", "x": 100, "y": 100, "character_id": "linked-source"}}))
    proto.broadcast_filtered.reset_mock()
    response = await send(proto, Message(MessageType.SPRITE_UPDATE, {"table_id": str(table.table_id),
        "sprite_id": "bound", "hp": 5, "aura_radius": 100}))
    assert response.type == MessageType.ERROR
    token = table.find_entity_by_sprite_id("bound")
    assert token.hp == 0 and token.aura_radius is None
    proto.broadcast_filtered.assert_not_awaited()
    with factory() as db:
        assert db.query(models.Entity).one().hp == 0
        assert db.query(models.CanvasCommandJournal).count() == 1
    response = await send(proto, Message(MessageType.SPRITE_UPDATE, {"table_id": str(table.table_id),
        "sprite_id": "bound", "character_id": None, "hp": 5}))
    assert response.type == MessageType.SUCCESS
    assert table.find_entity_by_sprite_id("bound").character_id is None
    assert table.find_entity_by_sprite_id("bound").hp == 5
    with factory() as db:
        assert db.query(models.SessionCharacter).one().version == 1
        assert db.query(models.Entity).one().character_id is None
    proto.actions.update_character.assert_not_awaited()


async def test_binding_failure_after_flush_rolls_back_token_receipt_and_cache(character_source, monkeypatch):
    proto, table, factory = character_source
    from service import sprite_editor_commands
    stage = sprite_editor_commands.stage_sprite_delta

    def fail_after_flush(*args, **kwargs):
        stage(*args, **kwargs)
        raise RuntimeError("Failure after binding flush")

    monkeypatch.setattr(sprite_editor_commands, "stage_sprite_delta", fail_after_flush)
    request = Message(MessageType.SPRITE_CREATE, {"table_id": str(table.table_id), "sprite_data": {
        "sprite_id": "bound", "x": 100, "y": 100, "character_id": "linked-source"}})
    assert (await send(proto, request)).type == MessageType.ERROR
    assert table.find_entity_by_sprite_id("bound") is None
    proto.broadcast_filtered.assert_not_awaited()
    with factory() as db:
        assert not db.query(models.Entity).count() and not db.query(models.CanvasCommandJournal).count()
        assert db.query(models.SessionCharacter).one().version == 1


async def test_linked_creates_publish_canonical_stats_when_transport_batched(character_source):
    proto, table, _ = character_source
    messages = [Message(MessageType.SPRITE_CREATE, {"table_id": str(table.table_id), "sprite_data": {
        "sprite_id": f"bound-{i}", "x": 100 + i * 100, "y": 100, "character_id": "linked-source", "hp": 99,
    }}).to_dict() for i in range(2)]
    await send(proto, Message(MessageType.BATCH_REQUEST, {"messages": messages}))
    events = [call.args[0] for call in proto.broadcast_filtered.await_args_list]
    assert len(events) == 2 and all(message.data["sprite_data"]["hp"] == 0 for message in events)
    assert all(table.find_entity_by_sprite_id(f"bound-{i}").hp == 0 for i in range(2))


async def test_identical_create_retry_acknowledges_without_rebroadcast_or_stale_object(protocol):
    proto, table, factory = protocol
    message = create(table)
    retry = copy.deepcopy(message)  # Original body, before handler normalization.
    assert (await send(proto, message)).type == MessageType.SPRITE_RESPONSE
    response = await send(proto, retry)
    assert response.type == MessageType.SPRITE_RESPONSE and response.data["resync_required"]
    assert "sprite_data" not in response.data
    assert proto.broadcast_filtered.await_count == 1
    with factory() as db:
        assert db.query(models.CanvasCommandJournal).count() == 1
    retry.data["sprite_data"]["width"] = 200
    assert (await send(proto, retry)).type == MessageType.ERROR
    assert sprite_command_scope.get() is None


async def test_text_conflict_response_is_valid_on_the_wire_and_keeps_correlation(protocol):
    proto, table, _ = protocol
    await send(proto, create(table))
    metadata = json.loads(table.find_entity_by_sprite_id("text").metadata)
    request = Message(MessageType.SPRITE_UPDATE, {"table_id": str(table.table_id), "sprite_id": "text",
        "metadata": metadata, "width": 120, "height": 40, "expected_text_revision": 2})
    response = Message.from_json((await send(proto, request)).to_json())
    assert response.data["code"] == "text_version_conflict"
    assert response.data["current_text_revision"] == 1
    assert response.causation_id == request.message_id


@pytest.mark.parametrize("kind,data", [(MessageType.SPRITE_MOVE, {"from": {"x": 20, "y": 30}, "to": {"x": 40, "y": 50}}),
    (MessageType.SPRITE_SCALE, {"width": 80, "height": 40}), (MessageType.SPRITE_ROTATE, {"rotation": 30})])
async def test_canonical_transform_closes_preview_with_trusted_source_identity(protocol, kind, data):
    from core_table.session_rules import SessionRules
    proto, table, _ = protocol
    await send(proto, create(table))
    code = proto._get_session_code()
    proto._rules_cache[code] = SessionRules.defaults(code), "free_roam"
    response = await send(proto, Message(kind, {"table_id": str(table.table_id), "sprite_id": "text",
        "preview_id": "gesture", "source_client_id": "forged", **data}))
    assert response.data["success"]
    event = Message.from_json(proto.broadcast_filtered.call_args.args[0].to_json())
    assert event.data["preview_id"] == "gesture" and event.data["source_client_id"] == "client"


async def test_history_storage_failure_rejects_without_live_mutation_or_broadcast(protocol, monkeypatch):
    proto, table, factory = protocol
    before = table.to_dict()

    def fail(*_args, **_kwargs):
        raise RuntimeError("private journal failure")

    monkeypatch.setattr("service.sprite_editor_commands.SpriteEditorCommandService.persist", fail)
    response = await send(proto, create(table))
    assert response.type == MessageType.ERROR and "private" not in response.data["error"]
    assert table.to_dict() == before and not proto.actions._dirty_tables
    proto.broadcast_filtered.assert_not_awaited()
    with factory() as db:
        assert not db.query(models.Entity).count() and not db.query(models.CanvasCommandJournal).count()
    assert sprite_command_scope.get() is None


async def test_expired_sprite_intent_rejects_before_staging_or_publication(protocol):
    proto, table, factory = protocol
    message = create(table)
    message.timestamp = time.time() - 3 * 86400
    response = await send(proto, message)
    assert response.type == MessageType.ERROR and response.data["code"] == "retry_window_expired"
    assert table.find_entity_by_sprite_id("text") is None
    proto.broadcast_filtered.assert_not_awaited()
    with factory() as db:
        assert not db.query(models.Entity).count() and not db.query(models.CanvasCommandJournal).count()


async def test_repeated_cancellation_holds_session_lock_through_post_commit_broadcast(protocol):
    proto, table, _ = protocol
    started, release, published = asyncio.Event(), asyncio.Event(), asyncio.Event()

    async def broadcast(*_args):
        started.set()
        await release.wait()
        published.set()

    proto.broadcast_filtered.side_effect = broadcast
    task = asyncio.create_task(proto.handle_client(create(table), "client"))
    await asyncio.wait_for(started.wait(), 2)
    task.cancel()
    await asyncio.sleep(0)
    task.cancel()
    await asyncio.sleep(0)
    assert proto._mutation_lock.locked() and not task.done()
    assert table.find_entity_by_sprite_id("text") is not None
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert published.is_set() and not proto._mutation_lock.locked()


async def test_broadcast_failure_is_durable_success_requiring_resync(protocol):
    proto, table, factory = protocol
    proto.broadcast_filtered.side_effect = RuntimeError("transport disconnected")
    response = await send(proto, create(table))
    assert response.type == MessageType.SPRITE_RESPONSE
    assert response.data["success"] and response.data["resync_required"]
    assert table.find_entity_by_sprite_id("text") is not None
    with factory() as db:
        assert db.query(models.CanvasCommandJournal).count() == 1


def rotation(table, angle, sprite_id="text"):
    return Message(MessageType.SPRITE_ROTATE, {"table_id": str(table.table_id),
        "sprite_id": sprite_id, "rotation": angle, "action_id": f"rotate-{angle}"})


async def test_sprite_burst_commits_once_without_exposing_provisional_state(protocol, test_db_engine, monkeypatch):
    proto, table, factory = protocol
    await send(proto, create(table))
    proto.send_to_client.reset_mock()
    proto.broadcast_filtered.reset_mock()
    original = __import__("service.sprite_editor_commands", fromlist=["SpriteEditorCommandService"]).SpriteEditorCommandService.persist_many
    commits = []

    def persist(service, commands):
        assert table.find_entity_by_sprite_id("text").rotation == 0
        assert not proto.broadcast_filtered.await_count
        assert len(commands) == 2
        return original(service, commands)

    monkeypatch.setattr("service.sprite_editor_commands.SpriteEditorCommandService.persist_many", persist)
    event.listen(test_db_engine, "commit", lambda _connection: commits.append(True))
    response = await send(proto, Message(MessageType.BATCH_REQUEST, {"messages": [
        rotation(table, 30).to_dict(), rotation(table, 60).to_dict()]}))
    assert response.type == MessageType.BATCH_RESPONSE and response.data["failed_count"] == 0
    assert response.data["response_count"] == 2 and not response.data["messages"]
    assert proto.send_to_client.await_count == 3  # Two independent receipts and one transport summary.
    assert len(commits) == 2  # One read preflight and one write transaction, not two per action.
    assert table.find_entity_by_sprite_id("text").rotation == 60
    assert proto.broadcast_filtered.await_count == 2
    with factory() as db:
        assert db.query(models.CanvasCommandJournal).count() == 3
        assert db.query(models.Entity).one().rotation == 60


async def test_denied_member_does_not_discard_other_buffered_changes(protocol):
    proto, table, _ = protocol
    await send(proto, create(table))
    proto.send_to_client.reset_mock()
    response = await send(proto, Message(MessageType.BATCH_REQUEST, {"messages": [
        rotation(table, 30).to_dict(), rotation(table, 40, "missing").to_dict(), rotation(table, 60).to_dict()]}))
    assert response.data["failed_count"] == 1
    outcomes = [call.args[0].to_dict() for call in proto.send_to_client.call_args_list[:-1]]
    assert [item["type"] for item in outcomes] == ["sprite_response", "error", "sprite_response"]
    assert outcomes[1]["data"]["action_id"] == "rotate-40"
    assert table.find_entity_by_sprite_id("text").rotation == 60


async def test_failed_buffered_commit_leaves_live_and_stored_table_unchanged(protocol, monkeypatch):
    proto, table, factory = protocol
    await send(proto, create(table))
    proto.send_to_client.reset_mock()
    proto.broadcast_filtered.reset_mock()

    def fail(*_args, **_kwargs):
        raise RuntimeError("storage unavailable")

    monkeypatch.setattr("service.sprite_editor_commands.SpriteEditorCommandService.persist_many", fail)
    response = await send(proto, Message(MessageType.BATCH_REQUEST, {"messages": [
        rotation(table, 30).to_dict(), rotation(table, 60).to_dict()]}))
    assert response.data["failed_count"] == 2
    assert all(call.args[0].data["resync_required"] for call in proto.send_to_client.call_args_list[:-1])
    assert table.find_entity_by_sprite_id("text").rotation == 0
    proto.broadcast_filtered.assert_not_awaited()
    with factory() as db:
        assert db.query(models.CanvasCommandJournal).count() == 1
        assert db.query(models.Entity).one().rotation == 0


async def test_same_identity_in_burst_has_one_history_entry(protocol):
    proto, table, factory = protocol
    await send(proto, create(table))
    proto.send_to_client.reset_mock()
    message = rotation(table, 30)
    response = await send(proto, Message(MessageType.BATCH_REQUEST, {"messages": [
        message.to_dict(), message.to_dict()]}))
    assert response.data["failed_count"] == 0
    assert proto.send_to_client.call_args_list[1].args[0].data["resync_required"]
    with factory() as db:
        assert db.query(models.CanvasCommandJournal).count() == 2


async def test_failed_in_memory_history_publication_cannot_reject_a_committed_burst(protocol, monkeypatch):
    proto, table, factory = protocol
    await send(proto, create(table))
    proto.send_to_client.reset_mock()
    proto.broadcast_filtered.reset_mock()
    monkeypatch.setattr(proto.actions, "_add_to_history", AsyncMock(side_effect=RuntimeError("history cache")))
    response = await send(proto, Message(MessageType.BATCH_REQUEST, {"messages": [
        rotation(table, 30).to_dict(), rotation(table, 60).to_dict()]}))
    assert response.data["failed_count"] == 0
    assert all(call.args[0].data["resync_required"] for call in proto.send_to_client.call_args_list[:-1])
    assert table.find_entity_by_sprite_id("text").rotation == 60
    assert proto.broadcast_filtered.await_count == 2
    with factory() as db:
        assert db.query(models.Entity).one().rotation == 60
        assert db.query(models.CanvasCommandJournal).count() == 3


async def test_single_history_cache_failure_keeps_success_and_peer_publication(protocol, monkeypatch):
    proto, table, factory = protocol
    await send(proto, create(table))
    proto.broadcast_filtered.reset_mock()
    monkeypatch.setattr(proto.actions, "_add_to_history", AsyncMock(side_effect=RuntimeError("history cache")))
    response = await send(proto, rotation(table, 30))
    assert response.type == MessageType.SPRITE_RESPONSE and response.data["success"]
    assert response.data["can_undo"]
    assert proto.broadcast_filtered.await_count == 1
    with factory() as db:
        assert db.query(models.Entity).one().rotation == 30
        assert db.query(models.CanvasCommandJournal).count() == 2


async def test_raw_sprite_delta_does_not_serialize_unrelated_entities(protocol, monkeypatch):
    from core_table.table import Entity
    proto, table, _ = protocol
    await send(proto, create(table))
    table.add_entity({"sprite_id": "unrelated", "x": 500, "y": 500, "layer": "tokens"})
    original = Entity.to_dict
    def serialize(entity):
        assert entity.sprite_id != "unrelated", "An unrelated sprite was serialized"
        return original(entity)
    monkeypatch.setattr(Entity, "to_dict", serialize)
    response = await send(proto, rotation(table, 30))
    assert response.type == MessageType.SPRITE_RESPONSE and response.data["success"]


async def test_inbox_accumulates_frames_into_one_durable_run_and_preserves_every_gesture(protocol, test_db_engine):
    from service.websocket_inbox import WebSocketInbox
    proto, table, factory = protocol
    await send(proto, create(table))
    release, done = asyncio.Event(), asyncio.Event()
    commits, calls = [], []
    def committed(_connection):
        commits.append(True)
    event.listen(test_db_engine, "commit", committed)

    async def dispatch(request):
        calls.append(request)
        if len(calls) == 1:
            await release.wait()
        await proto.handle_client(Message.from_dict(request), "client")
        if len(calls) == 2:
            done.set()

    inbox = WebSocketInbox(dispatch)
    try:
        for angle in range(1, 22):
            assert await inbox.submit(rotation(table, angle).to_dict(), 500)
        release.set()
        await asyncio.wait_for(done.wait(), 10)
        assert len(calls) == 2 and calls[1]["type"] == "batch_request"
        assert len(commits) == 6  # First frame plus two bounded ten-command runs.
        with factory() as db:
            assert db.query(models.Entity).one().rotation == 21
            assert db.query(models.CanvasCommandJournal).count() == 22
    finally:
        release.set()
        await inbox.close()
        event.remove(test_db_engine, "commit", committed)


async def test_batched_wall_publication_failure_keeps_accepted_receipt_correlated(protocol, monkeypatch):
    proto, table, factory = protocol
    monkeypatch.setattr(proto, "broadcast_to_session", AsyncMock(side_effect=RuntimeError("publication")))
    request = Message(MessageType.WALL_CREATE, {"table_id": str(table.table_id), "wall_data": {
        "x1": 0, "y1": 0, "x2": 10, "y2": 10}})
    response = await send(proto, Message(MessageType.BATCH_REQUEST, {"messages": [request.to_dict()]}))
    receipts = [call.args[0] for call in proto.send_to_client.call_args_list
                if call.args[0].causation_id == request.message_id]
    assert len(receipts) == 1
    receipt = receipts[0]
    assert receipt.type == MessageType.SUCCESS
    assert receipt.data["success"] and receipt.data["resync_required"]
    assert receipt.data["domain"] == "wall_command" and receipt.data["table_id"] == str(table.table_id)
    assert not response.data["messages"] and not proto._has_pending_writes()
    with factory() as db:
        assert db.query(models.Wall).count() == 1


@pytest.mark.parametrize("unrelated_sprites,distinct_targets", [(0, False), (100, False), (1000, False), (99, True)])
async def test_burst_sql_work_does_not_scale_with_unrelated_sprites(protocol, test_db, test_db_engine, test_game_session, unrelated_sprites, distinct_targets):
    proto, table, _ = protocol
    await send(proto, create(table))
    for index in range(unrelated_sprites):
        table.add_entity({"sprite_id": f"unrelated-{index}", "x": (index % 50) * 15 + 100, "y": (index // 50) * 15 + 300})
    crud.save_table_to_db(test_db, table, test_game_session.id)
    counts = Counter()
    commits = []

    def capture(_conn, _cursor, sql, _parameters, _context, _many):
        counts[sql.split()[0].upper()] += 1

    event.listen(test_db_engine, "before_cursor_execute", capture)
    event.listen(test_db_engine, "commit", lambda _connection: commits.append(True))
    started = time.perf_counter()
    try:
        response = await send(proto, Message(MessageType.BATCH_REQUEST, {"messages": [
            rotation(table, angle, f"unrelated-{angle - 1}" if distinct_targets else "text").to_dict() for angle in range(1, 21)]}))
    finally:
        event.remove(test_db_engine, "before_cursor_execute", capture)
    assert response.data["failed_count"] == 0
    assert sum(counts.values()) < 100
    assert len(commits) == 4  # Each ten-command sub-run has a preflight and a write.
    print(f"BURST_SQL unrelated={unrelated_sprites} distinct_targets={distinct_targets} statements={sum(counts.values())} counts={dict(counts)} elapsed_ms={(time.perf_counter()-started)*1000:.1f}")


async def test_repeated_settings_cancellation_keeps_the_lock_through_commit_and_publication(protocol, monkeypatch):
    from service.table_settings_service import TableSettingsService
    proto, table, factory = protocol
    started, release = threading.Event(), threading.Event()
    proto.broadcast_to_session = AsyncMock()

    service = TableSettingsService(factory)

    def slow(*args):
        started.set()
        assert release.wait(3)
        return service.execute(*args)

    proto._table_settings_service = lambda: SimpleNamespace(execute=slow)
    task = asyncio.create_task(proto.handle_client(Message(MessageType.TABLE_SETTINGS_UPDATE,
        {"table_id": str(table.table_id), "grid_cell_px": 60}), "client"))
    while not started.is_set():
        await asyncio.sleep(0)
    task.cancel()
    await asyncio.sleep(0)
    task.cancel()
    await asyncio.sleep(0)
    assert proto._mutation_lock.locked() and not task.done() and table.grid_cell_px == 50
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert table.grid_cell_px == 60 and not proto._mutation_lock.locked()
    proto.broadcast_to_session.assert_awaited_once()
    with factory() as db:
        assert db.query(models.VirtualTable).one().grid_cell_px == 60
