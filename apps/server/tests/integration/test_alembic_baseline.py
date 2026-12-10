import logging
import os
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from database.models import Base, CombatEncounter, GameSession, User
from database.url import normalize_database_url
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.orm import Session

SERVER_ROOT = Path(__file__).resolve().parents[2]
ALEMBIC_INI = SERVER_ROOT / "alembic.ini"
HEAD_REVISION = "0018_combat_move_effects"


def _config(monkeypatch, database_url: str) -> Config:
    monkeypatch.setenv("DATABASE_URL", database_url)
    config = Config(ALEMBIC_INI)
    config.attributes["database_url"] = database_url
    return config


def test_baseline_upgrades_an_empty_database_to_model_head(tmp_path, monkeypatch):
    database_path = tmp_path / "baseline.db"
    database_url = f"sqlite:///{database_path.as_posix()}"
    config = _config(monkeypatch, database_url)
    application_logger = logging.getLogger("ttrpg.application")
    monkeypatch.setattr(application_logger, "disabled", False)

    command.upgrade(config, "head")

    assert application_logger.disabled is False

    engine = create_engine(database_url)
    try:
        tables = set(inspect(engine).get_table_names())
        with engine.connect() as connection:
            revision = connection.execute(
                text("SELECT version_num FROM alembic_version")
            ).scalar_one()
            quota_state_ids = connection.execute(
                text("SELECT id FROM asset_quota_state ORDER BY id")
            ).scalars().all()
    finally:
        engine.dispose()

    assert tables == set(Base.metadata.tables) | {"alembic_version"}
    assert revision == HEAD_REVISION
    assert quota_state_ids == [1]
    assert {
        index["name"] for index in inspect(engine).get_indexes("paint_objects")
    } >= {
        "ix_paint_objects_table_id_id",
        "ix_paint_objects_table_z_order_id",
    }
    command.check(config)


def test_movement_effects_migration_preserves_legacy_combat_receipts(tmp_path, monkeypatch):
    database_url = f"sqlite:///{(tmp_path / 'combat-upgrade.db').as_posix()}"
    config = _config(monkeypatch, database_url)
    command.upgrade(config, '0017_pending_combat_movement')
    engine = create_engine(database_url)
    try:
        with Session(engine) as db:
            owner = User(username='legacy-combat-owner', hashed_password='unused')
            db.add(owner)
            db.flush()
            session = GameSession(name='Legacy combat', session_code='LEGACY', owner_id=owner.id)
            db.add(session)
            db.flush()
            db.add(CombatEncounter(encounter_id='legacy-combat', table_id='legacy-table', session_id=session.id))
            db.flush()
            db.execute(text("""INSERT INTO combat_actions
                (encounter_id, requester_key, sequence_id, command_type, command_payload_json,
                 result_payload_json, state_before_json, state_after_hash, state_version)
                VALUES ('legacy-combat', 'user:1', 5, 'move', '{}', '{}', '{}', 'saved-hash', 2)
            """))
            db.commit()
        command.upgrade(config, 'head')
        with engine.connect() as connection:
            assert connection.execute(text("""SELECT sequence_id, state_after_hash, movement_effects_json
                FROM combat_actions WHERE encounter_id = 'legacy-combat'""")).one() == (5, 'saved-hash', None)
    finally:
        engine.dispose()


def test_settings_revision_migration_preserves_existing_table_settings(tmp_path, monkeypatch):
    database_url = f"sqlite:///{(tmp_path / 'settings-upgrade.db').as_posix()}"
    config = _config(monkeypatch, database_url)
    command.upgrade(config, '0014_table_deletion_tombstones')
    engine = create_engine(database_url)
    try:
        with Session(engine) as db:
            db.add(User(id=1, username='owner', hashed_password='unused'))
            db.flush()
            db.add(GameSession(id=1, name='Game', session_code='SETTINGS', owner_id=1))
            db.flush()
            _seed_old_table(db, 1, 'scene', 'Preserved', 75)
            db.commit()
        command.upgrade(config, 'head')
        with engine.connect() as connection:
            assert connection.execute(text('SELECT name, grid_cell_px, settings_revision FROM virtual_tables')).one() == ('Preserved', 75, 0)
    finally:
        engine.dispose()


def _seed_old_table(db, session_id, table_id, name, grid_cell_px=50):
    db.execute(text('INSERT INTO virtual_tables (table_id, name, width, height, session_id, '
                    'position_x, position_y, scale_x, scale_y, dynamic_lighting_enabled, '
                    'ambient_light_level, grid_cell_px, cell_distance, grid_enabled, snap_to_grid) '
                    'VALUES (:table_id, :name, 1000, 1000, :session_id, 0, 0, 1, 1, 0, 1, :grid_cell_px, 5, 1, 1)'),
               dict(table_id=table_id, name=name, session_id=session_id, grid_cell_px=grid_cell_px))


def test_baseline_downgrade_drops_application_schema(tmp_path, monkeypatch):
    database_path = tmp_path / "downgrade.db"
    database_url = f"sqlite:///{database_path.as_posix()}"
    config = _config(monkeypatch, database_url)

    command.upgrade(config, "head")
    command.downgrade(config, "base")

    engine = create_engine(database_url)
    try:
        assert set(inspect(engine).get_table_names()) <= {"alembic_version"}
    finally:
        engine.dispose()


def test_paint_migration_seeds_state_for_existing_tables(tmp_path, monkeypatch):
    database_path = tmp_path / "paint-upgrade.db"
    database_url = f"sqlite:///{database_path.as_posix()}"
    config = _config(monkeypatch, database_url)
    command.upgrade(config, "0009_table_previews")
    engine = create_engine(database_url)

    try:
        with Session(engine) as db:
            user = User(username="paint-owner", hashed_password="hash")
            db.add(user)
            db.flush()
            session = GameSession(
                name="Paint migration",
                session_code="PAINT001",
                owner_id=user.id,
            )
            db.add(session)
            db.flush()
            # Seed the old schema without relying on columns added to today's ORM.
            _seed_old_table(db, session.id, '9e8ed60d-f18c-4f47-a5ce-fc04db50506a', 'Existing table')
            db.commit()

        command.upgrade(config, "head")
        with engine.connect() as connection:
            assert connection.execute(text(
                "SELECT table_id, revision, next_z_order FROM paint_state"
            )).one() == (
                "9e8ed60d-f18c-4f47-a5ce-fc04db50506a",
                0,
                1,
            )

        command.downgrade(config, "0009_table_previews")
        tables = set(inspect(engine).get_table_names())
        assert "paint_state" not in tables
        assert "paint_objects" not in tables
        assert "paint_operation_results" not in tables
        assert "paint_strokes" in tables
    finally:
        engine.dispose()


def test_alembic_commands_prefer_dedicated_migration_url(tmp_path, monkeypatch):
    runtime_path = tmp_path / "runtime.db"
    migration_path = tmp_path / "migration.db"
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{runtime_path.as_posix()}")
    monkeypatch.setenv(
        "DATABASE_MIGRATION_URL",
        f"sqlite:///{migration_path.as_posix()}",
    )

    command.upgrade(Config(ALEMBIC_INI), "head")

    assert migration_path.is_file()
    assert not runtime_path.exists()


def test_baseline_compiles_for_postgresql(monkeypatch):
    config = _config(
        monkeypatch,
        "postgresql://app:placeholder@database.invalid/ttrpg?sslmode=require",
    )
    output = StringIO()

    with redirect_stdout(output):
        command.upgrade(config, "head", sql=True)

    sql = output.getvalue()
    assert "CREATE TABLE users" in sql
    assert "CREATE TABLE character_drafts" in sql
    assert "CREATE TABLE paint_objects" in sql
    assert "JSONB" in sql
    assert 'ON "paint_objects"' in sql
    assert 'ON "session_operation_receipts"' in sql
    assert 'ON "table_deletion_tombstones"' in sql
    assert "INSERT INTO alembic_version" in sql
    assert "SERIAL" in sql
    assert "PRAGMA" not in sql
    assert "schema_migrations" not in sql


@pytest.mark.skipif(
    not os.getenv("TEST_POSTGRESQL_DATABASE_URL"),
    reason="TEST_POSTGRESQL_DATABASE_URL is not configured",
)
def test_baseline_upgrades_postgresql_database_to_head(monkeypatch):
    database_url = os.environ["TEST_POSTGRESQL_DATABASE_URL"]
    normalized_url = normalize_database_url(database_url)
    assert normalized_url.database is not None
    assert (
        "test" in normalized_url.database.lower()
        or os.getenv("ALLOW_POSTGRESQL_INTEGRATION_TARGET") == "1"
    ), (
        "Refusing PostgreSQL integration tests unless the database name contains "
        "'test' or ALLOW_POSTGRESQL_INTEGRATION_TARGET=1 is explicitly set"
    )
    engine = create_engine(normalized_url)
    try:
        existing_tables = set(inspect(engine).get_table_names())
        expected_tables = set(Base.metadata.tables) | {"alembic_version"}
        unexpected_tables = existing_tables - expected_tables
        assert not unexpected_tables, (
            "TEST_POSTGRESQL_DATABASE_URL contains tables outside the application schema: "
            f"{sorted(unexpected_tables)}"
        )
        assert not existing_tables or "alembic_version" in existing_tables, (
            "Refusing to migrate a non-empty PostgreSQL database without alembic_version"
        )
        with engine.connect() as connection:
            nonempty_tables = {
                table_name: connection.execute(
                    text(f'SELECT COUNT(*) FROM "{table_name}"')
                ).scalar_one()
                for table_name in Base.metadata.tables
                if table_name in existing_tables and table_name not in {"asset_quota_state", "application_writer_state"}
            }
        assert not {
            table_name: count
            for table_name, count in nonempty_tables.items()
            if count
        }, "Refusing Alembic integration test against nonempty application tables"

        config = _config(monkeypatch, database_url)
        command.upgrade(config, "head")
        assert set(inspect(engine).get_table_names()) == expected_tables
        command.check(config)
    finally:
        engine.dispose()


def test_chat_event_upgrade_preserves_text_without_trusting_legacy_events(tmp_path, monkeypatch):
    url = f"sqlite:///{(tmp_path / 'chat-events.db').as_posix()}"
    config = _config(monkeypatch, url)
    command.upgrade(config, '0015_table_settings_revision')
    engine = create_engine(url)
    try:
        with Session(engine) as db:
            db.add(User(id=1, username='owner', hashed_password='unused'))
            db.flush()
            db.add(GameSession(id=1, name='Chat', session_code='CHAT', owner_id=1))
            db.flush()
            db.execute(text("INSERT INTO chat_messages (message_id, client_operation_id, session_id, user_id, "
                                    "username, channel, text, message_json) VALUES ('old', 'op', 1, 1, 'owner', 'public', "
                                    ":text, :payload)"), {'text': 'A preserved roll', 'payload': '{"kind":"system"}'})
            db.commit()
        command.upgrade(config, 'head')
        with engine.connect() as connection:
            row = connection.execute(text('SELECT text, message_json, system_event_json FROM chat_messages')).one()
            assert row == ('A preserved roll', '{"kind":"system"}', None)
        command.check(config)
        command.downgrade(config, '0015_table_settings_revision')
        assert 'system_event_json' not in {column['name'] for column in inspect(engine).get_columns('chat_messages')}
    finally:
        engine.dispose()
