"""Tests for difficult terrain movement cost and table terrain model."""
import pytest
from core_table.session_rules import SessionRules
from core_table.table import CoverZone, VirtualTable

# ── CoverZone model tests ─────────────────────────────────────────────────────

def test_cover_zone_to_dict():
    z = CoverZone(zone_id='z1', shape_type='rect', coords=[0, 0, 50, 50], cover_tier='half', label='Wall')
    d = z.to_dict()
    assert d['zone_id'] == 'z1'
    assert d['cover_tier'] == 'half'
    assert d['coords'] == [0, 0, 50, 50]


def test_cover_zone_from_dict():
    d = {'zone_id': 'z2', 'shape_type': 'circle', 'coords': [100, 100, 25], 'cover_tier': 'three_quarters', 'label': ''}
    z = CoverZone.from_dict(d)
    assert z.zone_id == 'z2'
    assert z.shape_type == 'circle'
    assert z.cover_tier == 'three_quarters'


def test_cover_zone_roundtrip():
    z = CoverZone(zone_id='z3', shape_type='polygon', coords=[[0, 0], [50, 0], [50, 50]], cover_tier='full')
    z2 = CoverZone.from_dict(z.to_dict())
    assert z2.zone_id == z.zone_id
    assert z2.cover_tier == z.cover_tier


@pytest.mark.parametrize('changes', [
    {'zone_id': ''},
    {'shape_type': 'unknown'},
    {'cover_tier': 'quarter'},
    {'label': None},
    {'coords': [0, 0, '10', 10]},
    {'coords': [False, 0, 10, 10]},
    {'coords': [float('nan'), 0, 10, 10]},
    {'coords': [0, 0, 10**400, 10]},
    {'coords': [0, 0, 0, 10]},
    {'shape_type': 'circle', 'coords': [0, 0, -1]},
    {'shape_type': 'polygon', 'coords': [[0, 0], [10, 0], [10]]},
])
def test_cover_zone_rejects_invalid_geometry_and_metadata(changes):
    data = {'zone_id': 'z1', 'shape_type': 'rect', 'coords': [0, 0, 10, 10]}
    with pytest.raises(ValueError):
        CoverZone.from_dict({**data, **changes})


def test_table_load_keeps_valid_cover_zones_alongside_invalid_legacy_entries():
    table = VirtualTable('Arena', 100, 100)
    valid = {'zone_id': 'keep', 'shape_type': 'rect', 'coords': [-5, -10, 20, 25]}
    table.from_dict({**table.to_dict(), 'cover_zones': [
        {'zone_id': 'missing-geometry'}, valid, {**valid, 'coords': None},
    ]})

    assert table.cover_zones == [CoverZone.from_dict(valid)]
    assert table.cover_zones[0].cover_tier == 'half'


# ── SessionRules terrain flags ────────────────────────────────────────────────

def test_session_rules_has_enforce_difficult_terrain():
    rules = SessionRules.defaults('test')
    assert hasattr(rules, 'enforce_difficult_terrain')
    assert rules.enforce_difficult_terrain is True


def test_session_rules_enforce_cover():
    rules = SessionRules.defaults('test')
    assert rules.enforce_cover is True


def test_session_rules_oa_fields():
    rules = SessionRules.defaults('test')
    assert rules.opportunity_attacks_enabled is True
    assert rules.opportunity_attack_timeout_sec == 30
