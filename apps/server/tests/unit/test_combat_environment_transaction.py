"""Terrain and cover changes belong to combat's acceptance transaction."""
import json

import pytest
from core_table.table import CoverZone
from database import crud, models
from service.combat_environment import CombatEnvironmentDraft, stage_combat_environment
from tests.unit.test_combat_movement_transaction import game as game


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
