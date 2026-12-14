import type { UserInfo } from '@features/auth';
import { act, fireEvent, screen } from '@testing-library/react';
import { createMockWasmRuntime, renderWithWasmRuntime } from '@test/utils/wasmRuntimeTestUtils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProtocolService } from '@lib/api';
import { OAPrompt } from '@features/combat';
import { useCombatStore } from '@features/combat/stores/combatStore';
import { ToolsPanel } from '../ToolsPanel';

const render = renderWithWasmRuntime;

// ── heavy component mocks ──────────────────────────────────────────────────
vi.mock('@features/canvas', () => ({
  GridControls: () => null,
  LayerPanel: () => null,
  useRenderEngine: vi.fn(() => null),
}));
vi.mock('@features/canvas/hooks', () => ({
  useLayerHotkeys: vi.fn(),
}));
vi.mock('@features/combat', () => ({
  DMCombatPanel: () => null,
  FloatingInitiativeTracker: () => null,
  GameModeSwitch: () => null,
  OAPrompt: vi.fn(() => null),
  OAWarningModal: () => null,
  useCombatCommands: vi.fn(() => ({ sendCommandBatch: vi.fn() })),
  useOAStore: vi.fn((sel: (s: Record<string, unknown>) => unknown) => sel({ warningEntityId: null, warningTriggers: [], prompt: null, clearAll: vi.fn() })),
}));
vi.mock('@features/lighting', () => ({
  startDmPreview: vi.fn(),
  stopDmPreview: vi.fn(),
}));
vi.mock('@features/measurement', () => ({ MeasurementTool: () => null }));
vi.mock('@features/painting', () => ({ PaintPanel: () => null }));
vi.mock('@features/assets', () => ({ AssetManager: () => null }));
vi.mock('@shared/components', () => ({
  AlignmentHelper: () => null,
  default: () => null,
}));
vi.mock('@shared/components/DiceRoller', () => ({ default: () => null }));
vi.mock('../PolygonConfigModal', () => ({ PolygonConfigModal: () => null }));
vi.mock('../TextSprite', () => ({ TextSpriteTool: () => null }));
vi.mock('../WallConfigModal', () => ({ WallConfigModal: () => null }));
vi.mock('@lib/api', () => ({
  ProtocolService: {
    hasProtocol: vi.fn(() => false),
    getProtocol: vi.fn(),
  },
}));
vi.mock('@features/session/types/roles', () => ({
  isDM: vi.fn((role: string) => role === 'dm'),
  isElevated: vi.fn((role: string) => role === 'dm' || role === 'elevated'),
  canInteract: vi.fn((role: string) => role === 'player' || role === 'dm' || role === 'elevated'),
}));

const mockSetActiveTool = vi.fn();
const mockSetActiveLayer = vi.fn();
const mockSetLayerVisibility = vi.fn();
const mockSwitchToTable = vi.fn();

const baseStoreState = {
  sessionId: 'sess-1',
  activeLayer: 'tokens',
  activeTool: 'select',
  measurementActive: false,
  alignmentActive: false,
  setActiveTool: mockSetActiveTool,
  walls: [],
  removeWall: vi.fn(),
  clearWalls: vi.fn(),
  sessionRole: 'player',
  tables: [] as { table_id: string; table_name: string }[],
  activeTableId: null as string | null,
  switchToTable: mockSwitchToTable,
  dynamicLightingEnabled: false,
  fogExplorationMode: false,
  ambientLight: 0.3,
  setAmbientLight: vi.fn(),
  dmPreviewUserId: null,
  setDmPreviewMode: vi.fn(),
  sprites: [],
  setActiveLayer: mockSetActiveLayer,
  canControlSprite: vi.fn(() => false),
  userId: 42,
  layerVisibility: {},
  setLayerVisibility: mockSetLayerVisibility,
};

vi.mock('@/store', () => ({
  useGameStore: vi.fn((sel?: (s: typeof baseStoreState) => unknown) =>
    sel ? sel(baseStoreState) : baseStoreState
  ),
}));

import { useGameStore } from '@/store';

function makeUser(_role: 'dm' | 'player' = 'player'): UserInfo {
  return { id: 1, username: 'tester', email: 'x@x.com' };
}

beforeEach(() => {
  useCombatStore.setState({ combat: null });
  vi.clearAllMocks();
  vi.mocked(useGameStore).mockImplementation(
    ((sel?: (s: typeof baseStoreState) => unknown) =>
      sel ? sel(baseStoreState) : baseStoreState) as unknown as typeof useGameStore
  );
});

// ── tests ─────────────────────────────────────────────────────────────────────

describe('ToolsPanel — render', () => {
  it('renders the Tools tab by default', () => {
    render(<ToolsPanel userInfo={makeUser()} />);
    expect(screen.getByRole('tab', { name: 'Tools' })).toBeInTheDocument();
  });

  it('always shows Tools tab for all roles', () => {
    render(<ToolsPanel userInfo={makeUser()} />);
    expect(screen.getByRole('tab', { name: 'Tools' })).toBeInTheDocument();
  });

  it('does NOT show Lighting/Layers tabs for player role', () => {
    render(<ToolsPanel userInfo={makeUser('player')} />);
    expect(screen.queryByRole('tab', { name: 'Lighting' })).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Layers' })).not.toBeInTheDocument();
  });

  it('shows Lighting and Layers tabs for dm role', () => {
    vi.mocked(useGameStore).mockImplementation(
      ((sel?: (s: typeof baseStoreState) => unknown) =>
        sel ? sel({ ...baseStoreState, sessionRole: 'dm' }) : { ...baseStoreState, sessionRole: 'dm' }
      ) as unknown as typeof useGameStore
    );
    render(<ToolsPanel userInfo={makeUser('dm')} />);
    expect(screen.getByRole('tab', { name: 'Lighting' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Layers' })).toBeInTheDocument();
  });

  it('labels the persisted dynamic-lighting toggle by its vision and fog behavior', () => {
    vi.mocked(useGameStore).mockImplementation(
      ((sel?: (s: typeof baseStoreState) => unknown) => {
        const state = { ...baseStoreState, sessionRole: 'dm', activeTableId: 'table-1' };
        return sel ? sel(state) : state;
      }) as unknown as typeof useGameStore
    );
    render(<ToolsPanel userInfo={makeUser('dm')} />);

    fireEvent.click(screen.getByRole('tab', { name: 'Lighting' }));

    expect(screen.getByRole('heading', { name: 'Player Vision & Fog' })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /enable player vision and fog/i })).toBeInTheDocument();
  });
});

describe('ToolsPanel — toolbar tools', () => {
  it('offers authoritative text authoring to interactive players without exposing DM object tools', () => {
    render(<ToolsPanel userInfo={makeUser('player')} />);
    expect(screen.getByTitle('Create text sprite')).toBeInTheDocument();
    expect(screen.queryByTitle('Create rectangle object')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Brush Size:')).not.toBeInTheDocument();
  });
  it('renders primary tool buttons (Select, Measure, Align)', () => {
    render(<ToolsPanel userInfo={makeUser()} />);
    expect(screen.getByTitle('Select Tool')).toBeInTheDocument();
    expect(screen.getByTitle('Measurement Tool')).toBeInTheDocument();
    expect(screen.getByTitle('Alignment Helper')).toBeInTheDocument();
  });

  it('clicking Select calls setActiveTool("select")', () => {
    render(<ToolsPanel userInfo={makeUser()} />);
    fireEvent.click(screen.getByTitle('Select Tool'));
    expect(mockSetActiveTool).toHaveBeenCalledWith('select');
  });

  it('Select Tool button is active for both select and move tools', () => {
    // Select/Move are combined — the button stays active for activeTool 'move' too
    vi.mocked(useGameStore).mockImplementation(
      ((sel?: (s: typeof baseStoreState) => unknown) =>
        sel ? sel({ ...baseStoreState, activeTool: 'move' }) : { ...baseStoreState, activeTool: 'move' }
      ) as unknown as typeof useGameStore
    );
    render(<ToolsPanel userInfo={makeUser()} />);
    expect(screen.getByTitle('Select Tool')).toBeInTheDocument();
    expect(screen.queryByTitle('Move Tool')).not.toBeInTheDocument();
  });

  it('clicking Measure calls setActiveTool("measure")', () => {
    render(<ToolsPanel userInfo={makeUser()} />);
    fireEvent.click(screen.getByTitle('Measurement Tool'));
    expect(mockSetActiveTool).toHaveBeenCalledWith('measure');
  });

  it('DM-only tools not shown for player', () => {
    render(<ToolsPanel userInfo={makeUser('player')} />);
    expect(screen.queryByTitle('Table objects')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Draw Wall')).not.toBeInTheDocument();
  });

  it('DM-only tools shown for dm', () => {
    vi.mocked(useGameStore).mockImplementation(
      ((sel?: (s: typeof baseStoreState) => unknown) =>
        sel ? sel({ ...baseStoreState, sessionRole: 'dm' }) : { ...baseStoreState, sessionRole: 'dm' }
      ) as unknown as typeof useGameStore
    );
    render(<ToolsPanel userInfo={makeUser('dm')} />);
    expect(screen.getByTitle('Table objects')).toBeInTheDocument();
    expect(screen.getByTitle('Draw Wall')).toBeInTheDocument();
  });

  it('keeps the unfinished asset manager hidden by default', () => {
    vi.mocked(useGameStore).mockImplementation(
      ((sel?: (s: typeof baseStoreState) => unknown) =>
        sel ? sel({ ...baseStoreState, sessionRole: 'dm' }) : { ...baseStoreState, sessionRole: 'dm' }
      ) as unknown as typeof useGameStore
    );
    render(<ToolsPanel userInfo={makeUser('dm')} />);
    expect(screen.queryByTitle('Asset Manager')).not.toBeInTheDocument();
  });
});

describe('ToolsPanel — table switcher', () => {
  it('does NOT show table switcher when no tables', () => {
    render(<ToolsPanel userInfo={makeUser()} />);
    expect(screen.queryByTitle('Switch table')).not.toBeInTheDocument();
  });

  it('shows table switcher dropdown when DM has multiple tables', () => {
    const tables = [
      { table_id: 't1', table_name: 'Dungeon' },
      { table_id: 't2', table_name: 'Town Square' },
    ];
    vi.mocked(useGameStore).mockImplementation(
      ((sel?: (s: typeof baseStoreState) => unknown) =>
        sel ? sel({ ...baseStoreState, sessionRole: 'dm', tables, activeTableId: 't1' }) : { ...baseStoreState, sessionRole: 'dm', tables, activeTableId: 't1' }
      ) as unknown as typeof useGameStore
    );
    render(<ToolsPanel userInfo={makeUser('dm')} />);
    const trigger = screen.getByTitle('Switch table');
    expect(trigger).toBeInTheDocument();
    // click opens dropdown
    fireEvent.click(trigger);
    expect(screen.getByText('Town Square')).toBeInTheDocument();
  });
});

describe('ToolsPanel — tab switching', () => {
  it('switches to Lighting tab for dm', () => {
    vi.mocked(useGameStore).mockImplementation(
      ((sel?: (s: typeof baseStoreState) => unknown) =>
        sel ? sel({ ...baseStoreState, sessionRole: 'dm' }) : { ...baseStoreState, sessionRole: 'dm' }
      ) as unknown as typeof useGameStore
    );
    render(<ToolsPanel userInfo={makeUser('dm')} />);
    fireEvent.click(screen.getByRole('tab', { name: 'Lighting' }));
    // tab becomes selected (aria-selected=true)
    expect(screen.getByRole('tab', { name: 'Lighting' })).toHaveAttribute('aria-selected', 'true');
  });

  it('Tools tab is aria-selected initially', () => {
    render(<ToolsPanel userInfo={makeUser()} />);
    expect(screen.getByRole('tab', { name: 'Tools' })).toHaveAttribute('aria-selected', 'true');
  });
});

// ── DM creation toolbar ───────────────────────────────────────────────────────
function dmStore(extra: Partial<typeof baseStoreState> = {}) {
  const state = { ...baseStoreState, sessionRole: 'dm', ...extra };
  vi.mocked(useGameStore).mockImplementation(
    ((sel?: (s: typeof baseStoreState) => unknown) =>
      sel ? sel(state) : state) as unknown as typeof useGameStore
  );
  return state;
}

describe('ToolsPanel — DM creation toolbar', () => {
  it('shows Create rectangle object / Circle / Line / Text buttons for DM', () => {
    dmStore();
    render(<ToolsPanel userInfo={makeUser('dm')} />);
    expect(screen.getByTitle('Create rectangle object')).toBeInTheDocument();
    expect(screen.getByTitle('Create circle object')).toBeInTheDocument();
    expect(screen.getByTitle('Create line object')).toBeInTheDocument();
    expect(screen.getByTitle('Create text sprite')).toBeInTheDocument();
  });

  it('clicking Create rectangle object calls setActiveTool("rectangle")', () => {
    dmStore();
    render(<ToolsPanel userInfo={makeUser('dm')} />);
    fireEvent.click(screen.getByTitle('Create rectangle object'));
    expect(mockSetActiveTool).toHaveBeenCalledWith('rectangle');
  });

  it('clicking Create circle object calls setActiveTool("circle")', () => {
    dmStore();
    render(<ToolsPanel userInfo={makeUser('dm')} />);
    fireEvent.click(screen.getByTitle('Create circle object'));
    expect(mockSetActiveTool).toHaveBeenCalledWith('circle');
  });

  it('clicking Create line object calls setActiveTool("line")', () => {
    dmStore();
    render(<ToolsPanel userInfo={makeUser('dm')} />);
    fireEvent.click(screen.getByTitle('Create line object'));
    expect(mockSetActiveTool).toHaveBeenCalledWith('line');
  });

  it('shape settings panel shows when activeTool is circle', () => {
    dmStore({ activeTool: 'circle' });
    render(<ToolsPanel userInfo={makeUser('dm')} />);
    expect(screen.getByText('Shape Settings')).toBeInTheDocument();
    expect(screen.getByLabelText('Color:')).toBeInTheDocument();
  });

  it('sends shape settings through the wasm runtime port', () => {
    const setShapeStyle = vi.fn();
    dmStore({ activeTool: 'circle' });

    renderWithWasmRuntime(
      <ToolsPanel userInfo={makeUser('dm')} />,
      createMockWasmRuntime({
        setShapeStyle,
        getRenderEngine: vi.fn(() => ({
          set_input_mode_create_circle: vi.fn(),
        }) as never),
      }),
    );

    expect(setShapeStyle).toHaveBeenCalledWith('#0080ff', 1, false);
  });

  it('shape settings panel shows when activeTool is line', () => {
    dmStore({ activeTool: 'line' });
    render(<ToolsPanel userInfo={makeUser('dm')} />);
    expect(screen.getByText('Shape Settings')).toBeInTheDocument();
  });

  it('shape settings hidden when activeTool is select', () => {
    dmStore({ activeTool: 'select' });
    render(<ToolsPanel userInfo={makeUser('dm')} />);
    expect(screen.queryByText('Shape Settings')).not.toBeInTheDocument();
  });
});

// ── DM wall list ──────────────────────────────────────────────────────────────
describe('ToolsPanel — wall list', () => {
  const wall = { wall_id: 'w1', wall_type: 'wall', table_id: 't1', is_door: false } as const;

  it('shows wall list when DM has walls on the active table', () => {
    dmStore({ walls: [wall as never], activeTableId: 't1' });
    render(<ToolsPanel userInfo={makeUser('dm')} />);
    expect(screen.getByText(/Walls \(1\)/)).toBeInTheDocument();
    expect(screen.getByText('Clear All')).toBeInTheDocument();
  });

  it('Clear All requests tracked removal for the active table only', () => {
    const removeWall = vi.fn();
    vi.mocked(ProtocolService.hasProtocol).mockReturnValue(true);
    vi.mocked(ProtocolService.getProtocol).mockReturnValue({ removeWall, isPingEnabled: () => false } as never);
    dmStore({ walls: [wall as never, { ...wall, wall_id: 'elsewhere', table_id: 't2' } as never], activeTableId: 't1' });
    render(<ToolsPanel userInfo={makeUser('dm')} />);
    fireEvent.click(screen.getByText('Clear All'));
    expect(removeWall).toHaveBeenCalledExactlyOnceWith('w1');
    expect(baseStoreState.clearWalls).not.toHaveBeenCalled();
  });

  it('remove and blocking side changes go through the tracked wall commands', () => {
    const removeWall = vi.fn();
    const updateWall = vi.fn();
    vi.mocked(ProtocolService.hasProtocol).mockReturnValue(true);
    vi.mocked(ProtocolService.getProtocol).mockReturnValue({ removeWall, updateWall, isPingEnabled: () => false } as never);
    dmStore({ walls: [wall as never], activeTableId: 't1' });
    render(<ToolsPanel userInfo={makeUser('dm')} />);
    fireEvent.change(screen.getByRole('combobox', { name: 'Blocking side for wall w1' }), { target: { value: 'right' } });
    expect(updateWall).toHaveBeenCalledWith('w1', { direction: 'right' });
    fireEvent.click(screen.getByRole('button', { name: 'Delete wall w1' }));
    expect(removeWall).toHaveBeenCalledWith('w1');
    expect(baseStoreState.removeWall).not.toHaveBeenCalled();
  });

  it('renders a readable door separator and accessible delete action', () => {
    dmStore({
      walls: [{ ...wall, is_door: true, door_state: 'closed' } as never],
      activeTableId: 't1',
    });
    render(<ToolsPanel userInfo={makeUser('dm')} />);

    expect(screen.getByText('wall · closed')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete wall w1' })).toHaveAttribute('title', 'Delete wall');
  });
});

// ── combat section ────────────────────────────────────────────────────────────
describe('ToolsPanel — combat section', () => {
  it('does not mount duplicate combat or initiative surfaces', () => {
    dmStore();
    render(<ToolsPanel userInfo={makeUser('dm')} />);
    expect(screen.queryByTitle('Toggle Combat Panel')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Toggle Initiative Tracker')).not.toBeInTheDocument();
  });
});

// ── player layer controls ─────────────────────────────────────────────────────
describe('ToolsPanel — PlayerLayerControls (player role)', () => {
  it('shows Toggle Map layer and Toggle Tokens layer buttons', () => {
    render(<ToolsPanel userInfo={makeUser('player')} />);
    expect(screen.getByRole('button', { name: 'Toggle Map layer' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Toggle Tokens layer' })).toBeInTheDocument();
  });

  it('clicking Toggle Map layer calls setLayerVisibility and rustRenderManager', () => {
    const setLayerVisibility = vi.fn();
    const runtimeSetLayerVisibility = vi.fn();
    vi.mocked(useGameStore).mockImplementation(
      ((sel?: (s: typeof baseStoreState) => unknown) => {
        const state = { ...baseStoreState, setLayerVisibility };
        return sel ? sel(state) : state;
      }) as unknown as typeof useGameStore
    );
    renderWithWasmRuntime(
      <ToolsPanel userInfo={makeUser('player')} />,
      createMockWasmRuntime({
        setLayerVisibility: runtimeSetLayerVisibility,
        getRenderEngine: vi.fn(() => ({
          set_tool_mode: vi.fn(),
          set_input_mode_select: vi.fn(),
        }) as never),
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Toggle Map layer' }));
    expect(setLayerVisibility).toHaveBeenCalledWith('map', false);
    expect(runtimeSetLayerVisibility).toHaveBeenCalledWith('map', false);
  });
});

// ── DM layers tab ─────────────────────────────────────────────────────────────
describe('ToolsPanel — DM Layers tab', () => {
  it('clicking Layers tab shows layer switcher with Map/Tokens/DM/Light buttons', () => {
    dmStore();
    render(<ToolsPanel userInfo={makeUser('dm')} />);
    fireEvent.click(screen.getByRole('tab', { name: 'Layers' }));
    expect(screen.getByTitle('Map layer [1]')).toBeInTheDocument();
    expect(screen.getByTitle('Tokens layer [2]')).toBeInTheDocument();
    expect(screen.getByTitle('DM layer [3]')).toBeInTheDocument();
  });

  it('clicking a layer button calls setActiveLayer', () => {
    dmStore();
    const runtimeSetActiveLayer = vi.fn();
    render(
      <ToolsPanel userInfo={makeUser('dm')} />,
      createMockWasmRuntime({ setActiveLayer: runtimeSetActiveLayer }),
    );
    fireEvent.click(screen.getByRole('tab', { name: 'Layers' }));
    fireEvent.click(screen.getByTitle('Map layer [1]'));
    expect(mockSetActiveLayer).toHaveBeenCalledWith('map');
    expect(runtimeSetActiveLayer).toHaveBeenCalledWith('map');
  });
});


it('refreshes pending reactions at their deadline and cancels the timer on unmount', () => {
  vi.useFakeTimers();
  try {
    const sendMessage=vi.fn();
    vi.mocked(ProtocolService.hasProtocol).mockReturnValue(true);
    vi.mocked(ProtocolService.getProtocol).mockReturnValue({sendMessage,isPingEnabled:()=>false} as never);
    useCombatStore.setState({combat:{pending_movement:{movement_id:'move',expires_at:(Date.now()+2000)/1000}} as never});
    const view=render(<ToolsPanel userInfo={makeUser()} />);
    act(() => vi.advanceTimersByTime(2100));
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({type:'combat_state_request'}));
    sendMessage.mockClear();
    view.unmount();
    act(() => vi.advanceTimersByTime(5000));
    expect(sendMessage).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});


it('allows a controlled server trigger and sends its identity with the selected action', () => {
  const resolveOA=vi.fn();
  vi.mocked(ProtocolService.hasProtocol).mockReturnValue(true);
  vi.mocked(ProtocolService.getProtocol).mockReturnValue({resolveOA,isPingEnabled:()=>false} as never);
  useCombatStore.setState({combat:{combatants:[{combatant_id:'hero',available_actions:[
    {action_id:'allowed',name:'Sword',kind:'attack',attack_type:'melee'},
    {action_id:'other',name:'Other sword',kind:'attack',attack_type:'melee'},
  ]}],reaction_prompts:[{trigger_id:'trigger',attacker_combatant_id:'hero',target_combatant_id:'enemy',
    target_name:'Enemy',expires_at:2000000000,action_ids:['allowed']}]}} as never);
  render(<ToolsPanel userInfo={makeUser()} />);
  const props=vi.mocked(OAPrompt).mock.calls.at(-1)![0];
  expect(props.allowResolution).toBe(true);
  expect(props.actions).toEqual([expect.objectContaining({action_id:'allowed'})]);
  props.onUseReaction('allowed');
  expect(resolveOA).toHaveBeenCalledWith(expect.objectContaining({trigger_id:'trigger',action_id:'allowed',
    attacker_combatant_id:'hero',target_combatant_id:'enemy'}));
});
