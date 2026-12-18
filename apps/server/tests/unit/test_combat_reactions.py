"""Pending movement and reactions share the command snapshot/receipt boundary."""

from copy import deepcopy
from dataclasses import replace
from unittest.mock import Mock

import pytest
from core_table.combat import Combatant, CombatPhase, CombatState
from core_table.conditions import ActiveCondition, ConditionType
from core_table.table import CoverZone, VirtualTable
from service import combat_reactions
from service.attack_resolver import AttackResult
from service.combat_actions import available_combat_actions
from service.combat_command_service import CombatCommandContext, CombatCommandService
from service.combat_engine import CombatEngine
from service.combat_movement import CombatMovementDraft
from service.combat_reactions import eligible_triggers


@pytest.fixture
def game():
    table = VirtualTable("Reactions", 500, 500)
    table.add_entity({"sprite_id": "mover", "position": [50, 25], "layer": "tokens"})
    table.add_entity({"sprite_id": "reactor", "position": [25, 25], "layer": "tokens"})
    mover = Combatant("moving", "mover", "Moving NPC", is_npc=True, hp=20, max_hp=20, movement_remaining=30)
    reactor = Combatant(
        "reacting",
        "reactor",
        "Player",
        controlled_by=["1"],
        hp=20,
        max_hp=20,
        actor_actions=[
            {
                "name": "Sword",
                "combat": {
                    "kind": "attack",
                    "effect": "attack_roll",
                    "damage_formula": "2",
                    "damage_type": "slashing",
                    "attack_bonus": 100,
                    "range_ft": 5.0,
                },
            }
        ],
    )
    state = CombatState(
        "reaction-encounter", "reactions", str(table.table_id), phase=CombatPhase.ACTIVE, combatants=[mover, reactor]
    )
    CombatEngine._active["reactions"] = state
    service = CombatCommandService()

    def context(role="owner", user=2, draft=None):
        draft = draft or CombatMovementDraft(table)

        def validate(_table, _sprite, old, new, path, _actor):
            return {
                "success": True,
                "movement_cost": 12.5,
                "path": path or [[old["x"], old["y"]], [new["x"], new["y"]]],
            }

        return CombatCommandContext(
            "reactions",
            str(user),
            role,
            user,
            table_lookup=draft.lookup,
            movement_draft=draft,
            validate_move=validate,
            move_sprite=lambda tid, sid, old, new, code: draft.move(
                tid, sid, old, new, code, allow_out_of_bounds=False
            ),
            mover_role=lambda uid: "owner" if uid == 2 else "player",
            resume_context=lambda role, uid: context(role, uid, draft),
        )

    yield table, state, mover, reactor, service, context
    CombatEngine._active.pop("reactions", None)


def move_payload(game):
    table = game[0]
    return {
        "type": "move",
        "actor_id": "moving",
        "table_id": str(table.table_id),
        "from_x": 50,
        "from_y": 25,
        "target_x": 175,
        "target_y": 25,
        "path": [[50, 25], [175, 25]],
    }


async def apply(game, command, context=None, sequence=1):
    result = await game[4].apply_async(
        game[4].parse_envelope({"sequence_id": sequence, "commands": [command]}), context or game[5]()
    )
    assert result.accepted, result.reason
    return result


def reply(game, use=True):
    state = CombatEngine.get_state("reactions")
    assert state is not None
    pending = state.pending_movement
    assert pending is not None
    return {
        "type": "resolve_opportunity_attack",
        "actor_id": "reacting",
        "target_id": "moving",
        "trigger_id": pending["triggers"][0]["trigger_id"],
        "use_reaction": use,
        **({"action_id": available_combat_actions(game[3])[0].action_id} if use else {}),
    }


async def test_movement_waits_without_spending_and_controlled_reaction_completes_it(game):
    table, state, mover, reactor, _, context = game
    pending = await apply(game, move_payload(game))
    assert pending.applied[0]["result"]["status"] == "awaiting_reactions"
    assert table.find_entity_by_sprite_id("mover").position == (50, 25)
    assert mover.movement_remaining == 30 and reactor.has_reaction
    assert CombatState.from_dict(deepcopy(state.to_dict())).pending_movement == state.pending_movement
    response = await apply(game, reply(game), context("player", 1), sequence=2)
    assert response.applied[0]["result"]["movement_status"] == "completed"
    assert mover.movement_remaining == 17.5 and not reactor.has_reaction


async def test_opportunity_attack_reports_damage_after_defenses(game, monkeypatch):
    mover = game[2]
    mover.damage_resistances = ['slashing']
    monkeypatch.setattr('service.attack_resolver.AttackResolver.resolve_attack',
                        lambda *_args, **_kwargs: AttackResult(hit=True, damage_dealt=5))
    await apply(game, move_payload(game))
    response = await apply(game, reply(game), game[5]('player', 1), sequence=2)

    result = response.applied[0]['result']
    assert result['damage_roll'] == 5 and result['damage'] == 2
    assert result['damage_result']['damage_dealt'] == 2
    assert mover.hp == 18


async def test_two_triggered_reactions_spend_the_budget_until_the_reactors_turn(game, monkeypatch):
    table, state, mover, reactor, _, context = game
    second = Combatant('second', 'second-token', is_npc=True, hp=20, max_hp=20)
    table.add_entity({'sprite_id': second.entity_id, 'position': [50, 25], 'layer': 'tokens'})
    state.combatants.insert(1, second)
    state.settings.reactions_per_turn = 2
    reactor.reset_turn_resources(state.settings)
    monkeypatch.setattr('service.attack_resolver.AttackResolver.resolve_attack',
                        lambda *_args, **_kwargs: AttackResult(hit=True, damage_dealt=2))

    for actor, sequence, remaining in ((mover, 1, 1), (second, 3, 0)):
        pending = await apply(game, {**move_payload(game), 'actor_id': actor.combatant_id}, sequence=sequence)
        assert pending.applied[0]['result']['status'] == 'awaiting_reactions'
        await apply(game, {**reply(game), 'target_id': actor.combatant_id}, context('player', 1),
                    sequence=sequence + 1)
        assert reactor.reactions_remaining == remaining
        assert CombatState.from_dict(state.to_dict()).combatants[2].reactions_remaining == remaining
        if remaining:
            CombatEngine.next_turn('reactions')

    assert state.get_current_combatant() is second
    assert not eligible_triggers(state, table, second, [(50, 25), (175, 25)])
    CombatEngine.next_turn('reactions')
    assert state.get_current_combatant() is reactor
    assert reactor.reactions_remaining == 2
    assert state.pending_movement is None
    assert context  # movement is staged until protocol publication
    assert mover.hp <= 20


@pytest.mark.parametrize('incapacitated', [False, True])
async def test_pass_does_not_spend_reaction(game, incapacitated):
    mover = game[2]
    if incapacitated:
        mover.conditions = [ActiveCondition('condition', ConditionType.INCAPACITATED, 'test', 'permanent')]
    pending = await apply(game, move_payload(game))
    assert pending.applied[0]['result']['status'] == 'awaiting_reactions'
    result = await apply(game, reply(game, False), game[5]("player", 1), sequence=2)
    assert result.applied[0]["result"]["movement_status"] == "completed"
    assert mover.movement_remaining == 17.5
    assert game[3].has_reaction


@pytest.mark.parametrize(
    "change", [{"trigger_id": "foreign"}, {"actor_id": "moving"}, {"target_id": "reacting"}, {"action_id": "foreign"}]
)
async def test_forged_trigger_preserves_pending_state_and_resources(game, change):
    await apply(game, move_payload(game))
    before = deepcopy(game[1].to_dict())
    result = await game[4].apply_async(
        game[4].parse_envelope({"commands": [{**reply(game), **change}]}), game[5]("player", 1)
    )
    assert not result.accepted
    current = CombatEngine.get_state("reactions")
    assert current is not None and current.to_dict() == before


async def test_other_user_cannot_pass_another_players_reaction(game):
    await apply(game, move_payload(game))
    result = await game[4].apply_async(game[4].parse_envelope({"commands": [reply(game, False)]}), game[5]("player", 3))
    assert not result.accepted and "control" in result.reason


@pytest.mark.parametrize('mover_is_npc,reactor_is_npc,mover_faction,reactor_faction,hostile', [
    (True, False, None, None, True),
    (True, False, 'party', None, False),
    (True, True, None, 'rivals', True),
    (False, False, None, 'rivals', True),
    (True, False, 'neutral', None, False),
    (True, False, None, 'neutral', False),
])
def test_reaction_factions_are_independent_of_npc_identity(game, mover_is_npc, reactor_is_npc,
                                                         mover_faction, reactor_faction, hostile):
    table, state, mover, reactor, *_ = game
    mover.is_npc, reactor.is_npc = mover_is_npc, reactor_is_npc
    mover.reaction_faction, reactor.reaction_faction = mover_faction, reactor_faction
    triggers = eligible_triggers(state, table, mover, [(50, 25), (175, 25)])
    assert bool(triggers) is hostile


def test_a_hidden_mover_does_not_trigger_player_prompts_in_a_rival_faction(game):
    table, state, mover, reactor, *_ = game
    mover.is_npc = False
    mover.is_hidden = True
    mover.reaction_faction = 'rivals'
    assert not eligible_triggers(state, table, mover, [(50, 25), (175, 25)])
    assert reactor.has_reaction


async def test_faction_edit_requires_dm_and_waits_for_pending_reactions(game):
    _, state, mover, _, service, context = game
    command = {'type': 'dm_override', 'actor_id': mover.combatant_id,
               'override_type': 'set_reaction_faction', 'reaction_faction': 'party'}
    envelope = service.parse_envelope({'commands': [command]})
    denied = await service.apply_async(envelope, context('player', 1))
    assert not denied.accepted and denied.reason == 'DMs only'
    await apply(game, move_payload(game))
    denied = await service.apply_async(envelope, context())
    assert not denied.accepted and 'pending reactions' in denied.reason
    active = CombatEngine.get_state(state.session_id)
    assert active is not None and active.combatants[0].reaction_faction is None


async def test_npc_controller_cannot_answer_a_dm_reaction(game):
    reactor = game[3]
    reactor.is_npc = True
    reactor.reaction_faction = 'rivals'
    await apply(game, move_payload(game))
    result = await game[4].apply_async(
        game[4].parse_envelope({"commands": [reply(game, False)]}), game[5]("player", 1),
    )
    assert not result.accepted and "control" in result.reason
    assert (await apply(game, reply(game, False), sequence=2)).applied[0]["result"]["movement_status"] == "completed"


async def test_expiry_is_internal_and_does_not_consume_reaction(game, monkeypatch):
    await apply(game, move_payload(game))
    expiry = {"type": "expire_opportunity_attacks", "actor_id": "moving"}
    rejected = await game[4].apply_async(game[4].parse_envelope({"commands": [expiry]}), game[5]())
    assert not rejected.accepted
    state = CombatEngine.get_state("reactions")
    assert state is not None and state.pending_movement is not None
    deadline = state.pending_movement["expires_at"] + 1
    monkeypatch.setattr("service.combat_reactions.time.time", lambda: deadline)
    result = await apply(game, expiry, replace(game[5](), internal_expiry=True), sequence=3)
    assert result.applied[0]["result"]["movement_status"] == "completed"
    assert game[3].has_reaction


async def test_knocked_out_mover_cancels_movement(game, monkeypatch):
    await apply(game, move_payload(game))
    game[2].hp = 0
    result = await apply(game, reply(game, False), game[5]("player", 1), sequence=2)
    assert result.applied[0]["result"]["movement_status"] == "cancelled"
    assert game[2].movement_remaining == 30


async def test_fatal_reaction_cancels_movement_and_opens_the_successor_turn(game, monkeypatch):
    table, state, mover, reactor, _, context = game
    reactor.has_action = False
    reactor.movement_remaining = 4
    monkeypatch.setattr('service.attack_resolver.AttackResolver.resolve_attack',
                        lambda *_args, **_kwargs: AttackResult(hit=True, damage_dealt=20))
    await apply(game, move_payload(game))

    response = await apply(game, reply(game), context('player', 1), sequence=2)

    assert response.applied[0]['result']['movement_status'] == 'cancelled'
    assert state.pending_movement is None
    assert mover.is_defeated and mover.movement_remaining == 30
    assert table.find_entity_by_sprite_id('mover').position == (50, 25)
    assert state.get_current_combatant() is reactor
    assert reactor.has_action and reactor.has_reaction
    assert reactor.movement_remaining == reactor.movement_speed


async def test_membership_revocation_cancels_movement(game):
    await apply(game, move_payload(game))
    result = await apply(game, reply(game, False), replace(game[5]("player", 1), mover_role=lambda _: None), sequence=2)
    assert result.applied[0]["result"]["movement_status"] == "cancelled"
    assert game[2].movement_remaining == 30


async def test_mover_can_cancel_but_cannot_take_another_action_while_pending(game):
    await apply(game, move_payload(game))
    result = await game[4].apply_async(
        game[4].parse_envelope({"commands": [{"type": "end_turn", "actor_id": "moving"}]}), game[5]()
    )
    assert not result.accepted and "pending" in result.reason
    current = CombatEngine.get_state("reactions")
    assert current is not None and current.pending_movement is not None
    result = await apply(
        game,
        {
            "type": "cancel_pending_move",
            "actor_id": "moving",
            "movement_id": current.pending_movement["movement_id"],
        },
        sequence=2,
    )
    assert result.applied[0]["result"]["status"] == "cancelled"


def test_path_can_enter_and_leave_reach_and_disengage_suppresses_it(game):
    table, state, mover, *_ = game
    path = [[175, 25], [50, 25], [175, 25]]
    assert eligible_triggers(state, table, mover, path)
    mover.is_disengaging = True
    assert eligible_triggers(state, table, mover, path) == []


def test_full_cover_suppresses_attack_prompts_when_cover_is_enabled(game):
    table, state, mover, *_ = game
    table.cover_zones = [CoverZone('cover', 'rect', [40, 10, 20, 30], 'full')]
    path = [[50, 25], [175, 25]]
    assert eligible_triggers(state, table, mover, path, enforce_cover=False)
    assert not eligible_triggers(state, table, mover, path, enforce_cover=True)


def test_friendly_and_incapacitated_reactors_do_not_trigger(game):
    table, state, mover, reactor, *_ = game
    reactor.is_npc = True
    assert eligible_triggers(state, table, mover, [[50, 25], [175, 25]]) == []
    reactor.is_npc = False
    reactor.hp = 0
    assert eligible_triggers(state, table, mover, [[50, 25], [175, 25]]) == []


async def test_public_view_never_exposes_pending_commands_or_other_actors_trigger_ids(game):
    from service.combat_state_presenter import CombatStatePresenter

    await apply(game, move_payload(game))
    spectator = CombatStatePresenter.for_client(game[1], "spectator", 3)
    peer = CombatStatePresenter.for_client(game[1], "player", 3)
    owner = CombatStatePresenter.for_client(game[1], "player", 1)
    assert spectator is not None and peer is not None and owner is not None
    assert set(spectator["pending_movement"]) == {"movement_id", "expires_at"}
    assert "reaction_prompts" not in spectator and "reaction_prompts" not in peer
    assert owner["reaction_prompts"][0]["trigger_id"] == game[1].pending_movement["triggers"][0]["trigger_id"]
    assert "requester_user_id" not in str(spectator)


async def test_persisted_window_survives_restart_and_duplicate_resolution_spends_once(game, monkeypatch):
    from database import crud, models
    from service.combat_persistence_service import CombatPersistenceService
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    engine = create_engine("sqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    factory = sessionmaker(bind=engine)
    models.Base.metadata.create_all(engine)
    with factory() as db:
        db.add_all(
            [
                models.User(id=1, username="player", hashed_password="x"),
                models.User(id=2, username="dm", hashed_password="x"),
            ]
        )
        db.flush()
        session = models.GameSession(name="Game", session_code="reactions", owner_id=2)
        db.add(session)
        db.flush()
        crud.save_table_to_db(db, game[0], session.id)
    game[4]._persistence = CombatPersistenceService(factory)
    await apply(game, move_payload(game), sequence=41)
    with factory() as db:
        saved = crud.load_active_combat_encounter(db, "reactions")
        assert saved is not None
        assert saved["pending_movement"] is not None
    CombatEngine._active["reactions"] = CombatState.from_dict(saved)
    command = reply(game, False)
    context = game[5]("player", 1)
    accepted = await apply(game, command, context, sequence=42)
    duplicate = await apply(game, command, game[5]("player", 1), sequence=42)
    assert duplicate.duplicate and duplicate.applied == accepted.applied
    with factory() as db:
        saved = crud.load_active_combat_encounter(db, "reactions")
        assert saved is not None
        assert saved["pending_movement"] is None
        assert saved["combatants"][0]["movement_remaining"] == 17.5
        table, _ = crud.load_table_from_db(db, str(game[0].table_id))
        assert table is not None
        token = table.find_entity_by_sprite_id("mover")
        assert token is not None and token.position == (175, 25)
    engine.dispose()


async def test_persistence_failure_restores_window_and_spends_nothing(game):
    await apply(game, move_payload(game))
    current = CombatEngine.get_state("reactions")
    assert current is not None
    before = deepcopy(current.to_dict())

    class FailingPersistence:
        @staticmethod
        def requester_key(*_args):
            return "player"

        @staticmethod
        def find_result(*_args):
            return None

        @staticmethod
        def persist_accepted(**_kwargs):
            raise RuntimeError("storage failed")

    game[4]._persistence = FailingPersistence()
    result = await game[4].apply_async(
        game[4].parse_envelope({"sequence_id": 2, "commands": [reply(game, False)]}), game[5]("player", 1)
    )
    assert not result.accepted
    restored = CombatEngine.get_state("reactions")
    assert restored is not None and restored.to_dict() == before
    assert game[0].find_entity_by_sprite_id("mover").position == (50, 25)






@pytest.mark.parametrize('end',[(175,175),(25,175),(-125,125)])
def test_reach_exit_at_an_angle_does_not_lose_the_trigger_to_rounding(game,end):
    assert eligible_triggers(game[1],game[0],game[2],[[50,25],end])


def test_occluded_exit_does_not_hide_a_later_visible_exit_on_the_same_route(game, monkeypatch):
    from types import SimpleNamespace

    table, state, mover, reacting_actor, *_ = game
    token = table.find_entity_by_sprite_id("mover")
    reactor = table.find_entity_by_sprite_id("reactor")
    assert token is not None and reactor is not None
    token.position = (240, 200)
    reactor.position = (200, 200)
    mover.movement_remaining = 60
    table.walls["screen"] = SimpleNamespace(
        blocks_sight=True, is_door=False, x1=235, y1=150, x2=235, y2=235,
    )
    reacting_actor.actor_actions.append({
        **reacting_actor.actor_actions[0], "name": "Second sword",
    })
    copy_scene = Mock(wraps=combat_reactions._copy_reaction_scene)
    check_geometry = Mock(wraps=combat_reactions.validate_targets)
    monkeypatch.setattr(combat_reactions, "_copy_reaction_scene", copy_scene)
    monkeypatch.setattr(combat_reactions, "validate_targets", check_geometry)
    # Leave reach behind the screen, go around it, then leave visible reach.
    path = [[240, 200], [275, 200], [275, 275], [200, 275], [200, 225], [200, 125]]
    triggers = eligible_triggers(state, table, mover, path)
    assert len(triggers) == 1
    assert triggers[0]["action_ids"] == [action.action_id for action in available_combat_actions(reacting_actor)]
    assert triggers[0]["point"] == pytest.approx([200, 150], abs=1e-6)
    assert triggers[0]["route_order"] > 4
    assert token.position == (240, 200)
    copy_scene.assert_called_once_with(table, mover)
    assert check_geometry.call_count == 2
