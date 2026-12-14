"""Geometry shared by combat targeting, threat checks, and reaction triggers."""
from __future__ import annotations

import math
from typing import TYPE_CHECKING

from core_table.entities import wall_direction_blocks
from core_table.pathfinding import PathfindingSystem

if TYPE_CHECKING:
    from core_table.table import VirtualTable


def feet_per_pixel(table: VirtualTable) -> float:
    grid = getattr(table, 'grid_cell_px', None)
    distance = getattr(table, 'cell_distance', None)
    unit = getattr(table, 'distance_unit', None)
    if (unit not in ('ft', 'm') or isinstance(grid, bool) or isinstance(distance, bool)
            or not isinstance(grid, (int, float)) or not isinstance(distance, (int, float))
            or not math.isfinite(grid) or not math.isfinite(distance) or grid <= 0 or distance <= 0):
        raise ValueError('Encounter table units are unavailable')
    scale = distance / grid / (0.3048 if unit == 'm' else 1)
    if not math.isfinite(scale) or scale <= 0:
        raise ValueError('Encounter table units are unavailable')
    return scale


def combat_token_position(table: VirtualTable, sprite_id: str) -> tuple[float, float] | None:
    finder = getattr(table, 'find_entity_by_sprite_id', None)
    token = finder(sprite_id) if callable(finder) else None
    position = getattr(token, 'position', None)
    if (not isinstance(position, (list, tuple)) or len(position) < 2
            or any(type(value) not in (int, float) or not math.isfinite(value) for value in position[:2])):
        return None
    return float(position[0]), float(position[1])


def has_clear_sight(
    table: VirtualTable,
    start: tuple[float, float],
    end: tuple[float, float],
    source_sprite_id: str,
) -> bool:
    for wall in table.walls.values():
        if not wall.blocks_sight or wall.is_door and wall.door_state == 'open':
            continue
        a, b = (wall.x1, wall.y1), (wall.x2, wall.y2)
        if (wall_direction_blocks(getattr(wall, 'direction', 'both'), a, b, start)
                and PathfindingSystem.line_segments_intersect(*start, *end, *a, *b)):
            return False
    obstacles = [entity for entity in table.entities.values() if entity.layer == 'obstacles']
    return not PathfindingSystem.is_path_blocked_by_obstacles(start, end, obstacles, source_sprite_id)
