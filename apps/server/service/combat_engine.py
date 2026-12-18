import logging
import math
import random
import time
import uuid
from dataclasses import fields

from core_table.combat import (
    ActionCost,
    CombatAction,
    Combatant,
    CombatPhase,
    CombatSettings,
    CombatState,
)
from core_table.combat_fsm import CombatFSM
from core_table.conditions import ActiveCondition, ConditionType
from core_table.dice import DiceEngine
from core_table.session_rules import SessionRules

from .spell_resolver import SpellResolver

logger = logging.getLogger(__name__)


class CombatEngine:
    """Calculate live combat transitions; the command service owns persistence."""

    AI_BEHAVIORS = {
        'aggressive',
        'defensive',
        'support',
        'cowardly',
        'berserker',
        'tactical',
    }

    # session_code → CombatState (persisted explicitly by the application owner)
    _active: dict[str, CombatState] = {}
    _COMBATANT_PAYLOAD_FIELDS = {
        field.name
        for field in fields(Combatant)
        if field.name not in {
            'combatant_id', 'entity_id', 'movement_remaining',
            'actions_remaining', 'bonus_actions_remaining', 'reactions_remaining', 'attacks_used_this_action',
        }
    }

    @classmethod
    def _combatant_from_payload(
        cls,
        entity_id: str,
        payload: dict,
        fallback_name: str = '',
    ) -> Combatant:
        values = {
            key: value
            for key, value in payload.items()
            if key in cls._COMBATANT_PAYLOAD_FIELDS
        }
        speed = values.get('movement_speed')
        movement_speed = float(speed) if speed is not None and speed != '' else 30.0
        controlled_by = [
            str(value)
            for value in (values.get('controlled_by') or [])
            if value is not None
        ]
        values.update({
            'name': str(values.get('name') or fallback_name or entity_id[:8]),
            'movement_speed': movement_speed,
            'controlled_by': controlled_by,
            'is_npc': bool(values.get('is_npc', not controlled_by)),
        })
        return Combatant(
            combatant_id=str(uuid.uuid4()),
            entity_id=entity_id,
            movement_remaining=movement_speed,
            **values,
        )

    # ── Persistence ─────────────────────────────────────────────────────────

    @classmethod
    def persist(cls, session_id: str) -> None:
        """Synchronously snapshot the current combat state to the DB."""
        state = cls._active.get(session_id)
        if not state:
            return
        try:
            from database.crud import upsert_combat_encounter
            from database.database import SessionLocal
            with SessionLocal() as db:
                upsert_combat_encounter(db, session_id, state.to_dict())
        except Exception as exc:  # never let persistence crash combat
            logger.warning('Failed to persist combat state: %s', exc)

    @classmethod
    def restore(cls, session_id: str) -> CombatState | None:
        """Restore combat from DB if not already in memory."""
        if session_id in cls._active:
            return cls._active[session_id]
        try:
            from database.crud import load_active_combat_encounter
            from database.database import SessionLocal
            with SessionLocal() as db:
                data = load_active_combat_encounter(db, session_id)
            if not data:
                return None
            state = CombatState.from_dict(data)
            cls._active[session_id] = state
            logger.info('Restored combat %s from DB for session %s', state.combat_id, session_id)
            return state
        except Exception as exc:
            logger.warning('Failed to restore combat state: %s', exc)
            return None

    # ── Lifecycle ───────────────────────────────────────────────────────────

    @classmethod
    def start_combat(
        cls,
        session_id: str,
        table_id: str,
        entity_ids: list[str],
        settings: CombatSettings | None = None,
        names: dict[str, str] | None = None,
        combatants: list[dict] | None = None,
    ) -> CombatState:
        combat_id = str(uuid.uuid4())
        state = CombatState(
            combat_id=combat_id, session_id=session_id, table_id=table_id,
            phase=CombatPhase.SETUP, started_at=time.time(),
            settings=settings or CombatSettings(),
        )
        names = names or {}
        combatants = combatants or []
        if combatants:
            for item in combatants:
                if not isinstance(item, dict):
                    continue
                eid = str(item.get('entity_id') or '')
                if not eid:
                    continue
                state.combatants.append(
                    cls._combatant_from_payload(eid, item, names.get(eid, eid[:8])),
                )
        else:
            for eid in entity_ids:
                state.combatants.append(Combatant(
                    combatant_id=str(uuid.uuid4()), entity_id=eid,
                    name=names.get(eid, eid[:8]),
                    movement_speed=30, movement_remaining=30,
                ))
        cls._active[session_id] = state

        for c in state.combatants:
            c.reset_turn_resources(state.settings)
            if state.settings.auto_roll_npc_initiative and c.is_npc and c.initiative is None:
                c.initiative = float(random.randint(1, 20) + c.initiative_modifier)

        fsm = CombatFSM(state)
        fsm.transition(CombatPhase.ACTIVE, state.settings)
        state.round_number = 1
        return state

    @classmethod
    def end_combat(cls, session_id: str) -> CombatState | None:
        state = cls._active.pop(session_id, None)
        if state:
            state.phase = CombatPhase.ENDED
        return state

    @classmethod
    def get_state(cls, session_id: str) -> CombatState | None:
        return cls._active.get(session_id)

    # ── Combatants ──────────────────────────────────────────────────────────

    @classmethod
    def add_combatant(cls, session_id: str, entity_id: str, **kwargs) -> Combatant | None:
        state = cls._active.get(session_id)
        if not state:
            return None
        c = cls._combatant_from_payload(str(entity_id), kwargs)
        c.reset_turn_resources(state.settings)
        state.combatants.append(c)
        return c

    @classmethod
    def remove_combatant(cls, session_id: str, combatant_id: str) -> bool:
        state = cls._active.get(session_id)
        if not state:
            return False
        remaining = [c for c in state.combatants if c.combatant_id != combatant_id]
        if len(remaining) == len(state.combatants):
            return False
        previous_roster = state.active_combatants()
        state.combatants = remaining
        cls._reindex_current_turn(state, previous_roster)
        return True

    # ── Initiative ──────────────────────────────────────────────────────────

    @classmethod
    def set_initiative(cls, session_id: str, combatant_id: str, value: float) -> bool:
        state = cls._active.get(session_id)
        if not state:
            return False
        for c in state.combatants:
            if c.combatant_id == combatant_id:
                c.initiative = value
                if state.settings.auto_sort_initiative:
                    previous_roster = state.active_combatants()
                    state.combatants = sorted(
                        state.combatants,
                        key=lambda x: (x.initiative or 0, x.initiative_modifier),
                        reverse=True,
                    )
                    cls._reindex_current_turn(state, previous_roster)
                return True
        return False

    @classmethod
    def roll_initiative(cls, session_id: str, combatant_id: str) -> float | None:
        state = cls._active.get(session_id)
        if not state:
            return None
        for c in state.combatants:
            if c.combatant_id == combatant_id:
                result = DiceEngine.roll('1d20')
                value = float(result.total + c.initiative_modifier)
                cls.set_initiative(session_id, combatant_id, value)
                return value
        return None

    # ── Turn Management ─────────────────────────────────────────────────────

    @classmethod
    def _reindex_current_turn(cls, state: CombatState, previous_roster: list[Combatant]) -> None:
        """Preserve the current turn or begin its successor after a roster change."""
        active = state.active_combatants()
        if not active or not previous_roster:
            state.current_turn_index = 0
            return
        previous_index = state.current_turn_index % len(previous_roster)
        current = previous_roster[previous_index]
        for index, actor in enumerate(active):
            if actor is current:
                state.current_turn_index = index
                return
        if state.phase == CombatPhase.ACTIVE:
            # The removed actor's slot now holds their successor, or the round wraps.
            cls._start_turn(state, active, previous_index)
        else:
            state.current_turn_index = previous_index % len(active)

    @classmethod
    def _set_defeated(cls, state: CombatState, actor: Combatant, defeated: bool) -> None:
        if actor.is_defeated == defeated:
            return
        previous_roster = state.active_combatants()
        actor.is_defeated = defeated
        cls._reindex_current_turn(state, previous_roster)

    @classmethod
    def next_turn(cls, session_id: str) -> dict | None:
        """Advance to next combatant. Reset their economy. Tick conditions."""
        state = cls._active.get(session_id)
        if not state or state.phase != CombatPhase.ACTIVE:
            return None

        active = state.active_combatants()
        if not active:
            return None

        return cls._start_turn(state, active, state.current_turn_index % len(active) + 1)

    @staticmethod
    def _start_turn(state: CombatState, active: list[Combatant], index: int) -> dict:
        # Skipping surprised actors can itself reach the end of the first round.
        while index < len(active) and state.round_number == 1 and active[index].surprised:
            active[index].surprised = False
            index += 1
        if index == len(active):
            index = 0
            state.round_number += 1
            for c in state.combatants:
                c.conditions = [cond for cond in c.conditions if not cond.tick()]
                c.surprised = False  # surprise only lasts round 1

        state.current_turn_index = index
        current = active[index]
        current.reset_turn_resources(state.settings)
        current.movement_remaining = current.movement_speed
        current.is_dodging = False
        current.is_disengaging = False
        return {
            'combatant_id': current.combatant_id,
            'name': current.name,
            'round_number': state.round_number,
        }

    @classmethod
    def end_turn(cls, session_id: str, combatant_id: str) -> bool:
        state = cls._active.get(session_id)
        if not state:
            return False
        current = state.get_current_combatant()
        if not current or current.combatant_id != combatant_id:
            return False
        cls.next_turn(session_id)
        return True

    # ── HP / Damage ─────────────────────────────────────────────────────────

    @classmethod
    def apply_damage(cls, session_id: str, combatant_id: str, amount: int,
                     damage_type: str = '', is_dm: bool = False) -> dict:
        state = cls._active.get(session_id)
        if not state:
            return {'error': 'no active combat'}
        for c in state.combatants:
            if c.combatant_id != combatant_id:
                continue
            # Apply resistance / immunity / vulnerability
            dt = damage_type.lower()
            if dt and dt in c.damage_immunities:
                return {
                    'new_hp': c.hp, 'temp_hp': c.temp_hp, 'absorbed': 0, 'defeated': c.is_defeated,
                    'damage_dealt': 0, 'immune': True,
                }
            if dt and dt in c.damage_vulnerabilities:
                amount = amount * 2
            elif dt and dt in c.damage_resistances:
                amount = amount // 2
            # Temp HP absorbs first
            absorbed = min(c.temp_hp, amount)
            c.temp_hp -= absorbed
            actual = amount - absorbed
            previous_hp = c.hp
            c.hp = max(0, previous_hp - actual)
            if actual > 0 and c.hp == 0:
                c.is_dodging = False
                if previous_hp > 0 or c.is_stable():
                    c.reset_death_saves()
                if not state.settings.death_saves_enabled or c.is_npc:
                    cls._set_defeated(state, c, True)
            result: dict = {
                'new_hp': c.hp, 'temp_hp': c.temp_hp, 'absorbed': absorbed, 'defeated': c.is_defeated,
                'damage_dealt': amount,
            }
            if amount > 0 and c.concentration_spell:
                maintained = False
                if c.can_take_action():
                    dc = max(10, amount // 2)
                    raw = DiceEngine.roll('1d20').total
                    modifier = c.saving_throw_modifier('constitution')
                    total = raw + modifier
                    maintained = total >= dc
                    result['concentration_roll'] = {'raw': raw, 'modifier': modifier, 'total': total, 'dc': dc}
                if maintained:
                    result['concentration_saved'] = c.concentration_spell
                else:
                    result['concentration_broken'] = c.concentration_spell
                    c.concentration_spell = None
            return result
        return {'error': 'combatant not found'}

    @classmethod
    def apply_healing(cls, session_id: str, combatant_id: str, amount: int) -> dict:
        state = cls._active.get(session_id)
        if not state:
            return {'error': 'no active combat'}
        for c in state.combatants:
            if c.combatant_id == combatant_id:
                c.hp = min(c.max_hp, c.hp + amount)
                if c.hp > 0:
                    c.reset_death_saves()
                    cls._set_defeated(state, c, False)
                return {'new_hp': c.hp}
        return {'error': 'not found'}

    # ── DM Overrides ────────────────────────────────────────────────────────

    @classmethod
    def dm_set_hp(cls, session_id: str, combatant_id: str, hp: int) -> bool:
        state = cls._active.get(session_id)
        if not state:
            return False
        for c in state.combatants:
            if c.combatant_id == combatant_id:
                c.hp = max(0, min(c.max_hp, hp))
                c.reset_death_saves()
                if c.hp == 0:
                    c.concentration_spell = None
                    c.is_dodging = False
                cls._set_defeated(state, c, c.hp <= 0)
                return True
        return False

    @classmethod
    def dm_grant_resource(cls, session_id: str, combatant_id: str,
                          resource: str, amount: float = 1) -> bool:
        state = cls._active.get(session_id)
        if not state or not math.isfinite(amount) or amount <= 0:
            return False
        for c in state.combatants:
            if c.combatant_id != combatant_id:
                continue
            if resource == 'movement':
                c.movement_remaining += amount
                return True
            if resource in (ActionCost.ACTION, ActionCost.BONUS_ACTION, ActionCost.REACTION) and amount == int(amount):
                return c.adjust_turn_resource(ActionCost(resource), int(amount))
            return False
        return False

    @classmethod
    def configure_ai(
        cls,
        session_id: str,
        combatant_id: str,
        *,
        enabled: bool | None = None,
        behavior: str | None = None,
    ) -> dict:
        state = cls._active.get(session_id)
        if not state:
            return {'error': 'No active combat'}
        if enabled is None and behavior is None:
            return {'error': 'AI configuration required'}
        if behavior is not None and behavior not in cls.AI_BEHAVIORS:
            return {'error': f'Unknown AI behavior: {behavior}'}
        for combatant in state.combatants:
            if combatant.combatant_id != combatant_id:
                continue
            if enabled is not None:
                combatant.ai_enabled = enabled
            if behavior is not None:
                combatant.ai_behavior = behavior
            return {
                'combatant_id': combatant_id,
                'ai_enabled': combatant.ai_enabled,
                'ai_behavior': combatant.ai_behavior,
            }
        return {'error': 'Combatant not found'}

    @classmethod
    def dm_revert_last_action(cls, session_id: str) -> bool:
        """Restore state_before snapshot from last logged action."""
        state = cls._active.get(session_id)
        if not state or not state.action_log:
            return False
        last = state.action_log.pop()
        if not last.state_before:
            return False
        # Restore the target and the separate action budget of the attacker.
        snap = last.state_before
        attack = snap.get('attacker', {})
        for c in state.combatants:
            if c.combatant_id == snap.get('combatant_id'):
                c.hp = snap.get('hp', c.hp)
                c.temp_hp = snap.get('temp_hp', c.temp_hp)
                c.has_action = snap.get('has_action', c.has_action)
                c.has_bonus_action = snap.get('has_bonus_action', c.has_bonus_action)
                c.has_reaction = snap.get('has_reaction', c.has_reaction)
                c.actions_remaining = snap.get('actions_remaining', c.actions_remaining)
                c.bonus_actions_remaining = snap.get('bonus_actions_remaining', c.bonus_actions_remaining)
                c.reactions_remaining = snap.get('reactions_remaining', c.reactions_remaining)
                c.attacks_used_this_action = snap.get('attacks_used_this_action', c.attacks_used_this_action)
                c.movement_remaining = snap.get('movement_remaining', c.movement_remaining)
                c.concentration_spell = snap.get('concentration_spell', c.concentration_spell)
                cls._set_defeated(state, c, snap.get('is_defeated', c.hp <= 0))
                break
        for c in state.combatants:
            if c.combatant_id == attack.get('combatant_id'):
                c.actions_remaining = attack['actions_remaining']
                c.bonus_actions_remaining = attack.get('bonus_actions_remaining', c.bonus_actions_remaining)
                c.attacks_used_this_action = attack['attacks_used_this_action']
                break
        return True

    @classmethod
    def log_action(cls, session_id: str, action: CombatAction):
        state = cls._active.get(session_id)
        if state:
            state.action_log.append(action)

    # ── Death Saves ─────────────────────────────────────────────────────────

    @classmethod
    def roll_death_save(cls, session_id: str, combatant_id: str) -> dict | None:
        """Roll for an unstable, downed combatant, or return None if ineligible."""
        state = cls._active.get(session_id)
        if not state or not state.settings.death_saves_enabled:
            return None
        for c in state.combatants:
            if c.combatant_id != combatant_id:
                continue
            if c.hp != 0 or c.is_defeated or c.is_stable():
                return None
            roll = DiceEngine.roll('1d20').total
            if roll == 20:
                c.hp = 1
                cls._set_defeated(state, c, False)
                c.reset_death_saves()
                return {'roll': roll, 'result': 'stabilized', 'combatant_id': combatant_id}
            if roll == 1:
                c.death_save_failures += 2
            elif roll < 10:
                c.death_save_failures += 1
            else:
                c.death_save_successes += 1
            if c.death_save_failures >= 3:
                cls._set_defeated(state, c, True)
                return {'roll': roll, 'result': 'dead', 'combatant_id': combatant_id,
                        'successes': c.death_save_successes, 'failures': c.death_save_failures}
            if c.is_stable():
                c.death_save_failures = 0
                return {'roll': roll, 'result': 'stable', 'combatant_id': combatant_id,
                        'successes': c.death_save_successes, 'failures': c.death_save_failures}
            return {'roll': roll, 'result': 'success' if roll >= 10 else 'failure',
                    'combatant_id': combatant_id,
                    'successes': c.death_save_successes, 'failures': c.death_save_failures}
        return None

    # ── Temp HP ─────────────────────────────────────────────────────────────

    @classmethod
    def set_temp_hp(cls, session_id: str, combatant_id: str, amount: int) -> dict | None:
        state = cls._active.get(session_id)
        if not state:
            return None
        for c in state.combatants:
            if c.combatant_id == combatant_id:
                c.temp_hp = max(0, amount)
                return {'combatant_id': combatant_id, 'temp_hp': c.temp_hp}
        return None

    # ── Resistances ─────────────────────────────────────────────────────────

    @classmethod
    def add_condition(
        cls,
        session_id: str,
        combatant_id: str,
        condition_type: str,
        *,
        source: str = 'dm',
        duration: int | None = None,
    ) -> dict:
        state = cls._active.get(session_id)
        if not state:
            return {'error': 'No active combat'}
        try:
            parsed_type = ConditionType(condition_type)
        except ValueError:
            return {'error': f'Unknown condition: {condition_type}'}
        for combatant in state.combatants:
            if combatant.combatant_id != combatant_id:
                continue
            if not any(condition.condition_type == parsed_type for condition in combatant.conditions):
                combatant.conditions.append(ActiveCondition(
                    condition_id=str(uuid.uuid4()),
                    condition_type=parsed_type,
                    source=source,
                    duration_type='rounds' if duration is not None else 'permanent',
                    duration_remaining=duration,
                ))
            result = {
                'combatant_id': combatant_id,
                'conditions': [condition.to_dict() for condition in combatant.conditions],
            }
            if combatant.concentration_spell and not combatant.can_act():
                result['concentration_broken'] = combatant.concentration_spell
                combatant.concentration_spell = None
            if combatant.is_dodging and not combatant.can_dodge():
                combatant.is_dodging = False
            return result
        return {'error': 'Combatant not found'}

    @classmethod
    def remove_condition(
        cls,
        session_id: str,
        combatant_id: str,
        condition_type: str,
    ) -> dict:
        state = cls._active.get(session_id)
        if not state:
            return {'error': 'No active combat'}
        try:
            parsed_type = ConditionType(condition_type)
        except ValueError:
            return {'error': f'Unknown condition: {condition_type}'}
        for combatant in state.combatants:
            if combatant.combatant_id != combatant_id:
                continue
            combatant.conditions = [
                condition
                for condition in combatant.conditions
                if condition.condition_type != parsed_type
            ]
            return {
                'combatant_id': combatant_id,
                'conditions': [condition.to_dict() for condition in combatant.conditions],
            }
        return {'error': 'Combatant not found'}

    @classmethod
    def set_resistances(cls, session_id: str, combatant_id: str,
                        resistances: list[str] | None = None,
                        vulnerabilities: list[str] | None = None,
                        immunities: list[str] | None = None) -> dict | None:
        state = cls._active.get(session_id)
        if not state:
            return None
        for c in state.combatants:
            if c.combatant_id == combatant_id:
                if resistances is not None:
                    c.damage_resistances = resistances
                if vulnerabilities is not None:
                    c.damage_vulnerabilities = vulnerabilities
                if immunities is not None:
                    c.damage_immunities = immunities
                return {
                    'combatant_id': combatant_id,
                    'damage_resistances': c.damage_resistances,
                    'damage_vulnerabilities': c.damage_vulnerabilities,
                    'damage_immunities': c.damage_immunities,
                }
        return None

    # ── Surprise ─────────────────────────────────────────────────────────────

    @classmethod
    def set_surprised(cls, session_id: str, combatant_ids: list[str], surprised: bool) -> dict | None:
        state = cls._active.get(session_id)
        if not state:
            return None
        updated = []
        for c in state.combatants:
            if c.combatant_id in combatant_ids:
                c.surprised = surprised
                updated.append(c.combatant_id)
        return {'updated': updated, 'surprised': surprised} if updated else None

    # ── Player Action Execution ─────────────────────────────────────────────

    @classmethod
    def execute_attack(
        cls,
        session_id: str,
        attacker_id: str,
        target_id: str,
        attack_bonus: int,
        damage_formula: str,
        damage_type: str,
        attack_type: str = 'melee',
        weapon_range_ft: float = 5.0,
        table=None,
        rules: SessionRules | None = None,
        action_cost: ActionCost = ActionCost.ACTION,
    ) -> dict:
        """Resolve an attack server-authoritatively. Returns result dict."""
        from service.attack_resolver import AttackResolver

        state = cls._active.get(session_id)
        if not state:
            return {'error': 'No active combat'}

        attacker = next((c for c in state.combatants if c.combatant_id == attacker_id), None)
        target = next((c for c in state.combatants if c.combatant_id == target_id), None)
        if not attacker or not target:
            return {'error': 'Combatant not found'}
        if target.is_defeated:
            return {'error': 'Target is already defeated'}
        continuing_attack = action_cost == ActionCost.ACTION and attacker.has_attack_in_progress()
        if not continuing_attack and attacker.remaining_turn_resource(action_cost) == 0:
            return {'error': f'No {action_cost.value.replace("_", " ")} remaining'}

        rules = rules or SessionRules(session_id=session_id, critical_hit_rule=state.settings.critical_hit_rule)
        # Direct engine calls also check range unless the session disables it.
        if table is not None and rules.enforce_range is not False:
            range_err = cls._check_range(state, attacker, target, weapon_range_ft, table)
            if range_err:
                return {'error': range_err}

        resolver = AttackResolver(rules)

        # Snapshot for undo
        state_before = {
            'combatant_id': target_id,
            'hp': target.hp, 'temp_hp': target.temp_hp,
            'is_defeated': target.is_defeated,
            'concentration_spell': target.concentration_spell,
        }
        state_before['attacker'] = {
            'combatant_id': attacker_id,
            'actions_remaining': attacker.actions_remaining,
            'bonus_actions_remaining': attacker.bonus_actions_remaining,
            'attacks_used_this_action': attacker.attacks_used_this_action,
        }

        result = resolver.resolve_attack(
            attacker, target,
            attack_bonus=attack_bonus,
            damage_formula=damage_formula,
            damage_type=damage_type,
            attack_type=attack_type,
            table=table,
            combat=state,
        )

        if not continuing_attack:
            attacker.adjust_turn_resource(action_cost, -1)
        if action_cost == ActionCost.ACTION:
            attacker.attacks_used_this_action = attacker.attacks_used_this_action + 1 if continuing_attack else 1

        damage_result: dict = {}
        if result.hit:
            damage_result = cls.apply_damage(session_id, target_id, result.damage_dealt, damage_type)
        damage_dealt = damage_result.get('damage_dealt', 0)

        # Log for audit / undo
        action = CombatAction(
            action_id=str(uuid.uuid4()),
            combat_id=state.combat_id,
            round_number=state.round_number,
            turn_index=state.current_turn_index,
            actor_id=attacker_id,
            action_type='attack',
            action_cost=action_cost.value,
            target_ids=[target_id],
            rolls=[{'attack': result.attack_roll.total if result.attack_roll else None,
                    'damage': result.damage_dealt}],
            outcome='hit' if result.hit else 'miss',
            damage_dealt=damage_dealt,
            state_before=state_before,
            timestamp=time.time(),
        )
        state.action_log.append(action)

        return {
            'hit': result.hit,
            'target_id': target_id,
            'is_critical': result.is_critical,
            'is_fumble': result.is_fumble,
            'attack_roll': result.attack_roll.total if result.attack_roll else None,
            'damage_roll': result.damage_dealt,
            'damage_dealt': damage_dealt,
            'reason': result.reason,
            **damage_result,
        }

    @classmethod
    def execute_utility(cls, session_id: str, combatant_id: str, action_type: str) -> dict:
        """Handle dash/dodge/disengage utility actions."""
        state = cls._active.get(session_id)
        if not state:
            return {'error': 'No active combat'}
        c = next((x for x in state.combatants if x.combatant_id == combatant_id), None)
        if not c:
            return {'error': 'Combatant not found'}
        if action_type not in {'dash', 'dodge', 'disengage'}:
            return {'error': f'Unsupported combat utility: {action_type}'}
        if not c.can_take_action():
            return {'error': 'Combatant cannot act'}
        if action_type == 'dash' and not c.can_move():
            return {'error': 'Combatant cannot dash while unable to move'}
        if not c.adjust_turn_resource(ActionCost.ACTION, -1):
            return {'error': 'No action remaining'}

        if action_type == 'dash':
            c.movement_remaining += c.movement_speed
        elif action_type == 'dodge':
            c.is_dodging = c.can_dodge()
        elif action_type == 'disengage':
            c.is_disengaging = True

        action = CombatAction(
            action_id=str(uuid.uuid4()),
            combat_id=state.combat_id,
            round_number=state.round_number,
            turn_index=state.current_turn_index,
            actor_id=combatant_id,
            action_type=action_type,
            action_cost='action',
            outcome=action_type,
            timestamp=time.time(),
        )
        state.action_log.append(action)
        return {'action_type': action_type, 'combatant_id': combatant_id}

    @staticmethod
    def _check_range(state: CombatState, attacker: Combatant, target: Combatant,
                     range_ft: float, table) -> str | None:
        """Return an error string if target is out of range, else None."""
        atk_sprite = table.sprite_to_entity.get(str(attacker.entity_id))
        tgt_sprite = table.sprite_to_entity.get(str(target.entity_id))
        ae = table.entities.get(atk_sprite) if atk_sprite else None
        te = table.entities.get(tgt_sprite) if tgt_sprite else None
        if ae is None or te is None:
            return None  # can't determine; allow
        dist_px = math.hypot(te.position[0] - ae.position[0], te.position[1] - ae.position[1])
        # Positions are pixels; weapon ranges are feet regardless of the
        # displayed grid unit or whether the grid is visible.
        distance = dist_px * table.cell_distance / table.grid_cell_px
        dist_ft = distance / 0.3048 if table.distance_unit == 'm' else distance
        # Preserve the existing 2.5-foot range allowance.
        if dist_ft > range_ft + 2.5:
            return f'Target out of range ({dist_ft:.0f} ft > {range_ft:.0f} ft)'
        return None

    @classmethod
    def execute_spell(
        cls,
        session_id: str,
        caster_id: str,
        spell_name: str,
        spell_level: int,
        target_ids: list,
        damage_formula: str = "",
        save_ability: str = "",
        save_dc: int = 0,
        damage_type: str = "fire",
        requires_attack_roll: bool = False,
        attack_bonus: int = 0,
        is_concentration: bool = False,
        effect: str | None = None,
        attack_type: str = 'ranged',
        save_half: bool = True,
        table=None,
        rules: SessionRules | None = None,
        action_cost: ActionCost = ActionCost.ACTION,
        *,
        healing_formula: str | None = None,
    ) -> dict:
        state = cls._active.get(session_id)
        if not state:
            return {'error': 'No active combat'}
        caster = next((x for x in state.combatants if x.combatant_id == caster_id), None)
        if not caster:
            return {'error': 'Combatant not found'}
        if caster.remaining_turn_resource(action_cost) == 0:
            return {'error': f'No {action_cost.value.replace("_", " ")} remaining'}

        targets = [x for x in state.combatants if x.combatant_id in target_ids]
        if effect == 'healing' and len(targets) != len(target_ids):
            return {'error': 'Healing targets must exist and be distinct'}
        rules = rules or SessionRules(session_id=session_id, critical_hit_rule=state.settings.critical_hit_rule)
        resolver = SpellResolver(rules)
        result = resolver.resolve_spell(
            caster, spell_name, spell_level, targets,
            damage_formula=damage_formula, save_ability=save_ability,
            save_dc=save_dc, damage_type=damage_type,
            requires_attack_roll=requires_attack_roll, attack_bonus=attack_bonus,
            effect=effect, save_half=save_half, is_concentration=is_concentration, table=table, combat=state,
            attack_type=attack_type, healing_formula=healing_formula,
        )

        if not result.success:
            return {'error': result.reason}

        caster.adjust_turn_resource(action_cost, -1)
        if is_concentration:
            caster.concentration_spell = spell_name

        # Apply damage to targets
        conc_results = []
        for entry in result.damage_results:
            before_defenses = entry['damage']
            entry['damage_before_defenses'] = before_defenses
            if before_defenses > 0:
                damage_result = cls.apply_damage(session_id, entry['target_id'], before_defenses, damage_type)
                entry['damage'] = damage_result['damage_dealt']
                conc_results.append({'target_id': entry['target_id'], **damage_result})

        healing_results = []
        if result.healing_amount is not None:
            for target in targets:
                previous_hp = target.hp
                if result.healing_amount > 0:
                    cls.apply_healing(session_id, target.combatant_id, result.healing_amount)
                healing_results.append({'target_id': target.combatant_id, 'healed': target.hp - previous_hp})

        action = CombatAction(
            action_id=str(uuid.uuid4()),
            combat_id=state.combat_id,
            round_number=state.round_number,
            turn_index=state.current_turn_index,
            actor_id=caster_id,
            action_type='spell',
            action_cost=action_cost.value,
            outcome=spell_name,
            target_ids=[target.combatant_id for target in targets],
            damage_dealt=sum(entry['damage'] for entry in result.damage_results),
            healing_done=sum(entry['healed'] for entry in healing_results),
            timestamp=time.time(),
        )
        state.action_log.append(action)
        return {
            'spell': spell_name,
            'slot_used': result.slot_used,
            'slots_remaining': caster.spell_slots.get(spell_level, 0),
            'targets_hit': result.targets_hit,
            'damage_results': result.damage_results,
            'concentration_effects': conc_results,
            **({'healing_results': healing_results} if result.healing_amount is not None else {}),
        }

    @classmethod
    def restore_spell_slot(cls, session_id: str, combatant_id: str, slot_level: int) -> dict:
        state = cls._active.get(session_id)
        if not state:
            return {'error': 'No active combat'}
        c = next((x for x in state.combatants if x.combatant_id == combatant_id), None)
        if not c:
            return {'error': 'Combatant not found'}
        max_slots = c.spell_slots_max.get(slot_level, 0)
        if max_slots == 0:
            return {'error': f'Combatant has no level-{slot_level} spell slots'}
        c.spell_slots[slot_level] = min(max_slots, c.spell_slots.get(slot_level, 0) + 1)
        return {'combatant_id': combatant_id, 'slot_level': slot_level, 'slots_remaining': c.spell_slots[slot_level]}

