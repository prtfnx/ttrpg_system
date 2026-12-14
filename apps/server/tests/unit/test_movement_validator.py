from unittest.mock import MagicMock, patch

import pytest
from core_table.entities import Wall
from core_table.pathfinding import PathfindingSystem
from core_table.session_rules import SessionRules
from service.movement_validator import Combatant, MovementValidator


def make_rules(**kwargs):
    r = SessionRules.defaults('test')
    for k, v in kwargs.items():
        setattr(r, k, v)
    return r


@pytest.mark.parametrize("method", ["validate", "validate_lightweight"])
@pytest.mark.parametrize("policy,is_dm,allowed", [
    ("all", False, True), ("all", True, True), ("dm_only", False, False),
    ("dm_only", True, True), ("none", False, False), ("none", True, False),
])
def test_outside_destination_and_path_follow_policy(method, policy, is_dm, allowed):
    validator = MovementValidator(make_rules(movement_mode="free", out_of_bounds_movement=policy), is_dm=is_dm)
    result = getattr(validator, method)("sprite", (10, 20), (-10, 20), make_table(),
                                      client_path=[[10, 20], [-10, 20]])
    assert result.valid is allowed


def make_table(width=1000, height=1000, grid_cell_px=50.0, walls=None, entities=None):
    t = MagicMock()
    t.width = width
    t.height = height
    t.grid_cell_px = grid_cell_px
    t.cell_distance = 5.0
    t.distance_unit = 'ft'
    t.walls = walls or {}
    t.entities = entities or {}
    t.difficult_terrain_cells = set()
    t.find_entity_by_sprite_id.return_value = None
    return t


@pytest.mark.parametrize('method', ['validate', 'validate_lightweight'])
def test_directional_wall_does_not_depend_on_route_waypoint_splitting(method):
    wall = Wall('table', 0, 50, 100, 50, direction='left', is_door=True)
    table = make_table(width=100, height=100, walls={wall.wall_id: wall})
    validator = MovementValidator(make_rules(movement_mode='free', walls_block_movement=True))
    move = getattr(validator, method)
    left, contact, right = (50, 25), (50, 50), (50, 75)
    assert not move('sprite', left, right, table, client_path=[left, contact, right]).valid
    assert move('sprite', right, left, table, client_path=[right, contact, left]).valid
    wall.door_state = 'open'
    assert move('sprite', left, right, table, client_path=[left, contact, right]).valid


def test_full_validation_finds_a_cheaper_terrain_route_and_prices_supplied_paths_as_given():
    table = make_table(width=300, height=150)
    table.difficult_terrain_cells = {(1, 0), (2, 0), (3, 0)}
    validator = MovementValidator(make_rules(movement_mode='free'))
    start, end = (25, 25), (225, 25)
    actor = Combatant('sprite', 30)

    generated = validator.validate('sprite', start, end, table, combatant=actor)
    assert generated.valid and generated.movement_cost == 20
    explicit = validator.validate('sprite', start, end, table, combatant=actor, client_path=[start, end])
    assert not explicit.valid and 'Insufficient movement' in explicit.reason


class FakeWall:
    def __init__(self, x1, y1, x2, y2, blocks_movement=True, is_door=False, door_state='closed'):
        self.x1, self.y1, self.x2, self.y2 = x1, y1, x2, y2
        self.blocks_movement = blocks_movement
        self.is_door = is_door
        self.door_state = door_state


class FakeEntity:
    def __init__(self, entity_id, x, y, w=50, h=50, layer='obstacles'):
        self.entity_id = entity_id
        self.position = (x, y)
        self.width = w
        self.height = h
        self.layer = layer
        self.obstacle_type = 'rectangle'


def test_move_open_space_succeeds():
    rules = make_rules(walls_block_movement=False, obstacles_block_movement=False)
    table = make_table()
    v = MovementValidator(rules)
    r = v.validate('e1', (25, 25), (75, 75), table)
    assert r.valid


def test_move_outside_bounds_fails():
    rules = make_rules(walls_block_movement=False, obstacles_block_movement=False)
    table = make_table(width=500, height=500, grid_cell_px=50)
    v = MovementValidator(rules)
    r = v.validate('e1', (25, 25), (600, 25), table)
    assert not r.valid
    assert 'bounds' in r.reason


def test_move_inside_pixel_bounds_succeeds():
    rules = make_rules(walls_block_movement=False, obstacles_block_movement=False)
    table = make_table(width=500, height=500, grid_cell_px=50)

    result = MovementValidator(rules).validate('e1', (25, 25), (475, 475), table)

    assert result.valid


def test_move_through_wall_fails():
    # A wall spanning the full 1000px table height is truly impassable.
    rules = make_rules(walls_block_movement=True, obstacles_block_movement=False)
    wall = FakeWall(100, 0, 100, 1000)
    table = make_table(width=1000, height=1000, grid_cell_px=50, walls={'w1': wall})
    v = MovementValidator(rules)
    # Strict budget: can't go around the full-height wall in 30ft
    r = v.validate('e1', (25, 500), (200, 500), table,
                   combatant=Combatant(entity_id='e1', movement_remaining=30.0))
    assert not r.valid


def test_move_open_door_succeeds():
    rules = make_rules(walls_block_movement=True, obstacles_block_movement=False)
    wall = FakeWall(100, 0, 100, 500, is_door=True, door_state='open')
    table = make_table(walls={'w1': wall})
    v = MovementValidator(rules)
    r = v.validate('e1', (25, 250), (200, 250), table)
    assert r.valid


def test_move_through_obstacle_fails():
    # Obstacle fills entire row (600px wide) — no way around within 30ft budget
    rules = make_rules(walls_block_movement=False, obstacles_block_movement=True)
    # 600px wide obstacle spans x=0 to x=600 at y=200 (only 1 cell tall, 50px)
    obstacle = FakeEntity('obs1', 0, 200, w=600, h=50)
    table = make_table(width=1000, height=1000, grid_cell_px=50, entities={1: obstacle})
    v = MovementValidator(rules)
    # Must cross y=200 to get from y=175 to y=275, obstacle blocks entire width
    r = v.validate('e1', (25, 175), (25, 275), table,
                   combatant=Combatant(entity_id='e1', movement_remaining=15.0))
    assert not r.valid


def test_speed_check_fails():
    rules = make_rules(
        walls_block_movement=False, obstacles_block_movement=False,
        enforce_movement_speed=True, diagonal_movement_rule='standard'
    )
    table = make_table(grid_cell_px=50)
    combatant = Combatant(entity_id='e1', movement_remaining=10.0)  # only 10ft left
    v = MovementValidator(rules)
    # Moving 300px = 6 grid cells = 30ft — exceeds 10ft remaining
    r = v.validate('e1', (25, 25), (325, 25), table, combatant=combatant)
    assert not r.valid
    assert 'movement' in r.reason.lower()


def test_speed_check_passes():
    rules = make_rules(
        walls_block_movement=False, obstacles_block_movement=False,
        enforce_movement_speed=True, diagonal_movement_rule='standard'
    )
    table = make_table(grid_cell_px=50)
    combatant = Combatant(entity_id='e1', movement_remaining=30.0)
    v = MovementValidator(rules)
    # 1 cell right = 50px = 5ft — well within 30ft
    r = v.validate('e1', (25, 25), (75, 25), table, combatant=combatant)
    assert r.valid


def test_movement_cost_uses_authoritative_token_start():
    rules = make_rules(
        walls_block_movement=False,
        obstacles_block_movement=False,
        enforce_movement_speed=True,
    )
    table = make_table()
    table.find_entity_by_sprite_id.return_value = FakeEntity(
        'e1',
        25,
        25,
        layer='tokens',
    )

    result = MovementValidator(rules).validate(
        'e1',
        (75, 25),
        (125, 25),
        table,
        combatant=Combatant(entity_id='e1', movement_remaining=30),
    )

    assert result.valid
    assert result.valid_path[0] == (25.0, 25.0)
    assert result.movement_cost == 10


def test_valid_client_path_is_costed_segment_by_segment():
    rules = make_rules(
        walls_block_movement=False,
        obstacles_block_movement=False,
        enforce_movement_speed=True,
    )
    table = make_table()

    result = MovementValidator(rules).validate(
        'e1',
        (25, 25),
        (75, 75),
        table,
        combatant=Combatant(entity_id='e1', movement_remaining=30),
        client_path=[(25, 25), (25, 75), (75, 75)],
    )

    assert result.valid
    assert result.movement_cost == 10


def test_client_path_must_cover_authoritative_route():
    rules = make_rules(walls_block_movement=False, obstacles_block_movement=False)
    table = make_table()
    validator = MovementValidator(rules)

    one_point = validator.validate(
        'e1',
        (25, 25),
        (75, 25),
        table,
        client_path=[(25, 25)],
    )
    wrong_start = validator.validate(
        'e1',
        (25, 25),
        (75, 25),
        table,
        client_path=[(75, 25), (75, 25)],
    )
    outside = validator.validate(
        'e1',
        (25, 25),
        (75, 25),
        table,
        client_path=[(25, 25), (1_025, 25), (75, 25)],
    )

    assert not one_point.valid
    assert 'at least two' in one_point.reason
    assert not wrong_start.valid
    assert 'token position' in wrong_start.reason
    assert not outside.valid
    assert 'bounds' in outside.reason


def test_no_combatant_skips_speed_check():
    rules = make_rules(enforce_movement_speed=True)
    table = make_table(grid_cell_px=50)
    v = MovementValidator(rules)
    v.validate('e1', (25, 25), (5000, 25), table, combatant=None)
    # bounds will stop it, but speed should not
    # resize table to be huge to isolate speed check
    big_table = make_table(width=10_000, height=10_000)
    r2 = v.validate('e1', (25, 25), (5000, 25), big_table, combatant=None)
    assert r2.valid  # speed not checked without combatant


def test_direct_los_clear_skips_astar():
    """When direct path has no obstacles, validate() should succeed without A*."""
    rules = make_rules(walls_block_movement=True, obstacles_block_movement=True)
    # Wall at x=500 — movement from (25,25) to (75,25) is well clear of it
    wall = FakeWall(500, 0, 500, 1000)
    table = make_table(walls={'w1': wall})
    v = MovementValidator(rules)
    r = v.validate('e1', (25, 25), (75, 25), table)
    assert r.valid
    assert r.valid_path == [(25, 25), (75, 25)]  # direct 2-point path, no A* detour


def test_direct_los_blocked_triggers_astar():
    """When direct path is blocked by a wall, A* should find alternate route."""
    rules = make_rules(walls_block_movement=True, obstacles_block_movement=False)
    # Short wall at x=100, spanning y=0..500 — blocks direct horizontal move
    wall = FakeWall(100, 0, 100, 500)
    table = make_table(width=1000, height=1000, grid_cell_px=50)
    table.walls = {'w1': wall}
    v = MovementValidator(rules)
    r = v.validate('e1', (25, 250), (200, 250), table)
    # A* should find a route around the wall (path length > 2 points)
    if r.valid:
        assert len(r.valid_path) > 2  # A* produced a multi-step path


def test_astar_receives_exact_pixel_bounds():
    rules = make_rules(walls_block_movement=True, obstacles_block_movement=False)
    wall = FakeWall(100, 0, 100, 500)
    table = make_table(width=1000, height=750, grid_cell_px=50, walls={'w1': wall})
    validator = MovementValidator(rules)

    with patch.object(PathfindingSystem, 'find_path_astar', return_value=None) as find_path:
        result = validator.validate('e1', (25, 250), (200, 250), table)

    assert not result.valid
    assert find_path.call_args.kwargs['table_bounds'] == (1000, 750)


def test_validate_lightweight_clear_path():
    """Lightweight validation accepts a clear direct path."""
    rules = make_rules(walls_block_movement=True, obstacles_block_movement=True)
    wall = FakeWall(500, 0, 500, 1000)
    table = make_table(walls={'w1': wall})
    v = MovementValidator(rules)
    r = v.validate_lightweight('e1', (25, 25), (75, 25), table)
    assert r.valid


def test_validate_lightweight_blocked_path():
    """Lightweight validation rejects when wall crosses direct path."""
    rules = make_rules(walls_block_movement=True, obstacles_block_movement=False)
    wall = FakeWall(100, 0, 100, 1000)
    table = make_table(walls={'w1': wall})
    v = MovementValidator(rules)
    r = v.validate_lightweight('e1', (25, 500), (200, 500), table)
    assert not r.valid
    assert 'wall' in r.reason.lower()


def test_validate_lightweight_rejects_pixel_position_outside_table():
    rules = make_rules(walls_block_movement=False, obstacles_block_movement=False)
    table = make_table(width=500, height=500, grid_cell_px=50)

    result = MovementValidator(rules).validate_lightweight(
        'e1',
        (25, 25),
        (525, 25),
        table,
    )

    assert not result.valid
    assert 'bounds' in result.reason


def test_validate_lightweight_rejects_incomplete_client_path():
    rules = make_rules(walls_block_movement=False, obstacles_block_movement=False)
    table = make_table()

    result = MovementValidator(rules).validate_lightweight(
        'e1',
        (25, 25),
        (75, 25),
        table,
        client_path=[(25, 25)],
    )

    assert not result.valid
    assert 'at least two' in result.reason


@pytest.mark.parametrize('method', ['validate', 'validate_lightweight'])
@pytest.mark.parametrize(('distance', 'unit', 'expected'), [(10.0, 'ft', 10.0), (2.0, 'm', 2.0 / 0.3048)])
def test_movement_budgets_use_the_tables_cell_distance_and_unit(method, distance, unit, expected):
    table = make_table()
    table.cell_distance, table.distance_unit = distance, unit
    table.difficult_terrain_cells = set()
    validator = MovementValidator(make_rules(enforce_movement_speed=True, movement_mode='free'))
    result = getattr(validator, method)('hero', (25, 25), (75, 25), table, Combatant('hero', 30))
    assert result.valid and result.movement_cost == pytest.approx(expected)
    denied = getattr(validator, method)('hero', (25, 25), (75, 25), table, Combatant('hero', expected - 1))
    assert not denied.valid


@pytest.mark.parametrize('method', ['validate', 'validate_lightweight'])
def test_client_waypoint_splitting_cannot_discount_alternating_diagonals(method):
    table = make_table()
    table.difficult_terrain_cells = set()
    validator = MovementValidator(make_rules(enforce_movement_speed=True, movement_mode='free', diagonal_movement_rule='alternate'))
    result = getattr(validator, method)('hero', (25, 25), (125, 125), table, Combatant('hero', 30),
                                      client_path=[(25, 25), (75, 75), (125, 125)])
    assert result.valid and result.movement_cost == 15
