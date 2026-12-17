import { useGameStore } from '@/store';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AvailableCombatAction } from '../../stores/combatStore';
import { useCombatStore } from '../../stores/combatStore';
import { useGameModeStore } from '../../stores/gameModeStore';
import { usePlanningStore } from '../../stores/planningStore';
import { DEFAULT_RULES, useSessionRulesStore } from '../../stores/sessionRulesStore';
import { ActionPanel } from '../ActionPanel';
import { ActionEconomyBar } from '../ActionEconomyBar';
import { GameModeSwitch } from '../GameModeSwitch';
import { TurnBanner } from '../TurnBanner';
import { InitiativePanel } from '../InitiativePanel';

const mockOptionalProtocol = { sendMessage: vi.fn() };

vi.mock('@lib/api', () => ({
  useOptionalProtocol: vi.fn(() => ({ protocol: mockOptionalProtocol })),
}));
vi.mock('@lib/websocket', () => ({
  createMessage: vi.fn((type, data) => ({ type, data })),
  MessageType: {
    COMBAT_COMMAND: 'combat_command',
    GAME_MODE_CHANGE: 'GAME_MODE_CHANGE',
  },
}));
vi.mock('@features/session/types/roles', () => ({
  isDM: (role: string) => role === 'owner' || role === 'dm',
}));

const sword: AvailableCombatAction = {
  action_id: 'sword', name: 'Sword', kind: 'attack', effect: 'attack_roll',
  damage_formula: '1d6', damage_type: 'slashing', range_ft: 5, attack_type: 'melee',
  attack_bonus: 4, spell_level: 0, save_ability: null, save_dc: 0, save_half: false,
  is_concentration: false, max_targets: 1,
};
const bolt: AvailableCombatAction = {
  ...sword, action_id: 'bolt', name: 'Arcane bolt', kind: 'spell', effect: 'automatic',
  damage_type: 'force', range_ft: 60, spell_level: 1,
};

const makeCombatant = (overrides = {}) => ({
  combatant_id: 'c1',
  entity_id: 'e1',
  character_id: null,
  name: 'Goblin',
  initiative: 12,
  has_action: true,
  has_bonus_action: true,
  has_reaction: true,
  movement_remaining: 30,
  movement_speed: 30,
  hp: 10,
  max_hp: 10,
  temp_hp: 0,
  armor_class: 12,
  conditions: [],
  is_npc: true,
  is_hidden: false,
  is_defeated: false,
  controlled_by: ['42'],
  ai_enabled: false,
  ai_behavior: 'passive',
  available_actions: [sword, bolt],
  ...overrides,
});

const baseCombat = {
  combat_id: 'combat1',
  session_id: 'session1',
  table_id: 'table1',
  phase: 'active' as const,
  round_number: 1,
  current_turn_index: 0,
  combatants: [makeCombatant()],
  action_log: [],
  started_at: Date.now(),
  state_hash: 'hash1',
  settings: {
    auto_roll_npc_initiative: true, auto_sort_initiative: true, skip_defeated: true,
    allow_player_end_turn: true, show_npc_hp_to_players: 'descriptor', group_initiative: false,
    ai_auto_act: false, death_saves_enabled: true, critical_hit_rule: 'double_dice',
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  mockOptionalProtocol.sendMessage.mockClear();
  useGameStore.setState({ userId: 42, sessionRole: 'player' });
  useCombatStore.setState({ combat: null, getCurrentCombatant: () => null });
  useGameModeStore.setState({ mode: 'free_roam', roundNumber: 0 });
  useSessionRulesStore.setState({ rules: null });
  usePlanningStore.setState({
    queue: [],
    isPlanningMode: false,
    selectedSpriteId: null,
    sequenceId: 0,
  });
});

it.each(['session', 'encounter'])('removes player End Turn when the %s setting disables it', scope => {
  useCombatStore.setState({ combat: { ...baseCombat,
    settings: { ...baseCombat.settings, allow_player_end_turn: scope !== 'encounter' },
  } });
  if (scope === 'session') {
    useSessionRulesStore.setState({ rules: { ...DEFAULT_RULES, session_id: 'session1', allow_player_end_turn: false } });
  }

  render(<ActionPanel />);

  expect(screen.queryByRole('button', { name: 'End Turn' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Dodge' })).toBeEnabled();
});

it('keeps End Turn available to the DM when player ending is disabled', () => {
  useGameStore.setState({ sessionRole: 'owner' });
  useCombatStore.setState({ combat: { ...baseCombat,
    settings: { ...baseCombat.settings, allow_player_end_turn: false },
  } });
  useSessionRulesStore.setState({ rules: { ...DEFAULT_RULES, session_id: 'session1', allow_player_end_turn: false } });

  render(<ActionPanel />);

  expect(screen.getByRole('button', { name: 'End Turn' })).toBeEnabled();
});

it('offers only implemented utility actions', () => {
  useCombatStore.setState({ combat: baseCombat });

  render(<ActionPanel />);

  expect(screen.queryByRole('button', { name: 'Help' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Hide' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Disengage' })).toBeEnabled();
});

it.each([['stunned', false], ['incapacitated', false], ['grappled', true]])(
  'keeps turn control and respects action eligibility while %s', (condition, canDodge) => {
    const actor = makeCombatant({ conditions: [{
      condition_id: 'condition', condition_type: condition, source: 'test',
      duration_type: 'permanent', duration_remaining: null,
    }] });
    useCombatStore.setState({ combat: { ...baseCombat, combatants: [actor] } });

    render(<ActionPanel />);

    expect(screen.getByRole('button', { name: 'Dash' })).toBeDisabled();
    const dodge = screen.getByRole('button', { name: 'Dodge' });
    if (canDodge) expect(dodge).toBeEnabled();
    else expect(dodge).toBeDisabled();
    expect(screen.getByRole('button', { name: 'End Turn' })).toBeEnabled();
  },
);

describe('encounters that keep defeated actors in initiative', () => {
  const makeEncounter = (index: number) => ({ ...baseCombat,
    settings: { ...baseCombat.settings, skip_defeated: false }, current_turn_index: index,
    combatants: [
      makeCombatant({ combatant_id: 'fallen', name: 'Fallen', is_defeated: true, is_npc: false }),
      makeCombatant({ combatant_id: 'ada', name: 'Ada', is_npc: false }),
      makeCombatant({ combatant_id: 'borin', name: 'Borin', controlled_by: ['7'], is_npc: false }),
    ],
  });

  it('does not show action resources or commands for a defeated current actor', () => {
    useCombatStore.setState({ combat: makeEncounter(0) });
    const { container } = render(<><ActionPanel /><ActionEconomyBar /></>);
    expect(container).toBeEmptyDOMElement();
    expect(mockOptionalProtocol.sendMessage).not.toHaveBeenCalled();
  });

  it('shows commands for the correct live actor and excludes defeated targets', () => {
    useCombatStore.setState({ combat: makeEncounter(1) });
    render(<><ActionPanel /><ActionEconomyBar /></>);
    expect(screen.getByRole('button', { name: 'End Turn' })).toBeInTheDocument();
    expect(screen.getByText('30ft')).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Fallen/ })).toBeNull();
  });

  it.each([0, 1, 2])('marks the authoritative current initiative row at index %i', index => {
    useCombatStore.setState({ combat: makeEncounter(index) });
    render(<InitiativePanel />);
    const names = ['Fallen', 'Ada', 'Borin'];
    names.forEach((name, actorIndex) => {
      const row = screen.getByText(name).closest('li');
      if (actorIndex === index) expect(row).toHaveAttribute('aria-current', 'step');
      else expect(row).not.toHaveAttribute('aria-current');
    });
  });
});

// ── TurnBanner ────────────────────────────────────────────────────────────────

describe('TurnBanner', () => {
  it('renders nothing when no active combatant', () => {
    const { container } = render(<TurnBanner />);
    expect(container.firstChild).toBeNull();
  });

  it('shows other turn when not my combatant', () => {
    const c = makeCombatant({ controlled_by: ['99'] });
    useCombatStore.setState({
      combat: { ...baseCombat, combatants: [c] },
      getCurrentCombatant: () => c,
    });
    render(<TurnBanner />);
    expect(screen.getByText(/Goblin.*Turn/)).toBeTruthy();
  });

  it("shows 'Your Turn!' when it is my combatant", () => {
    const c = makeCombatant({ controlled_by: ['42'] });
    useCombatStore.setState({
      combat: { ...baseCombat, combatants: [c] },
      getCurrentCombatant: () => c,
    });
    render(<TurnBanner />);
    expect(screen.getByText('Your Turn!')).toBeTruthy();
    expect(screen.getByRole('button', { name: /end turn/i })).toBeTruthy();
  });

  it('calls endTurn on button click', () => {
    const c = makeCombatant({ controlled_by: ['42'] });
    useCombatStore.setState({
      combat: { ...baseCombat, combatants: [c] },
      getCurrentCombatant: () => c,
    });
    render(<TurnBanner />);
    fireEvent.click(screen.getByRole('button', { name: /end turn/i }));
    expect(mockOptionalProtocol.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'combat_command',
      data: expect.objectContaining({
        commands: [expect.objectContaining({
          type: 'end_turn',
          actor_id: c.combatant_id,
        })],
      }),
    }));
  });
});

// ── ActionEconomyBar ──────────────────────────────────────────────────────────

describe('ActionEconomyBar', () => {
  it('renders nothing when no combat', () => {
    const { container } = render(<ActionEconomyBar />);
    expect(container.firstChild).toBeNull();
  });

  it('renders nothing when phase is not active', () => {
    useCombatStore.setState({ combat: { ...baseCombat, phase: 'setup' as never } });
    const { container } = render(<ActionEconomyBar />);
    expect(container.firstChild).toBeNull();
  });

  it('renders nothing when userId not in controlled_by', () => {
    useCombatStore.setState({ combat: { ...baseCombat, combatants: [makeCombatant({ controlled_by: ['99'] })] } });
    const { container } = render(<ActionEconomyBar />);
    expect(container.firstChild).toBeNull();
  });

  it('renders action pips for my combatant', () => {
    useCombatStore.setState({ combat: { ...baseCombat, combatants: [makeCombatant({ controlled_by: ['42'] })] } });
    render(<ActionEconomyBar />);
    expect(screen.getByText('Action')).toBeTruthy();
    expect(screen.getByText('Bonus')).toBeTruthy();
    expect(screen.getByText('Reaction')).toBeTruthy();
  });

  it('shows counts for each resource and strikes left in a paid action', () => {
    useCombatStore.setState({ combat: { ...baseCombat, combatants: [makeCombatant({
      actions_remaining: 0, bonus_actions_remaining: 2, reactions_remaining: 3,
      attacks_per_action: 3, attacks_used_this_action: 2,
    })] } });
    render(<ActionEconomyBar />);

    expect(screen.getByText('Action')).toHaveTextContent('Action 0');
    expect(screen.getByText('Bonus')).toHaveTextContent('Bonus 2');
    expect(screen.getByText('Reaction')).toHaveTextContent('Reaction 3');
    expect(screen.getByText('Attacks left')).toHaveTextContent('Attacks left 1');
  });

  it('shows the active actor economy to a DM without token ownership', () => {
    useGameStore.setState({ sessionRole: 'owner', userId: 42 });
    useCombatStore.setState({
      combat: {
        ...baseCombat,
        combatants: [makeCombatant({ controlled_by: [] })],
      },
    });

    render(<ActionEconomyBar />);

    expect(screen.getByText('Action')).toBeTruthy();
    expect(screen.getByText('30ft')).toBeTruthy();
  });

  it('shows movement remaining', () => {
    useCombatStore.setState({ combat: { ...baseCombat, combatants: [makeCombatant({ controlled_by: ['42'], movement_remaining: 25 })] } });
    render(<ActionEconomyBar />);
    expect(screen.getByText('25ft')).toBeTruthy();
  });
});

// ── GameModeSwitch ────────────────────────────────────────────────────────────

describe('ActionPanel', () => {
  it('lets a DM resolve the active uncontrolled actor', () => {
    useGameStore.setState({ sessionRole: 'owner', userId: 42 });
    const actor = makeCombatant({
      combatant_id: 'npc-actor',
      name: 'Goblin',
      controlled_by: [],
    });
    const target = makeCombatant({
      combatant_id: 'target',
      name: 'Borin',
      controlled_by: ['99'],
    });
    useCombatStore.setState({ combat: { ...baseCombat, combatants: [actor, target] } });

    render(<ActionPanel />);
    fireEvent.click(screen.getByRole('button', { name: /attack/i }));

    expect(screen.getByText('Active Actor - Goblin')).toBeTruthy();
    expect(mockOptionalProtocol.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'combat_command',
        data: expect.objectContaining({
          commands: [expect.objectContaining({
            type: 'attack',
            actor_id: 'npc-actor',
            target_id: 'target',
          })],
        }),
      }),
    );
  });

  it('sends attack commands with the selected target', () => {
    const actor = makeCombatant({ combatant_id: 'attacker', name: 'Ada' });
    const target = makeCombatant({ combatant_id: 'target', name: 'Borin', controlled_by: ['99'] });
    useCombatStore.setState({ combat: { ...baseCombat, combatants: [actor, target] } });

    render(<ActionPanel />);
    fireEvent.click(screen.getByRole('button', { name: /attack/i }));

    expect(mockOptionalProtocol.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'combat_command',
        data: expect.objectContaining({
          commands: [expect.objectContaining({
            type: 'attack',
            actor_id: 'attacker',
            target_id: 'target',
            action_id: 'sword',
          })],
        }),
      }),
    );
  });

  it('sends spell commands from caster controls', () => {
    const actor = makeCombatant({
      combatant_id: 'caster',
      name: 'Ada',
      spell_slots: { 1: 1 },
      spell_slots_max: { 1: 1 },
    });
    const target = makeCombatant({ combatant_id: 'target', name: 'Borin', controlled_by: ['99'] });
    useCombatStore.setState({ combat: { ...baseCombat, combatants: [actor, target] } });

    render(<ActionPanel />);
    fireEvent.click(screen.getByRole('button', { name: /cast spell/i }));

    expect(mockOptionalProtocol.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'combat_command',
        data: expect.objectContaining({
          commands: [expect.objectContaining({
            type: 'cast_spell',
            actor_id: 'caster',
            action_id: 'bolt',
            target_ids: ['target'],
          })],
        }),
      }),
    );
  });

  it('casts a saved heal on the caster by reference after explicit selection', () => {
    const caster = makeCombatant({ combatant_id: 'caster', name: 'Ada', hp: 9, spell_slots: { 1: 1 },
      available_actions: [{ ...bolt, name: 'Mend', action_id: 'mend', effect: 'healing',
        healing_formula: '1d8+2', damage_formula: null, damage_type: null }] });
    const dying = makeCombatant({ combatant_id: 'dying', name: 'Borin', hp: 0 });
    const defeated = makeCombatant({ combatant_id: 'dead', name: 'Cora', hp: 0, is_defeated: true });
    useCombatStore.setState({ combat: { ...baseCombat, combatants: [caster, dying, defeated] } });
    render(<ActionPanel />);

    const cast = screen.getByRole('button', { name: 'Cast Spell' });
    const picker = within(screen.getByRole('combobox', { name: 'Healing target' }));
    expect(cast).toBeDisabled();
    expect(picker.getByRole('option', { name: 'Borin' })).toBeVisible();
    expect(picker.queryByRole('option', { name: 'Cora' })).toBeNull();
    fireEvent.change(screen.getByLabelText('Healing target'), { target: { value: 'caster' } });
    fireEvent.click(cast);

    expect(mockOptionalProtocol.sendMessage.mock.calls[0]?.[0]?.data.commands).toEqual([{
      type: 'cast_spell', actor_id: 'caster', table_id: 'table1', action_id: 'mend', target_ids: ['caster'],
    }]);
  });

  it('sends only the healing mechanics when a DM selects manual healing', () => {
    useGameStore.setState({ sessionRole: 'owner' });
    const caster = makeCombatant({ combatant_id: 'caster', available_actions: [], spell_slots: { 1: 1 } });
    useCombatStore.setState({ combat: { ...baseCombat, combatants: [caster] } });
    render(<ActionPanel />);
    fireEvent.click(screen.getByLabelText('Manual resolution (DM)'));
    fireEvent.change(screen.getByLabelText('Manual effect'), { target: { value: 'healing' } });
    fireEvent.change(screen.getByLabelText('Healing formula'), { target: { value: '2d4+3' } });
    fireEvent.change(screen.getByLabelText('Healing target'), { target: { value: 'caster' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cast Spell' }));

    expect(mockOptionalProtocol.sendMessage.mock.calls[0]?.[0]?.data.commands).toEqual([{
      type: 'cast_spell', actor_id: 'caster', table_id: 'table1', manual: true, effect: 'healing',
      spell_name: 'Manual healing', spell_level: 1, healing_formula: '2d4+3', range_ft: 5, target_ids: ['caster'],
    }]);
  });

  it.each([false, true])('respects the spell target limit and submits the chosen IDs with planning=%s', planning => {
    const caster = makeCombatant({ combatant_id: 'caster', spell_slots: { 1: 1 },
      available_actions: [{ ...bolt, action_id: 'multi', max_targets: 2 }] });
    const enemies = ['Borin', 'Cora', 'Dara'].map(name => makeCombatant({ combatant_id: name.toLowerCase(), name }));
    useCombatStore.setState({ combat: { ...baseCombat, combatants: [caster, ...enemies] } });
    usePlanningStore.setState({ isPlanningMode: planning, selectedSpriteId: caster.entity_id });
    render(<ActionPanel />);

    const picker = within(screen.getByRole('group', { name: 'Spell targets (up to 2)' }));
    const cast = screen.getByRole('button', { name: 'Cast Spell' });
    expect(cast).toBeDisabled();
    fireEvent.click(picker.getByRole('checkbox', { name: 'Borin' }));
    fireEvent.click(picker.getByRole('checkbox', { name: 'Cora' }));
    const dara = picker.getByRole('checkbox', { name: 'Dara' });
    expect(dara).toBeDisabled();
    fireEvent.click(picker.getByRole('checkbox', { name: 'Borin' }));
    expect(dara).toBeEnabled();
    fireEvent.click(dara);
    fireEvent.click(cast);

    if (planning) {
      expect(usePlanningStore.getState().queue).toEqual([expect.objectContaining({
        action_type: 'cast_spell', action_id: 'multi', target_ids: ['cora', 'dara'],
      })]);
      expect(mockOptionalProtocol.sendMessage).not.toHaveBeenCalled();
    } else {
      expect(mockOptionalProtocol.sendMessage.mock.calls[0]?.[0]?.data.commands).toEqual([{
        type: 'cast_spell', actor_id: 'caster', table_id: 'table1', action_id: 'multi', target_ids: ['cora', 'dara'],
      }]);
    }
  });

  it('clears spell selections across rounds and excludes defeated targets', () => {
    const caster = makeCombatant({ spell_slots: { 1: 1 }, available_actions: [{ ...bolt, max_targets: 2 }] });
    const target = makeCombatant({ combatant_id: 'target', name: 'Borin' });
    const combat = { ...baseCombat, combatants: [caster, target] };
    useCombatStore.setState({ combat });
    render(<ActionPanel />);

    const cast = screen.getByRole('button', { name: 'Cast Spell' });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Borin' }));
    expect(cast).toBeEnabled();
    act(() => useCombatStore.setState({ combat: { ...combat, round_number: 2 } }));
    expect(cast).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Borin' }));
    expect(cast).toBeEnabled();

    act(() => useCombatStore.setState({ combat: { ...combat, round_number: 2,
      combatants: [caster, { ...target, is_defeated: true }] } }));
    expect(cast).toBeDisabled();
    fireEvent.click(cast);
    expect(mockOptionalProtocol.sendMessage).not.toHaveBeenCalled();
  });

  it('queues an attack instead of sending while planning', () => {
    const actor = makeCombatant({ combatant_id: 'attacker', name: 'Ada' });
    const target = makeCombatant({ combatant_id: 'target', name: 'Borin', controlled_by: ['99'] });
    useCombatStore.setState({ combat: { ...baseCombat, combatants: [actor, target] } });
    usePlanningStore.setState({ isPlanningMode: true, selectedSpriteId: actor.entity_id });

    render(<ActionPanel />);
    fireEvent.click(screen.getByRole('button', { name: /attack/i }));

    expect(usePlanningStore.getState().queue).toEqual([
      expect.objectContaining({
        action_type: 'attack',
        label: 'Attack Borin',
        actor_id: 'attacker',
        table_id: 'table1',
        target_id: 'target',
        cost_type: 'action',
        sequence_index: 0,
      }),
    ]);
    expect(mockOptionalProtocol.sendMessage).not.toHaveBeenCalled();
  });

  it('queues schema-complete spell intent while planning', () => {
    const actor = makeCombatant({
      combatant_id: 'caster',
      name: 'Ada',
      spell_slots: { 1: 1 },
      spell_slots_max: { 1: 1 },
      spell_save_dc: 14,
      spell_attack_bonus: 6,
    });
    const target = makeCombatant({ combatant_id: 'target', name: 'Borin', controlled_by: ['99'] });
    useCombatStore.setState({ combat: { ...baseCombat, combatants: [actor, target] } });
    usePlanningStore.setState({ isPlanningMode: true, selectedSpriteId: actor.entity_id });

    render(<ActionPanel />);
    fireEvent.click(screen.getByRole('button', { name: /cast spell/i }));

    expect(usePlanningStore.getState().queue).toEqual([
      expect.objectContaining({
        action_type: 'cast_spell',
        label: 'Cast Arcane bolt',
        action_id: 'bolt',
        actor_id: 'caster',
        target_ids: ['target'],
        spell_name: 'Arcane bolt',
        spell_level: 1,
        cost_type: 'action',
        sequence_index: 0,
      }),
    ]);
    expect(mockOptionalProtocol.sendMessage).not.toHaveBeenCalled();
  });

  it('disables unsupported automation without sending or spending resources', () => {
    const actor = makeCombatant({ available_actions: [], spell_slots: { 1: 1 } });
    const target = makeCombatant({ combatant_id: 'target' });
    useCombatStore.setState({ combat: { ...baseCombat, combatants: [actor, target] } });
    render(<ActionPanel />);
    const button = screen.getByRole('button', { name: /^attack$/i });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(screen.queryByRole('button', { name: /cast spell/i })).toBeNull();
    expect(mockOptionalProtocol.sendMessage).not.toHaveBeenCalled();
    expect(useCombatStore.getState().combat?.combatants[0]?.spell_slots?.[1]).toBe(1);
  });

  it('lets a DM explicitly select manual automatic damage', () => {
    useGameStore.setState({ sessionRole: 'owner' });
    const actor = makeCombatant({ available_actions: [], spell_slots: { 1: 1 } });
    const target = makeCombatant({ combatant_id: 'target' });
    useCombatStore.setState({ combat: { ...baseCombat, combatants: [actor, target] } });
    render(<ActionPanel />);
    fireEvent.click(screen.getByLabelText('Manual resolution (DM)'));
    fireEvent.click(screen.getByRole('button', { name: /cast spell/i }));
    const command = mockOptionalProtocol.sendMessage.mock.calls[0]?.[0]?.data.commands[0];
    expect(command).toMatchObject({ type: 'cast_spell', manual: true, effect: 'automatic' });
    expect(command).not.toHaveProperty('action_id');
  });

  it('allows remaining strikes and bonus spells without enabling regular utilities', () => {
    const actor = makeCombatant({
      available_actions: [sword, { ...bolt, action_cost: 'bonus_action' }], spell_slots: { 1: 1 },
      actions_remaining: 0, bonus_actions_remaining: 2, attacks_per_action: 2, attacks_used_this_action: 1,
    });
    const target = makeCombatant({ combatant_id: 'target' });
    useCombatStore.setState({ combat: { ...baseCombat, combatants: [actor, target] } });
    usePlanningStore.setState({ isPlanningMode: true, selectedSpriteId: actor.entity_id });
    render(<ActionPanel />);

    const attack = screen.getByRole('button', { name: 'Attack' });
    const spell = screen.getByRole('button', { name: 'Cast Spell' });
    expect(attack).toBeEnabled();
    expect(spell).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Dodge' })).toBeDisabled();
    fireEvent.click(spell);
    expect(usePlanningStore.getState().queue[0]).toMatchObject({ action_id: 'bolt', cost_type: 'bonus_action' });

    act(() => useCombatStore.setState({ combat: { ...baseCombat, combatants: [{
      ...actor, bonus_actions_remaining: 0, attacks_used_this_action: 2,
    }, target] } }));
    expect(attack).toBeDisabled();
    expect(spell).toBeDisabled();
  });

  it('shows supported cantrips even when every spell slot is exhausted', () => {
    const actor = makeCombatant({ available_actions: [{ ...bolt, spell_level: 0 }], spell_slots: {} });
    const target = makeCombatant({ combatant_id: 'target' });
    useCombatStore.setState({ combat: { ...baseCombat, combatants: [actor, target] } });
    render(<ActionPanel />);
    fireEvent.click(screen.getByRole('button', { name: /cast spell/i }));
    expect(mockOptionalProtocol.sendMessage.mock.calls[0]?.[0]?.data.commands).toEqual([
      { type: 'cast_spell', actor_id: 'c1', target_ids: ['target'], table_id: 'table1', action_id: 'bolt' },
    ]);
  });

  it.each([false, true])('enables leveled spells when slot enforcement is turned off (planning=%s)', planning => {
    const actor = makeCombatant({ available_actions: [bolt], spell_slots: { 1: 0 } });
    const target = makeCombatant({ combatant_id: 'target' });
    useCombatStore.setState({ combat: { ...baseCombat, combatants: [actor, target] } });
    usePlanningStore.setState({ isPlanningMode: planning, selectedSpriteId: actor.entity_id });
    render(<ActionPanel />);

    const cast = screen.getByRole('button', { name: /cast spell/i });
    expect(cast).toBeDisabled();
    act(() => useSessionRulesStore.getState().setRules({
      session_id: 'session1', ...DEFAULT_RULES, enforce_spell_slots: false,
    }));
    expect(cast).toBeEnabled();
    fireEvent.click(cast);

    if (planning) {
      expect(usePlanningStore.getState().queue[0]).toMatchObject({ action_id: 'bolt', action_type: 'cast_spell' });
    } else {
      expect(mockOptionalProtocol.sendMessage.mock.calls[0]?.[0]?.data.commands[0]).toMatchObject({
        type: 'cast_spell', action_id: 'bolt', target_ids: ['target'],
      });
    }
  });

  it('offers spell levels for DM manual damage without any slots when enforcement is off', () => {
    useGameStore.setState({ sessionRole: 'owner' });
    useSessionRulesStore.getState().setRules({ session_id: 'session1', ...DEFAULT_RULES, enforce_spell_slots: false });
    const actor = makeCombatant({ available_actions: [], spell_slots: {} });
    const target = makeCombatant({ combatant_id: 'target' });
    useCombatStore.setState({ combat: { ...baseCombat, combatants: [actor, target] } });
    render(<ActionPanel />);

    fireEvent.click(screen.getByLabelText('Manual resolution (DM)'));
    fireEvent.change(screen.getByLabelText('Spell level'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: /cast spell/i }));

    expect(mockOptionalProtocol.sendMessage.mock.calls[0]?.[0]?.data.commands[0]).toMatchObject({
      type: 'cast_spell', manual: true, effect: 'automatic', spell_level: 2,
    });
  });

  it('allows DM manual cantrip damage with slot enforcement on and no slots left', () => {
    useGameStore.setState({ sessionRole: 'owner' });
    const actor = makeCombatant({ available_actions: [], spell_slots: { 1: 0 } });
    const target = makeCombatant({ combatant_id: 'target' });
    useCombatStore.setState({ combat: { ...baseCombat, combatants: [actor, target] } });
    render(<ActionPanel />);

    fireEvent.click(screen.getByLabelText('Manual resolution (DM)'));
    const slot = screen.getByRole('combobox', { name: 'Slot' });
    expect(slot).toHaveValue('0');
    expect(within(slot).getAllByRole('option')).toHaveLength(1);
    expect(within(slot).getByRole('option', { name: 'Cantrip' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /cast spell/i }));

    expect(mockOptionalProtocol.sendMessage.mock.calls[0]?.[0]?.data.commands[0]).toMatchObject({
      type: 'cast_spell', manual: true, effect: 'automatic', spell_level: 0, target_ids: ['target'],
    });
  });

  it('sends utility actions through combat_command', () => {
    useCombatStore.setState({ combat: { ...baseCombat, combatants: [makeCombatant({ combatant_id: 'cmb-1' })] } });

    render(<ActionPanel />);
    fireEvent.click(screen.getByRole('button', { name: /dash/i }));

    expect(mockOptionalProtocol.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'combat_command',
        data: expect.objectContaining({
          commands: [expect.objectContaining({ type: 'dash', actor_id: 'cmb-1' })],
        }),
      }),
    );
  });

  it('sends end turn through combat_command', () => {
    useCombatStore.setState({ combat: { ...baseCombat, combatants: [makeCombatant({ combatant_id: 'cmb-2' })] } });

    render(<ActionPanel />);
    fireEvent.click(screen.getByRole('button', { name: /end turn/i }));

    expect(mockOptionalProtocol.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'combat_command',
        data: expect.objectContaining({
          commands: [expect.objectContaining({ type: 'end_turn', actor_id: 'cmb-2' })],
        }),
      }),
    );
  });
});

describe('GameModeSwitch', () => {
  it('renders nothing for non-DM', () => {
    useGameStore.setState({ sessionRole: 'player' });
    const { container } = render(<GameModeSwitch />);
    expect(container.firstChild).toBeNull();
  });

  it('renders mode select for DM', () => {
    useGameStore.setState({ sessionRole: 'owner' });
    render(<GameModeSwitch />);
    expect(screen.getByRole('combobox')).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Free Roam' })).toBeTruthy();
  });

  it('shows round badge in fight mode', () => {
    useGameStore.setState({ sessionRole: 'owner' });
    useGameModeStore.setState({ mode: 'fight', roundNumber: 3 });
    render(<GameModeSwitch />);
    expect(screen.getByText('Round 3')).toBeTruthy();
  });

  it('does not show round badge in free_roam', () => {
    useGameStore.setState({ sessionRole: 'owner' });
    useGameModeStore.setState({ mode: 'free_roam', roundNumber: 0 });
    render(<GameModeSwitch />);
    expect(screen.queryByText(/Round/)).toBeNull();
  });

  it('sends mode changes through the combat command hook', () => {
    useGameStore.setState({ sessionRole: 'owner' });
    render(<GameModeSwitch />);

    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'fight' } });

    expect(mockOptionalProtocol.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'GAME_MODE_CHANGE',
        data: { game_mode: 'fight' },
      })
    );
  });
});
