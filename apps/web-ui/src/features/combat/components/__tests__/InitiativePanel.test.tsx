import { useGameStore } from '@/store';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useCombatStore, type CombatSettings } from '../../stores/combatStore';
import { decodeCombatState } from '../../services/combatStateAdapter';
import { InitiativePanel } from '../InitiativePanel';

const mockSend = vi.fn();

vi.mock('@/store', () => ({
  useGameStore: vi.fn(),
}));

vi.mock('@lib/api', () => ({
  useOptionalProtocol: vi.fn(() => ({ protocol: { sendMessage: mockSend } })),
}));

vi.mock('@lib/websocket', () => ({
  createMessage: vi.fn((type, payload) => ({ type, data: payload })),
  MessageType: {
    COMBAT_COMMAND: 'combat_command',
  },
}));

vi.mock('../ConditionBadges', () => ({
  ConditionBadges: () => null,
}));

const baseCombatant = {
  combatant_id: 'c1',
  entity_id: 'e1',
  character_id: null,
  name: 'Goblin',
  initiative: 10,
  has_action: true,
  has_bonus_action: true,
  has_reaction: true,
  movement_remaining: 30,
  movement_speed: 30,
  hp: 20,
  max_hp: 20,
  temp_hp: 0,
  armor_class: 13,
  conditions: [],
  is_npc: true,
  is_hidden: false,
  is_defeated: false,
  controlled_by: [],
  ai_enabled: false,
  ai_behavior: 'none',
};

const baseCombat = {
  combat_id: 'cbt1',
  session_id: 's1',
  table_id: 't1',
  phase: 'active',
  round_number: 1,
  current_turn_index: 0,
  combatants: [baseCombatant],
  action_log: [],
  started_at: null,
  settings: {} as unknown as CombatSettings,
  state_hash: 'x',
};

function setupStore({ role = 'owner', userId = 1 } = {}) {
  vi.mocked(useGameStore).mockImplementation((sel: (s: ReturnType<typeof useGameStore.getState>) => unknown) =>
    sel({ sessionRole: role, userId, characters: [] } as unknown as ReturnType<typeof useGameStore.getState>)
  );
}

beforeEach(() => {
  useCombatStore.setState({ combat: null, isMyTurn: false });
  mockSend.mockReset();
  setupStore();
});

describe('InitiativePanel', () => {
  it('renders nothing when no combat', () => {
    const { container } = render(<InitiativePanel />);
    expect(container.firstChild).toBeNull();
  });

  it('renders nothing when combat phase is inactive', () => {
    useCombatStore.setState({ combat: { ...baseCombat, phase: 'inactive' } });
    const { container } = render(<InitiativePanel />);
    expect(container.firstChild).toBeNull();
  });

  it('renders round number and phase', () => {
    useCombatStore.setState({ combat: { ...baseCombat, round_number: 3, phase: 'active' } });
    render(<InitiativePanel />);
    expect(screen.getByText('Round 3')).toBeInTheDocument();
    expect(screen.getByText('active')).toBeInTheDocument();
  });

  it('renders combatant name', () => {
    useCombatStore.setState({ combat: baseCombat });
    render(<InitiativePanel />);
    expect(screen.getByText('Goblin')).toBeInTheDocument();
  });

  it('renders initiative value', () => {
    useCombatStore.setState({ combat: baseCombat });
    render(<InitiativePanel />);
    expect(screen.getByText('10')).toBeInTheDocument();
  });

  it('shows dash when initiative is null', () => {
    useCombatStore.setState({
      combat: {
        ...baseCombat,
        combatants: [{ ...baseCombatant, initiative: null, controlled_by: ['1'] }],
      },
    });
    render(<InitiativePanel />);
    expect(screen.getByText('-')).toBeInTheDocument();
  });

  it('DM sees skip and remove buttons', () => {
    useCombatStore.setState({ combat: baseCombat });
    render(<InitiativePanel />);
    expect(screen.getByTitle('Skip turn')).toBeInTheDocument();
    expect(screen.getByTitle('Remove')).toBeInTheDocument();
  });

  it('player does not see DM action buttons', () => {
    setupStore({ role: 'player' });
    useCombatStore.setState({ combat: baseCombat });
    render(<InitiativePanel />);
    expect(screen.queryByTitle('Skip turn')).toBeNull();
  });

  it('DM remove sends a canonical remove-combatant command', () => {
    useCombatStore.setState({ combat: baseCombat });
    render(<InitiativePanel />);
    fireEvent.click(screen.getByTitle('Remove'));
    expect(mockSend).toHaveBeenCalledWith(expect.objectContaining({
      type: 'combat_command',
      data: expect.objectContaining({
        commands: [expect.objectContaining({
          type: 'remove_combatant',
          actor_id: 'c1',
        })],
      }),
    }));
  });

  it('DM skip sends a canonical command for the current actor', () => {
    useCombatStore.setState({ combat: baseCombat });
    render(<InitiativePanel />);
    fireEvent.click(screen.getByTitle('Skip turn'));
    expect(mockSend).toHaveBeenCalledWith(expect.objectContaining({
      type: 'combat_command',
      data: expect.objectContaining({
        commands: [expect.objectContaining({
          type: 'skip_turn',
          actor_id: 'c1',
        })],
      }),
    }));
  });

  it('only shows skip on the current actor', () => {
    useCombatStore.setState({
      combat: {
        ...baseCombat,
        combatants: [
          baseCombatant,
          { ...baseCombatant, combatant_id: 'c2', entity_id: 'e2', name: 'Orc' },
        ],
      },
    });
    render(<InitiativePanel />);
    expect(screen.getAllByTitle('Skip turn')).toHaveLength(1);
  });

  it('DM manually sets initiative through a canonical command', () => {
    useCombatStore.setState({ combat: baseCombat });
    render(<InitiativePanel />);
    fireEvent.change(screen.getByLabelText('Initiative for Goblin'), {
      target: { value: '17' },
    });
    fireEvent.click(screen.getByTitle('Set initiative for Goblin'));
    expect(mockSend).toHaveBeenCalledWith(expect.objectContaining({
      type: 'combat_command',
      data: expect.objectContaining({
        commands: [expect.objectContaining({
          type: 'set_initiative',
          actor_id: 'c1',
          initiative: 17,
        })],
      }),
    }));
  });

  it('player sees roll initiative button for own combatant', () => {
    setupStore({ role: 'player', userId: 99 });
    useCombatStore.setState({
      combat: {
        ...baseCombat,
        combatants: [{ ...baseCombatant, initiative: null, controlled_by: ['99'] }],
      },
    });
    render(<InitiativePanel />);
    expect(screen.getByTitle('Roll initiative')).toBeInTheDocument();
  });

  it('roll initiative sends a canonical command', () => {
    setupStore({ role: 'player', userId: 99 });
    useCombatStore.setState({
      combat: {
        ...baseCombat,
        combatants: [{ ...baseCombatant, initiative: null, controlled_by: ['99'] }],
      },
    });
    render(<InitiativePanel />);
    fireEvent.click(screen.getByTitle('Roll initiative'));
    expect(mockSend).toHaveBeenCalledWith(expect.objectContaining({
      type: 'combat_command',
      data: expect.objectContaining({
        commands: [expect.objectContaining({
          type: 'roll_initiative',
          actor_id: 'c1',
        })],
      }),
    }));
  });

  it('DM can roll initiative for an NPC', () => {
    useCombatStore.setState({
      combat: {
        ...baseCombat,
        combatants: [{ ...baseCombatant, initiative: null }],
      },
    });
    render(<InitiativePanel />);
    fireEvent.click(screen.getByTitle('Roll initiative'));
    expect(mockSend).toHaveBeenCalledWith(expect.objectContaining({
      type: 'combat_command',
    }));
  });

  it('shows death save button for DM when hp is 0', () => {
    useCombatStore.setState({
      combat: {
        ...baseCombat,
        combatants: [{ ...baseCombatant, hp: 0 }],
      },
    });
    render(<InitiativePanel />);
    expect(screen.getByTitle('Roll death save')).toBeInTheDocument();
  });

  it.each(['owner', 'player'])('shows restored stability to the %s and allows rolling after it clears', role => {
    setupStore({ role });
    const view = (successes: number) => decodeCombatState({
      ...baseCombat,
      combatants: [{
        ...baseCombatant, hp: 0, is_npc: false, controlled_by: ['1'],
        death_save_successes: successes, death_save_failures: 0,
      }],
    });
    useCombatStore.getState().setCombat(view(3));

    render(<InitiativePanel />);

    expect(screen.getByText('Stable')).toBeInTheDocument();
    expect(screen.queryByTitle('Roll death save')).not.toBeInTheDocument();
    act(() => useCombatStore.getState().setCombat(view(0)));
    expect(screen.queryByText('Stable')).not.toBeInTheDocument();
    expect(screen.getByTitle('Roll death save')).toBeEnabled();
  });

  it.each(['defeated', 'disabled'])('hides death saves when the active combatant is %s', reason => {
    useCombatStore.setState({ combat: { ...baseCombat,
      combatants: [{ ...baseCombatant, hp: 0, is_defeated: reason === 'defeated' }],
      settings: { ...baseCombat.settings, skip_defeated: false, death_saves_enabled: reason !== 'disabled' },
    } });

    render(<InitiativePanel />);

    expect(screen.queryByTitle('Roll death save')).not.toBeInTheDocument();
  });

  it('lets a DM skip or remove a defeated actor retained in initiative', () => {
    useCombatStore.setState({ combat: { ...baseCombat,
      combatants: [{ ...baseCombatant, hp: 0, is_defeated: true }],
      settings: { ...baseCombat.settings, skip_defeated: false },
    } });

    render(<InitiativePanel />);

    expect(screen.getByTitle('Remove')).toBeEnabled();
    fireEvent.click(screen.getByTitle('Skip turn'));
    expect(mockSend).toHaveBeenCalledWith(expect.objectContaining({
      type: 'combat_command',
      data: expect.objectContaining({ commands: [{ type: 'skip_turn', actor_id: 'c1' }] }),
    }));
  });

  it('click death save sends a canonical command', () => {
    useCombatStore.setState({
      combat: {
        ...baseCombat,
        combatants: [{ ...baseCombatant, hp: 0 }],
      },
    });
    render(<InitiativePanel />);
    fireEvent.click(screen.getByTitle('Roll death save'));
    expect(mockSend).toHaveBeenCalledWith(expect.objectContaining({
      type: 'combat_command',
      data: expect.objectContaining({
        commands: [expect.objectContaining({
          type: 'roll_death_save',
          actor_id: 'c1',
        })],
      }),
    }));
  });

  it('shows concentration badge when concentrating', () => {
    useCombatStore.setState({
      combat: {
        ...baseCombat,
        combatants: [{ ...baseCombatant, concentration_spell: 'Bless' }],
      },
    });
    render(<InitiativePanel />);
    expect(screen.getByTitle('Concentrating: Bless')).toBeInTheDocument();
  });

  it('shows surprised badge when surprised', () => {
    useCombatStore.setState({
      combat: {
        ...baseCombat,
        combatants: [{ ...baseCombatant, surprised: true }],
      },
    });
    render(<InitiativePanel />);
    expect(screen.getByTitle(/Surprised/)).toBeInTheDocument();
  });
});
