"""Detached map edits for the combat acceptance transaction."""
from __future__ import annotations

import json
from copy import deepcopy
from dataclasses import dataclass

from core_table.table import CoverZone, VirtualTable
from database import crud, models
from sqlalchemy.orm import Session
from utils.time import utc_now


@dataclass(frozen=True)
class CombatEnvironmentChange:
    table_id: str
    terrain_before: frozenset[tuple[int, int]]
    terrain_after: frozenset[tuple[int, int]]
    cover_before: tuple[CoverZone, ...]
    cover_after: tuple[CoverZone, ...]

    def publish(self, table: VirtualTable) -> None:
        if str(table.table_id) != self.table_id:
            raise ValueError("Environment change does not belong to this table")
        if self.terrain_before != self.terrain_after:
            table.difficult_terrain_cells = set(self.terrain_after)
        if self.cover_before != self.cover_after:
            table.cover_zones = list(deepcopy(self.cover_after))


def stage_combat_environment(db: Session, session_id: int, change: CombatEnvironmentChange) -> None:
    """Write only the changed environment fields under the caller's transaction."""
    table = db.query(models.VirtualTable).filter_by(
        table_id=change.table_id, session_id=session_id,
    ).with_for_update().one_or_none()
    if table is None:
        raise ValueError("Combat table does not belong to this session")
    if change.terrain_before != change.terrain_after:
        if crud.load_difficult_terrain(table.difficult_terrain_json) != change.terrain_before:
            raise ValueError("Terrain changed before acceptance; reload")
        table.difficult_terrain_json = json.dumps(sorted(change.terrain_after))
    if change.cover_before != change.cover_after:
        if tuple(crud.load_cover_zones(table.cover_zones_json, change.table_id)) != change.cover_before:
            raise ValueError("Cover changed before acceptance; reload")
        table.cover_zones_json = json.dumps([zone.to_dict() for zone in change.cover_after])
    table.updated_at = utc_now()


class CombatEnvironmentDraft:
    """Copy environment fields only. The protocol owns the table lock."""

    def __init__(self, table: VirtualTable):
        self.table_id = str(table.table_id)
        self._terrain_before = frozenset(table.difficult_terrain_cells)
        self._cover_before = tuple(deepcopy(table.cover_zones))
        self.difficult_terrain_cells = set(self._terrain_before)
        self.cover_zones = list(deepcopy(self._cover_before))

    def change(self) -> CombatEnvironmentChange:
        return CombatEnvironmentChange(
            self.table_id, self._terrain_before, frozenset(self.difficult_terrain_cells),
            self._cover_before, tuple(deepcopy(self.cover_zones)),
        )
