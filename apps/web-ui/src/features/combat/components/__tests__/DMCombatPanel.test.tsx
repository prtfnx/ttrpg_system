import { useGameStore } from '@/store';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useCombatStore } from '../../stores/combatStore';
import { useCoverStore } from '../../stores/coverStore';
import { DMCombatPanel } from '../DMCombatPanel';

const mockSendMessage = vi.fn();
const mockUseOptionalProtocol = vi.fn();
const TABLE_ID = '550e8400-e29b-41d4-a716-446655440000';
const OTHER_TABLE_ID = '0a577ca2-7f6a-400d-9758-26f232003cc5';

vi.mock('@lib/api', () => ({
  useOptionalProtocol: () => mockUseOptionalProtocol(),
}));

vi.mock('@lib/websocket', () => ({
  createMessage: vi.fn((type: string, data: unknown) => ({ type, data })),
  isValidUUID: vi.fn((value: string) => /^[0-9a-f-]{36}$/i.test(value)),
  MessageType: {
    COMBAT_COMMAND: 'combat_command',
  },
}));

const mockCharacters = [
  {
    id: 'char1',
    sessionId: 'session1',
    name: 'Goblin',
    ownerId: 1,
    controlledBy: [],
    data: { stats: { hp: 7, maxHp: 7, ac: 15, speed: 30 } },
    version: 1,
    createdAt: '',
    updatedAt: '',
  },
  {
    id: 'char2',
    sessionId: 'session1',
    name: 'Hero',
    ownerId: 1,
    controlledBy: [1],
    data: { stats: { hp: 20, maxHp: 20, ac: 17, speed: 30 } },
    version: 1,
    createdAt: '',
    updatedAt: '',
  },
  {
    id: 'char3',
    sessionId: 'session1',
    name: 'Off Table',
    ownerId: 1,
    controlledBy: [],
    data: { stats: { hp: 12, maxHp: 12, ac: 12, speed: 30 } },
    version: 1,
    createdAt: '',
    updatedAt: '',
  },
];

const mockSprites = [
  {
    id: 'e1',
    name: 'Goblin Token',
    tableId: TABLE_ID,
    characterId: 'char1',
    controlledBy: [],
    x: 0,
    y: 0,
    layer: 'tokens',
    texture: '',
    scale: { x: 1, y: 1 },
    rotation: 0,
    hp: 7,
    maxHp: 7,
    ac: 15,
  },
  {
    id: 'e2',
    name: 'Hero Token',
    tableId: TABLE_ID,
    characterId: 'char2',
    controlledBy: ['1'],
    x: 0,
    y: 0,
    layer: 'tokens',
    texture: '',
    scale: { x: 1, y: 1 },
    rotation: 0,
    hp: 20,
    maxHp: 20,
    ac: 17,
  },
  {
    id: 'e3',
    name: 'Off Table Token',
    tableId: OTHER_TABLE_ID,
    characterId: 'char3',
    controlledBy: [],
    x: 0,
    y: 0,
    layer: 'tokens',
    texture: '',
    scale: { x: 1, y: 1 },
    rotation: 0,
  },
];

const mockCombat = {
  combat_id: 'combat1',
  session_id: 'session1',
  table_id: TABLE_ID,
  phase: 'active' as const,
  round_number: 1,
  current_turn_index: 0,
  is_active: true,
  action_log: [],
  started_at: Date.now(),
  state_hash: 'hash1',
  state_version: 7,
  combatants: [
    {
      combatant_id: 'c1', entity_id: 'e1', character_id: null, name: 'Goblin',
      initiative: 12, has_action: true, has_bonus_action: true, has_reaction: true,
      movement_remaining: 30, movement_speed: 30, hp: 7, max_hp: 7, temp_hp: 0,
      armor_class: 15, conditions: [], is_npc: true, is_hidden: false,
      is_defeated: false, controlled_by: [], ai_enabled: false, ai_behavior: 'aggressive',
    },
    {
      combatant_id: 'c2', entity_id: 'e2', character_id: 'char2', name: 'Hero',
      initiative: 18, has_action: true, has_bonus_action: true, has_reaction: true,
      movement_remaining: 30, movement_speed: 30, hp: 20, max_hp: 20, temp_hp: 0,
      armor_class: 17, conditions: [], is_npc: false, is_hidden: false,
      is_defeated: false, controlled_by: ['player1'], ai_enabled: false, ai_behavior: 'none',
      spell_slots: { 1: 0, 2: 0 }, spell_slots_max: { 1: 4, 2: 2 },
    },
  ],
  settings: {
    auto_roll_npc_initiative: true,
    auto_sort_initiative: true,
    skip_defeated: false,
    allow_player_end_turn: false,
    show_npc_hp_to_players: 'none',
    group_initiative: false,
    ai_auto_act: false,
    death_saves_enabled: true,
    critical_hit_rule: 'max_die',
  },
};

beforeEach(() => {
  mockUseOptionalProtocol.mockReturnValue({
    protocol: {
      sendMessage: mockSendMessage,
      registerHandler: vi.fn(),
      unregisterHandler: vi.fn(),
    },
  });
  // Set a default activeTableId
  useGameStore.setState({
    activeTableId: TABLE_ID,
    sessionRole: 'owner',
    tables: [{ table_id: TABLE_ID, table_name: 'Arena', width: 1000, height: 800, syncStatus: 'synced' }],
    characters: mockCharacters,
    sprites: mockSprites,
  } as Parameters<typeof useGameStore.setState>[0]);
});

afterEach(() => {
  useCombatStore.setState({ combat: null });
  useCoverStore.getState().setZones([]);
  vi.clearAllMocks();
});

describe('DMCombatPanel - PreCombatSetup (no active combat)', () => {
  beforeEach(() => {
    useCombatStore.setState({ combat: null });
  });

  it('renders "No active combat" text', () => {
    render(<DMCombatPanel />);
    expect(screen.getByText(/no active combat/i)).toBeTruthy();
  });

  it('renders table-token and empty start buttons', () => {
    render(<DMCombatPanel />);
    expect(screen.getByRole('button', { name: /start with table tokens/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /start empty/i })).toBeTruthy();
  });

  it('clicking Start with Table Tokens sends a canonical start combat command with current table token entities', async () => {
    const user = userEvent.setup();
    render(<DMCombatPanel />);
    await user.click(screen.getByRole('button', { name: /start with table tokens/i }));
    const message = mockSendMessage.mock.calls[0]?.[0] as {
      data: { commands: Array<{ combatants: Record<string, unknown>[] }> };
    };
    expect(mockSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'combat_command',
        data: expect.objectContaining({
          commands: [
            expect.objectContaining({
              type: 'start_combat',
              actor_id: '__dm__',
              table_id: TABLE_ID,
              entity_ids: ['e1', 'e2'],
              names: { e1: 'Goblin', e2: 'Hero' },
              combatants: [
                expect.objectContaining({ entity_id: 'e1', character_id: 'char1', name: 'Goblin' }),
                expect.objectContaining({ entity_id: 'e2', character_id: 'char2', name: 'Hero' }),
              ],
            }),
          ],
        }),
      })
    );
    expect(message.data.commands[0].combatants[0]).not.toHaveProperty('hp');
    expect(message.data.commands[0].combatants[0]).not.toHaveProperty('armor_class');
  });

  it('does not start combat without a loaded authoritative table', async () => {
    const user = userEvent.setup();
    useGameStore.setState({ tables: [], activeTableId: TABLE_ID });

    render(<DMCombatPanel />);

    expect(screen.getByText(/open a fully loaded table/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: /start empty/i })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: /start empty/i }));
    expect(mockSendMessage).not.toHaveBeenCalled();
  });
});

describe('DMCombatPanel - active combat', () => {
  beforeEach(() => {
    useCombatStore.setState({ combat: mockCombat });
  });

  it('does NOT render "No active combat"', () => {
    render(<DMCombatPanel />);
    expect(screen.queryByText(/no active combat/i)).toBeNull();
  });

  it('renders combatant names in the select', () => {
    render(<DMCombatPanel />);
    expect(screen.getAllByText('Goblin').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Hero').length).toBeGreaterThan(0);
  });

  it('renders End Combat and Revert buttons', () => {
    render(<DMCombatPanel />);
    expect(screen.getByRole('button', { name: /end combat/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /revert/i })).toBeTruthy();
  });

  it('offers action suggestions for NPCs in the DM panel', () => {
    render(<DMCombatPanel />);
    expect(screen.getByRole('button', { name: 'Suggest action for Goblin' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Suggest action for Hero' })).toBeNull();
  });

  it('adds linked token characters from the current table as combatants', async () => {
    const user = userEvent.setup();
    useCombatStore.setState({ combat: { ...mockCombat, combatants: [mockCombat.combatants[0]] } });

    render(<DMCombatPanel />);
    await user.click(screen.getByRole('button', { name: /add missing/i }));
    const message = mockSendMessage.mock.calls[0]?.[0] as {
      data: { commands: Array<Record<string, unknown>> };
    };

    expect(mockSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'combat_command',
        data: expect.objectContaining({
          commands: [expect.objectContaining({
            type: 'add_combatant',
            actor_id: '__dm__',
            entity_id: 'e2',
            character_id: 'char2',
            name: 'Hero',
          })],
        }),
      })
    );
    expect(message.data.commands[0]).not.toHaveProperty('hp');
    expect(message.data.commands[0]).not.toHaveProperty('armor_class');
    expect(message.data.commands[0]).not.toEqual(expect.objectContaining({ entity_id: 'e3' }));
  });

  it('sends terrain edits individually with the active encounter and table IDs', async () => {
    const user = userEvent.setup();
    render(<DMCombatPanel />);

    await user.type(screen.getByRole('spinbutton', { name: 'Grid column' }), '3');
    await user.type(screen.getByRole('spinbutton', { name: 'Grid row' }), '2');
    await user.click(screen.getByRole('button', { name: 'Mark Cell' }));
    await user.click(screen.getByRole('button', { name: 'Clear All' }));

    expect(mockSendMessage).toHaveBeenCalledTimes(2);
    for (const [index, mode, cells] of [[1, 'add', [[3, 2]]], [2, 'clear', []]] as const) {
      expect(mockSendMessage).toHaveBeenNthCalledWith(index, expect.objectContaining({
        type: 'combat_command', data: expect.objectContaining({
          combat_id: mockCombat.combat_id,
          commands: [{ type: 'set_terrain', actor_id: '__dm__', table_id: TABLE_ID, mode, cells }],
        }),
      }));
    }
  });

  it('adds validated cover and removes a zone from the encounter table snapshot', async () => {
    const user = userEvent.setup();
    useCoverStore.getState().setZones([
      { zone_id: 'old', shape_type: 'rect', coords: [1, 1, 10, 10], label: 'Pillar', cover_tier: 'half' },
    ], TABLE_ID);
    render(<DMCombatPanel />);

    const add = screen.getByRole('button', { name: 'Add Cover' });
    expect(add).toBeDisabled();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Cover shape' }), 'circle');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Cover tier' }), 'full');
    await user.type(screen.getByRole('textbox', { name: /cover coordinates in pixels/i }), '15,20,5');
    await user.type(screen.getByRole('textbox', { name: 'Cover label' }), 'Crate');
    await user.click(add);
    await user.click(screen.getByRole('button', { name: 'Remove cover Pillar' }));

    expect(mockSendMessage).toHaveBeenCalledTimes(2);
    expect(mockSendMessage).toHaveBeenNthCalledWith(1, expect.objectContaining({
      data: expect.objectContaining({ combat_id: mockCombat.combat_id, commands: [{
        type: 'add_cover_zone', actor_id: '__dm__', table_id: TABLE_ID,
        zone: { zone_id: expect.any(String), shape_type: 'circle', coords: [15, 20, 5], label: 'Crate', cover_tier: 'full' },
      }] }),
    }));
    expect(mockSendMessage).toHaveBeenNthCalledWith(2, expect.objectContaining({
      data: expect.objectContaining({ combat_id: mockCombat.combat_id, commands: [{
        type: 'remove_cover_zone', actor_id: '__dm__', table_id: TABLE_ID, zone_id: 'old',
      }] }),
    }));
  });

  it.each(['other table', 'pending reaction'])('blocks environment edits with %s', async (reason) => {
    const user = userEvent.setup();
    if (reason === 'other table') {
      useGameStore.setState({ activeTableId: OTHER_TABLE_ID });
    } else {
      useCombatStore.setState({ combat: { ...mockCombat, pending_movement: { movement_id: 'move', expires_at: 60 } } });
    }
    render(<DMCombatPanel />);

    const button = screen.getByRole('button', { name: /clear all/i });
    expect(button).toBeDisabled();
    expect(screen.getByText(reason === 'other table' ? /open the encounter table/i : /resolve or cancel the pending reaction/i)).toBeInTheDocument();
    await user.click(button);
    expect(mockSendMessage).not.toHaveBeenCalled();
  });
});

describe('DMCombatPanel - reaction faction', () => {
  it('sets a faction using the displayed encounter version', async () => {
    useCombatStore.setState({ combat: mockCombat });
    const user = userEvent.setup();
    render(<DMCombatPanel />);
    await user.selectOptions(screen.getAllByRole('combobox')[0], 'c1');
    const input = screen.getByRole('textbox', { name: 'Combat faction' });
    expect(input).toHaveAttribute('placeholder', 'Default (opposition)');
    await user.type(input, 'City-Guard');
    await user.click(screen.getByRole('button', { name: 'Save faction' }));
    expect(mockSendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'combat_command',
      data: expect.objectContaining({
        combat_id: mockCombat.combat_id,
        expected_state_version: mockCombat.state_version,
        commands: [expect.objectContaining({
          type: 'dm_override', actor_id: 'c1', override_type: 'set_reaction_faction', reaction_faction: 'city-guard',
        })],
      }),
    }));
  });

  it('clears an explicit faction with an explicit null', async () => {
    useCombatStore.setState({ combat: {
      ...mockCombat,
      combatants: mockCombat.combatants.map(actor => ({ ...actor, reaction_faction: 'city-guard' })),
    } });
    const user = userEvent.setup();
    render(<DMCombatPanel />);
    await user.selectOptions(screen.getAllByRole('combobox')[0], 'c2');
    await user.clear(screen.getByRole('textbox', { name: 'Combat faction' }));
    await user.click(screen.getByRole('button', { name: 'Save faction' }));
    expect(mockSendMessage).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ commands: [expect.objectContaining({
        actor_id: 'c2', override_type: 'set_reaction_faction', reaction_faction: null,
      })] }),
    }));
  });
});

describe('DMCombatPanel - HP management', () => {
  beforeEach(() => useCombatStore.setState({ combat: mockCombat }));

  it('Set HP sends a canonical DM override command', async () => {
    const user = userEvent.setup();
    render(<DMCombatPanel />);

    // Select combatant
    const select = screen.getAllByRole('combobox')[0];
    await user.selectOptions(select, 'c1');

    // Enter HP value
    const hpInput = screen.getByPlaceholderText('HP');
    await user.clear(hpInput);
    await user.type(hpInput, '15');

    // Click Set
    const setButtons = screen.getAllByRole('button', { name: /^set$/i });
    await user.click(setButtons[0]);

    expect(mockSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'combat_command',
        data: expect.objectContaining({
          commands: [expect.objectContaining({
            type: 'dm_override',
            actor_id: 'c1',
            override_type: 'set_hp',
            value: 15,
          })],
        }),
      })
    );
  });

  it('Set HP does nothing when no combatant selected', async () => {
    const user = userEvent.setup();
    render(<DMCombatPanel />);
    const hpInput = screen.getByPlaceholderText('HP');
    await user.type(hpInput, '10');
    const setButtons = screen.getAllByRole('button', { name: /^set$/i });
    await user.click(setButtons[0]);
    expect(mockSendMessage).not.toHaveBeenCalled();
  });

  it('Temp HP sends a canonical DM override command', async () => {
    const user = userEvent.setup();
    render(<DMCombatPanel />);
    const select = screen.getAllByRole('combobox')[0];
    await user.selectOptions(select, 'c2');
    const tempInput = screen.getByPlaceholderText('Temp HP');
    await user.type(tempInput, '5');
    const setButtons = screen.getAllByRole('button', { name: /^set$/i });
    await user.click(setButtons[1]);
    expect(mockSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'combat_command',
        data: expect.objectContaining({
          commands: [expect.objectContaining({
            type: 'dm_override',
            actor_id: 'c2',
            override_type: 'set_temp_hp',
            value: 5,
          })],
        }),
      })
    );
  });
});

describe('DMCombatPanel - damage', () => {
  beforeEach(() => useCombatStore.setState({ combat: mockCombat }));

  it('Apply Damage sends a canonical DM override command', async () => {
    const user = userEvent.setup();
    render(<DMCombatPanel />);
    const select = screen.getAllByRole('combobox')[0];
    await user.selectOptions(select, 'c1');
    const dmgInput = screen.getByPlaceholderText('Amount');
    await user.type(dmgInput, '8');
    await user.click(screen.getByRole('button', { name: /apply/i }));
    expect(mockSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'combat_command',
        data: expect.objectContaining({
          commands: [expect.objectContaining({
            type: 'dm_override',
            actor_id: 'c1',
            override_type: 'apply_damage',
            value: 8,
          })],
        }),
      })
    );
  });

  it('Apply Damage does nothing when no combatant selected', async () => {
    const user = userEvent.setup();
    render(<DMCombatPanel />);
    const dmgInput = screen.getByPlaceholderText('Amount');
    await user.type(dmgInput, '5');
    await user.click(screen.getByRole('button', { name: /apply/i }));
    expect(mockSendMessage).not.toHaveBeenCalled();
  });
});

describe('DMCombatPanel - resource overrides', () => {
  beforeEach(() => useCombatStore.setState({ combat: mockCombat }));

  it.each([
    ['Grant Action', 'action'],
    ['Grant Bonus Action', 'bonus_action'],
    ['Grant Reaction', 'reaction'],
  ])('adds one resource with %s', async (label, resource) => {
    const user = userEvent.setup();
    render(<DMCombatPanel />);
    await user.selectOptions(screen.getAllByRole('combobox')[0], 'c1');
    await user.click(screen.getByRole('button', { name: label }));

    expect(mockSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'combat_command',
        data: expect.objectContaining({
          commands: [expect.objectContaining({
            type: 'dm_override',
            actor_id: 'c1',
            override_type: 'grant_resource',
            resource,
            value: 1,
          })],
        }),
      }),
    );
  });

  it('grants the entered movement to the selected combatant', async () => {
    const user = userEvent.setup();
    render(<DMCombatPanel />);
    await user.selectOptions(screen.getAllByRole('combobox')[0], 'c2');
    const movementInput = screen.getByPlaceholderText(/movement feet/i);
    await user.clear(movementInput);
    await user.type(movementInput, '15');
    await user.click(screen.getByRole('button', { name: /grant movement/i }));

    expect(mockSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'combat_command',
        data: expect.objectContaining({
          commands: [expect.objectContaining({
            actor_id: 'c2',
            override_type: 'grant_resource',
            resource: 'movement',
            value: 15,
          })],
        }),
      }),
    );
  });

  it('keeps resource controls disabled until a combatant is selected', () => {
    render(<DMCombatPanel />);
    expect(screen.getByRole('button', { name: 'Grant Action' })).toBeDisabled();
    expect(screen.getByRole('button', { name: /grant movement/i })).toBeDisabled();
  });

  it('restores an available spell slot through a canonical DM override', async () => {
    const user = userEvent.setup();
    render(<DMCombatPanel />);
    await user.selectOptions(screen.getAllByRole('combobox')[0], 'c2');
    await user.selectOptions(screen.getByLabelText(/spell slot level/i), '2');
    await user.click(screen.getByRole('button', { name: /restore spell slot/i }));

    expect(mockSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'combat_command',
        data: expect.objectContaining({
          commands: [expect.objectContaining({
            actor_id: 'c2',
            override_type: 'restore_spell_slot',
            slot_level: 2,
          })],
        }),
      }),
    );
  });
});

describe('DMCombatPanel - conditions', () => {
  beforeEach(() => useCombatStore.setState({ combat: mockCombat }));

  it('adds a condition through a canonical DM override', async () => {
    const user = userEvent.setup();
    render(<DMCombatPanel />);
    const select = screen.getAllByRole('combobox')[0];
    await user.selectOptions(select, 'c1');
    // Default condition is 'poisoned', duration is '1'
    await user.click(screen.getByRole('button', { name: /^add$/i }));
    expect(mockSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'combat_command',
        data: expect.objectContaining({
          commands: [expect.objectContaining({
            actor_id: 'c1',
            override_type: 'add_condition',
            condition_type: 'poisoned',
            duration: 1,
            source: 'dm',
          })],
        }),
      })
    );
  });

  it('removes an existing condition through a canonical DM override', async () => {
    const user = userEvent.setup();
    useCombatStore.setState({
      combat: {
        ...mockCombat,
        combatants: mockCombat.combatants.map((combatant) => (
          combatant.combatant_id === 'c1'
            ? {
                ...combatant,
                conditions: [{
                  condition_id: 'condition-1',
                  condition_type: 'prone',
                  source: 'dm',
                  duration_type: 'permanent',
                  duration_remaining: null,
                }],
              }
            : combatant
        )),
      },
    });
    render(<DMCombatPanel />);
    await user.selectOptions(screen.getAllByRole('combobox')[0], 'c1');
    await user.click(screen.getByRole('button', { name: /remove prone/i }));

    expect(mockSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'combat_command',
        data: expect.objectContaining({
          commands: [expect.objectContaining({
            actor_id: 'c1',
            override_type: 'remove_condition',
            condition_type: 'prone',
          })],
        }),
      }),
    );
  });
});

describe('DMCombatPanel - damage traits', () => {
  beforeEach(() => useCombatStore.setState({ combat: { ...mockCombat, combatants: [
    { ...mockCombat.combatants[0], damage_resistances: ['acid'], damage_vulnerabilities: ['cold'],
      damage_immunities: ['poison'] },
    { ...mockCombat.combatants[1], damage_resistances: ['fire'] },
  ] } }));

  it('seeds saved traits and sends only the changed field with the current combat version', async () => {
    const user = userEvent.setup();
    render(<DMCombatPanel />);
    await user.selectOptions(screen.getAllByRole('combobox')[0], 'c1');
    const resistance = screen.getByLabelText(/resistances/i);
    const save = screen.getByRole('button', { name: 'Save damage traits' });
    expect(resistance).toHaveValue('acid');
    expect(screen.getByLabelText('Vulnerabilities')).toHaveValue('cold');
    expect(screen.getByLabelText('Immunities')).toHaveValue('poison');
    expect(save).toBeDisabled();

    await user.clear(resistance);
    await user.type(resistance, ' Fire, lightning ');
    await user.click(save);

    const message = mockSendMessage.mock.lastCall?.[0];
    expect(message.data).toMatchObject({
      combat_id: mockCombat.combat_id,
      expected_state_version: mockCombat.state_version,
      commands: [{ actor_id: 'c1', override_type: 'set_damage_traits', resistances: ['fire', 'lightning'] }],
    });
    expect(message.data.commands[0].vulnerabilities).toBeUndefined();
    expect(message.data.commands[0].immunities).toBeUndefined();
  });

  it('resets the editor on actor change and sends an explicit removal', async () => {
    const user = userEvent.setup();
    render(<DMCombatPanel />);
    const select = screen.getAllByRole('combobox')[0];
    await user.selectOptions(select, 'c1');
    await user.clear(screen.getByLabelText('Immunities'));

    await user.selectOptions(select, 'c2');
    const resistance = screen.getByLabelText(/resistances/i);
    const save = screen.getByRole('button', { name: 'Save damage traits' });
    expect(resistance).toHaveValue('fire');
    expect(save).toBeDisabled();

    await user.clear(resistance);
    await user.click(save);
    expect(mockSendMessage.mock.lastCall?.[0].data.commands[0]).toMatchObject({
      actor_id: 'c2', override_type: 'set_damage_traits', resistances: [],
    });
  });
});

describe('DMCombatPanel - surprise', () => {
  beforeEach(() => useCombatStore.setState({ combat: mockCombat }));

  it('sets checked combatants as surprised through one canonical batch', async () => {
    const user = userEvent.setup();
    render(<DMCombatPanel />);
    // There are checkboxes for each combatant in the surprise section
    const checkboxes = screen.getAllByRole('checkbox');
    await user.click(checkboxes[0]); // check Goblin
    await user.click(screen.getByRole('button', { name: /set surprised/i }));
    expect(mockSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'combat_command',
        data: expect.objectContaining({
          commands: [expect.objectContaining({
            actor_id: 'c1',
            override_type: 'set_surprised',
            surprised: true,
          })],
        }),
      })
    );
  });
});

describe('DMCombatPanel - end combat + revert', () => {
  beforeEach(() => useCombatStore.setState({ combat: mockCombat }));

  it('End Combat with confirm=true sends a canonical end combat command', async () => {
    const user = userEvent.setup();
    vi.stubGlobal('confirm', vi.fn(() => true));
    render(<DMCombatPanel />);
    await user.click(screen.getByRole('button', { name: /end combat/i }));
    expect(mockSendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'combat_command',
      data: expect.objectContaining({
        commands: [expect.objectContaining({
          type: 'end_combat',
          actor_id: '__dm__',
        })],
      }),
    }));
    vi.unstubAllGlobals();
  });

  it('End Combat with confirm=false does not send a command', async () => {
    const user = userEvent.setup();
    vi.stubGlobal('confirm', vi.fn(() => false));
    render(<DMCombatPanel />);
    await user.click(screen.getByRole('button', { name: /end combat/i }));
    expect(mockSendMessage).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('Revert sends the displayed encounter and version', async () => {
    const user = userEvent.setup();
    render(<DMCombatPanel />);
    await user.click(screen.getByRole('button', { name: /revert/i }));
    expect(mockSendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'combat_command',
      data: expect.objectContaining({
        combat_id: mockCombat.combat_id,
        expected_state_version: mockCombat.state_version,
        commands: [expect.objectContaining({
          type: 'revert_action',
          actor_id: '__dm__',
        })],
      }),
    }));
  });

  it('disables Revert while a movement is waiting for reactions', () => {
    useCombatStore.setState({
      combat: { ...mockCombat, pending_movement: { movement_id: 'move', expires_at: 60 } },
    });
    render(<DMCombatPanel />);
    expect(screen.getByRole('button', { name: 'Revert' })).toBeDisabled();
  });
});

describe('DMCombatPanel - no protocol', () => {
  beforeEach(() => {
    useCombatStore.setState({ combat: null });
    mockUseOptionalProtocol.mockReturnValue(null);
  });

  it('clicking Start with Table Tokens does not throw when protocol is null', async () => {
    const user = userEvent.setup();
    expect(() => render(<DMCombatPanel />)).not.toThrow();
    await expect(user.click(screen.getByRole('button', { name: /start with table tokens/i }))).resolves.not.toThrow();
  });
});
