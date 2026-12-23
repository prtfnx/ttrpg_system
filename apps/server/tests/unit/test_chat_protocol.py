# pyright: reportAttributeAccessIssue=false, reportIncompatibleMethodOverride=false

import asyncio
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from core_table.protocol import Message, MessageType
from database import models
from service.protocol import chat as chat_module
from service.protocol.chat import _ChatMixin
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker


class ChatHarness(_ChatMixin):
    def __init__(self, session_id: int, user_id: int, clients: dict):
        self.session_id = session_id
        self.user_id = user_id
        self.session_manager = SimpleNamespace(client_info=clients)
        self.broadcast_to_session = AsyncMock()
        self.send_to_client = AsyncMock()

    def _get_session_id(self, _msg):
        return self.session_id

    def _get_session_code(self, _msg=None):
        return "CHAT"

    def _get_user_id(self, _msg, _client_id=None):
        return self.user_id

    def _get_client_info(self, client_id):
        return self.session_manager.client_info[client_id]

    def _get_client_role(self, client_id):
        return self.session_manager.client_info[client_id].get("role", "player")


@pytest.fixture()
def chat_db(monkeypatch, tmp_path):
    engine = create_engine(
        f"sqlite:///{tmp_path / 'chat.db'}",
    )
    session_factory = sessionmaker(bind=engine)
    models.Base.metadata.create_all(engine)
    db = session_factory()
    alice = models.User(username="alice", email="alice@example.com", hashed_password="x")
    bob = models.User(username="bob", email="bob@example.com", hashed_password="x")
    outsider = models.User(username="outsider", email="out@example.com", hashed_password="x")
    db.add_all([alice, bob, outsider])
    db.flush()
    session = models.GameSession(name="Chat", session_code="CHAT", owner_id=alice.id)
    db.add(session)
    db.flush()
    db.add_all([
        models.GamePlayer(session_id=session.id, user_id=alice.id, role="owner"),
        models.GamePlayer(session_id=session.id, user_id=bob.id, role="player"),
    ])
    ids = session.id, alice.id, bob.id, outsider.id
    db.commit()
    db.close()

    monkeypatch.setattr(chat_module, "SessionLocal", session_factory)
    try:
        yield session_factory, *ids
    finally:
        engine.dispose()


def _message(operation_id="operation-1", **data):
    payload = {
        "message": {
            "id": operation_id,
            "user": "untrusted-name",
            "text": "secret",
            "timestamp": 123,
        },
        **data,
    }
    return Message(MessageType.CHAT, payload)


@pytest.mark.asyncio
async def test_whisper_without_recipient_fails_without_delivery(chat_db):
    _, session_id, alice_id, _, _ = chat_db
    harness = ChatHarness(session_id, alice_id, {"alice-client": {"user_id": alice_id, "username": "alice"}})

    result = await harness.handle_chat(_message(channel="whisper"), "alice-client")

    assert result.type == MessageType.ERROR
    harness.broadcast_to_session.assert_not_awaited()
    harness.send_to_client.assert_not_awaited()


@pytest.mark.asyncio
async def test_whisper_requires_recipient_membership(chat_db):
    _, session_id, alice_id, _, outsider_id = chat_db
    harness = ChatHarness(session_id, alice_id, {"alice-client": {"user_id": alice_id, "username": "alice"}})

    result = await harness.handle_chat(
        _message(channel="whisper", recipient_user_id=outsider_id),
        "alice-client",
    )

    assert result.type == MessageType.ERROR
    harness.broadcast_to_session.assert_not_awaited()


@pytest.mark.asyncio
async def test_whisper_is_scoped_and_idempotent(chat_db):
    session_factory, session_id, alice_id, bob_id, _ = chat_db
    clients = {
        "alice-client": {"user_id": alice_id, "username": "alice"},
        "bob-client": {"user_id": bob_id, "username": "bob"},
    }
    harness = ChatHarness(session_id, alice_id, clients)
    message = _message(channel="whisper", recipient_user_id=bob_id)

    first = await harness.handle_chat(message, "alice-client")
    second = await harness.handle_chat(message, "alice-client")

    assert first.type == MessageType.CHAT_CONFIRMATION
    assert Message.from_json(first.to_json()).data == first.data
    assert Message.from_json(second.to_json()).data == second.data
    assert first.data["client_operation_id"] == "operation-1"
    assert first.data["chat_message"]["id"] != "operation-1"
    assert second.data["chat_message"]["id"] == first.data["chat_message"]["id"]
    harness.send_to_client.assert_awaited_once()
    harness.broadcast_to_session.assert_not_awaited()
    with session_factory() as db:
        assert db.query(models.ChatMessage).count() == 1


@pytest.mark.asyncio
async def test_whisper_is_visible_live_and_in_history_to_dm(chat_db):
    _, session_id, alice_id, bob_id, _ = chat_db
    clients = {
        "alice-client": {"user_id": alice_id, "username": "alice", "role": "player"},
        "bob-client": {"user_id": bob_id, "username": "bob", "role": "player"},
        "dm-client": {"user_id": alice_id, "username": "alice", "role": "co_dm"},
    }
    harness = ChatHarness(session_id, alice_id, clients)
    await harness.handle_chat(
        _message(channel="whisper", recipient_user_id=bob_id),
        "alice-client",
    )

    delivered_clients = {
        call.args[1] for call in harness.send_to_client.await_args_list
    }
    assert delivered_clients == {"bob-client", "dm-client"}

    result = await harness.handle_chat_request(
        Message(MessageType.CHAT_REQUEST, {"count": 30}),
        "dm-client",
    )
    assert result.data["messages"][0]["text"] == "secret"
    assert Message.from_json(result.to_json()).data == result.data


@pytest.mark.parametrize("change", ["text", "channel", "recipient", "table_id", "timestamp"])
async def test_chat_operation_id_rejects_a_changed_submission(chat_db, change):
    factory, session_id, alice_id, bob_id, third_user_id = chat_db
    with factory.begin() as db:
        db.add(models.GamePlayer(session_id=session_id, user_id=third_user_id, role="player"))
    clients = {
        "alice-client": {"user_id": alice_id, "username": "alice"},
        "bob-client": {"user_id": bob_id, "username": "bob"},
        "third-client": {"user_id": third_user_id, "username": "third"},
    }
    harness = ChatHarness(session_id, alice_id, clients)
    data = {
        "client_operation_id": "first",
        "text": "secret",
        "channel": "whisper",
        "recipient_user_id": bob_id,
        "table_id": "first-table",
        "timestamp": 123,
    }
    accepted = await harness.handle_chat(Message(MessageType.CHAT, data), "alice-client")
    assert accepted.type == MessageType.CHAT_CONFIRMATION
    changes = {
        "text": {"text": "changed"},
        "channel": {"channel": "public", "recipient_user_id": None},
        "recipient": {"recipient_user_id": third_user_id},
        "table_id": {"table_id": "second-table"},
        "timestamp": {"timestamp": 124},
    }
    response = await harness.handle_chat(Message(MessageType.CHAT, {**data, **changes[change]}), "alice-client")

    assert response.type == MessageType.ERROR
    assert response.data == {"error": "Chat operation ID already belongs to a different submission"}
    harness.broadcast_to_session.assert_not_awaited()
    assert [call.args[1] for call in harness.send_to_client.await_args_list] == ["bob-client"]
    with factory() as db:
        row = db.query(models.ChatMessage).one()
        assert row.to_dict() == accepted.data["chat_message"]


async def test_chat_retry_returns_the_current_tombstone_after_recipient_leaves(chat_db):
    factory, session_id, alice_id, bob_id, _ = chat_db
    harness = ChatHarness(session_id, alice_id, {"alice-client": {"user_id": alice_id, "username": "alice"}})
    original = await harness.handle_chat(
        _message(channel="whisper", recipient_user_id=bob_id), "alice-client",
    )
    row_id = original.data["chat_message"]["id"]
    redacted = await harness.handle_chat_moderate(
        Message(MessageType.CHAT_MODERATE, {"action": "redact", "message_id": row_id}), "alice-client",
    )
    with factory.begin() as db:
        db.query(models.GamePlayer).filter_by(session_id=session_id, user_id=bob_id).delete()
    retry = await harness.handle_chat(Message(MessageType.CHAT, {
        "client_operation_id": "operation-1", "text": " secret ", "channel": "whisper",
        "recipient_user_id": str(bob_id), "timestamp": 123.0,
    }), "alice-client")

    assert retry.type == MessageType.CHAT_CONFIRMATION
    assert retry.data["chat_message"] == redacted.data["message"]
    assert retry.data["chat_message"]["text"] == "[message redacted]"
    harness.broadcast_to_session.assert_not_awaited()
    harness.send_to_client.assert_not_awaited()


@pytest.mark.parametrize("second_text", ["secret", "changed"])
async def test_competing_chat_writes_publish_once_and_compare_the_winner(chat_db, monkeypatch, second_text):
    factory, session_id, alice_id, _, _ = chat_db
    harness = ChatHarness(session_id, alice_id, {"alice-client": {"user_id": alice_id, "username": "alice"}})
    create = chat_module.crud.create_chat_message
    insert_barrier = threading.Barrier(2)

    def competing_insert(db, intent):
        insert_barrier.wait(timeout=5)
        return create(db, intent)

    monkeypatch.setattr(chat_module.crud, "create_chat_message", competing_insert)
    results = await asyncio.gather(
        harness.handle_chat(_message(), "alice-client"),
        harness.handle_chat(Message(MessageType.CHAT, {
            "client_operation_id": "operation-1", "text": second_text, "timestamp": 123,
        }), "alice-client"),
    )

    with factory() as db:
        row = db.query(models.ChatMessage).one().to_dict()
    harness.broadcast_to_session.assert_awaited_once()
    assert harness.broadcast_to_session.await_args.args[0].data["message"] == row
    if second_text == "secret":
        assert [result.type for result in results] == [MessageType.CHAT_CONFIRMATION] * 2
        assert [result.data["chat_message"] for result in results] == [row, row]
    else:
        winner = 0 if row["text"] == "secret" else 1
        assert results[winner].data["chat_message"] == row
        assert results[1 - winner].type == MessageType.ERROR
        assert results[1 - winner].data == {"error": "Chat operation ID already belongs to a different submission"}


@pytest.mark.asyncio
async def test_owner_redacts_own_message_and_dm_deletes_any_message(chat_db):
    session_factory, session_id, alice_id, bob_id, _ = chat_db
    clients = {
        "alice-client": {"user_id": alice_id, "username": "alice", "role": "player"},
        "bob-client": {"user_id": bob_id, "username": "bob", "role": "co_dm"},
    }
    harness = ChatHarness(session_id, alice_id, clients)
    sent = await harness.handle_chat(_message(), "alice-client")
    message_id = sent.data["chat_message"]["id"]

    redacted = await harness.handle_chat_moderate(
        Message(MessageType.CHAT_MODERATE, {
            "message_id": message_id,
            "action": "redact",
        }),
        "alice-client",
    )
    assert redacted.data["message"]["text"] == "[message redacted]"
    assert Message.from_json(redacted.to_json()).data == redacted.data

    harness.user_id = bob_id
    deleted = await harness.handle_chat_moderate(
        Message(MessageType.CHAT_MODERATE, {
            "message_id": message_id,
            "action": "delete",
            "reason": "table moderation",
        }),
        "bob-client",
    )
    assert deleted.data["message"]["text"] == "[message deleted]"
    assert Message.from_json(deleted.to_json()).data == deleted.data
    with session_factory() as db:
        row = db.query(models.ChatMessage).filter_by(message_id=message_id).one()
        assert row.text == "secret"
        assert row.deleted_at is not None
        assert db.query(models.AuditLog).filter_by(action="chat.delete").count() == 1


@pytest.mark.asyncio
async def test_unbounded_history_is_rejected(chat_db):
    _, session_id, alice_id, _, _ = chat_db
    harness = ChatHarness(session_id, alice_id, {"alice-client": {"user_id": alice_id, "username": "alice"}})

    result = await harness.handle_chat_request(
        Message(MessageType.CHAT_REQUEST, {"all": True}),
        "alice-client",
    )

    assert result.type == MessageType.ERROR


@pytest.mark.parametrize('extra,nested', [
    ({'channel': 'public'}, {'channel': 'whisper', 'recipient_user_id': 2}),
    ({'channel': 'whisper', 'recipient_user_id': 2}, {'recipient_user_id': 3}),
    ({'channel': 'whisper', 'recipient_user_id': 2.8}, {}),
    ({'channel': 'public', 'recipient_user_id': 0}, {}),
    ({}, {'timestamp': float('nan')}),
])
async def test_invalid_submission_never_persists_or_delivers(chat_db, extra, nested):
    factory, session_id, alice_id, _, _ = chat_db
    harness = ChatHarness(session_id, alice_id, {'alice': {'user_id': alice_id, 'username': 'Alice'}})
    submission = _message(**extra)
    submission.data['message'].update(nested)
    assert (await harness.handle_chat(submission, 'alice')).type == MessageType.ERROR
    harness.broadcast_to_session.assert_not_awaited()
    harness.send_to_client.assert_not_awaited()
    with factory() as db:
        assert db.query(models.ChatMessage).count() == 0


async def test_flat_submission_and_legacy_history_filters_round_trip(chat_db):
    _, session_id, alice_id, bob_id, _ = chat_db
    harness = ChatHarness(session_id, alice_id, {'alice': {'user_id': alice_id, 'username': 'Alice'}})
    data = {'text': 'hello', 'message_id': 'flat-op', 'timestamp': 0,
            'channel': 'whisper', 'recipient_user_id': str(bob_id)}
    receipt = await harness.handle_chat(Message.from_dict({'type': 'chat', 'data': data}), 'alice')
    row = receipt.data['chat_message']
    assert row['timestamp'] == 0
    assert row['recipient_user_id'] == bob_id
    query = {'limit': '101', 'after_id': '0', 'before_id': str(row['server_cursor'] + 1),
             'user_id': str(alice_id), 'channel': 'whisper'}
    history = await harness.handle_chat_request(Message.from_dict({'type': 'chat_request', 'data': query}), 'alice')
    assert history.data['requested_count'] == 100
    assert history.data['messages'] == [row]


@pytest.mark.asyncio
async def test_bounded_history_returns_visible_messages(chat_db):
    _, session_id, alice_id, _, _ = chat_db
    harness = ChatHarness(session_id, alice_id, {"alice-client": {"user_id": alice_id, "username": "alice"}})
    await harness.handle_chat(_message(), "alice-client")

    result = await harness.handle_chat_request(
        Message(MessageType.CHAT_REQUEST, {"count": 30}),
        "alice-client",
    )

    assert result.type == MessageType.CHAT
    assert result.data["count"] == 1
    assert result.data["messages"][0]["user"] == "alice"


@pytest.mark.asyncio
async def test_attachment_metadata_is_rejected_until_asset_contract_exists(chat_db):
    _, session_id, alice_id, _, _ = chat_db
    harness = ChatHarness(session_id, alice_id, {"alice-client": {"user_id": alice_id, "username": "alice"}})

    result = await harness.handle_chat(
        _message(attachments=[{"url": "https://untrusted.example/secret"}]),
        "alice-client",
    )

    assert result.type == MessageType.ERROR
    harness.broadcast_to_session.assert_not_awaited()


@pytest.mark.asyncio
async def test_chat_database_operations_run_off_event_loop(chat_db, monkeypatch):
    _, session_id, alice_id, _, _ = chat_db
    harness = ChatHarness(
        session_id,
        alice_id,
        {"alice-client": {"user_id": alice_id, "username": "alice", "role": "player"}},
    )
    event_loop_thread = threading.get_ident()
    worker_threads = {}

    def recording_wrapper(name, operation):
        def wrapped(**kwargs):
            worker_threads[name] = threading.get_ident()
            return operation(**kwargs)
        return wrapped

    monkeypatch.setattr(
        chat_module,
        "_persist_chat_message",
        recording_wrapper("write", chat_module._persist_chat_message),
    )
    monkeypatch.setattr(
        chat_module,
        "_load_chat_history",
        recording_wrapper("history", chat_module._load_chat_history),
    )
    monkeypatch.setattr(
        chat_module,
        "_moderate_chat_message",
        recording_wrapper("moderation", chat_module._moderate_chat_message),
    )

    sent = await harness.handle_chat(_message(), "alice-client")
    await harness.handle_chat_request(
        Message(MessageType.CHAT_REQUEST, {"count": 30}),
        "alice-client",
    )
    await harness.handle_chat_moderate(
        Message(MessageType.CHAT_MODERATE, {
            "message_id": sent.data["chat_message"]["id"],
            "action": "redact",
        }),
        "alice-client",
    )

    assert set(worker_threads) == {"write", "history", "moderation"}
    assert all(thread_id != event_loop_thread for thread_id in worker_threads.values())


async def test_user_chat_cannot_forge_system_metadata_or_history_cursors(chat_db):
    session_factory, session_id, alice_id, _, _ = chat_db
    harness = ChatHarness(session_id, alice_id, {'alice-client': {'user_id': alice_id, 'username': 'alice'}})
    message = _message()
    message.data['message'].update(kind='system', system_event={'type': 'character_roll'},
        server_cursor=999999, deleted=True, redacted=True, created_at='forged', arbitrary='payload')
    result = await harness.handle_chat(message, 'alice-client')
    assert result.type == MessageType.CHAT_CONFIRMATION
    delivered = harness.broadcast_to_session.await_args.args[0].data['message']
    history = await harness.handle_chat_request(Message(MessageType.CHAT_REQUEST, {'count': 30}), 'alice-client')
    with session_factory() as db:
        saved = db.query(models.ChatMessage).one()
        assert delivered['server_cursor'] == saved.id
        assert result.data['chat_message'] == delivered
        assert history.data['messages'][0] == delivered
        import json
        raw = json.loads(saved.message_json)
        assert not {'kind', 'system_event', 'server_cursor', 'deleted', 'redacted', 'created_at', 'arbitrary'} & raw.keys()
