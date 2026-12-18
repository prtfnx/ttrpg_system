import { useGameStore } from '@/store';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeCombatState } from '../../services/combatStateAdapter';
import { useCombatStore } from '../../stores/combatStore';
import { usePlanningStore } from '../../stores/planningStore';
import { CombatDock } from '../CombatDock';

vi.mock('../ActionEconomyBar', () => ({ ActionEconomyBar: () => <div>Action economy</div> }));
vi.mock('../ActionPanel', () => ({ ActionPanel: () => <div>Player actions</div> }));
vi.mock('../CommitButton', () => ({ CommitButton: () => <div>Commit plan</div> }));
vi.mock('../DMCombatPanel', () => ({
  DMCombatPanel: ({ onCancelSetup }: { onCancelSetup?: () => void }) => (
    <div>
      DM work surface
      {onCancelSetup && <button onClick={onCancelSetup}>Cancel setup</button>}
    </div>
  ),
}));
vi.mock('../GameModeSwitch', () => ({ GameModeSwitch: () => <div>Game mode</div> }));
vi.mock('../InitiativePanel', () => ({ InitiativePanel: () => <div>Initiative order</div> }));
vi.mock('../MovementPlanner', () => ({
  MovementPlanner: ({ onConfirm, realX, realY, speedFt }: {
    onConfirm: (x: number, y: number, cost: number, path: [number, number][]) => void;
    realX: number; realY: number; speedFt: number;
  }) => (
    <button aria-label={`Confirm movement from ${realX},${realY} with ${speedFt}ft`}
      onClick={() => onConfirm(64, 96, 15, [[realX, realY], [64, 96]])}>Confirm movement</button>
  ),
}));
vi.mock('../PlanningQueue', () => ({ PlanningQueue: () => <div>Planned actions</div> }));

const combat = decodeCombatState({
  combat_id: 'combat-1',
  session_id: 'session-1',
  table_id: 'table-1',
  phase: 'active',
  round_number: 3,
  current_turn_index: 0,
  combatants: [{
    combatant_id: 'combatant-1',
    entity_id: 'token-1',
    character_id: 'character-1',
    name: 'Ada',
    initiative: 18,
    has_action: true,
    has_bonus_action: true,
    has_reaction: true,
    movement_remaining: 25,
    movement_speed: 30,
    hp: 20,
    max_hp: 24,
    temp_hp: 0,
    armor_class: 16,
    conditions: [],
    is_npc: false,
    is_hidden: false,
    is_defeated: false,
    controlled_by: ['7'],
    ai_enabled: false,
    ai_behavior: 'tactical',
  }],
  action_log: [],
  started_at: 1,
  settings: {},
  state_hash: 'hash',
});

beforeEach(() => {
  useCombatStore.setState({ combat: null });
  usePlanningStore.setState({
    queue: [],
    isPlanningMode: false,
    selectedSpriteId: null,
    sequenceId: 0,
  });
  useGameStore.setState({
    sessionRole: 'player',
    userId: 7,
    sprites: [{
      id: 'token-1',
      tableId: 'table-1',
      name: 'Ada',
      x: 10,
      y: 20,
      layer: 'tokens',
      texture: '',
      scale: { x: 1, y: 1 },
      rotation: 0,
    }],
  });
});

describe('CombatDock', () => {
  it('stays hidden for a player outside combat', () => {
    const { container } = render(<CombatDock />);
    expect(container.firstChild).toBeNull();
  });

  it('puts the active actor, initiative, actions, and planning flow in one surface', () => {
    useCombatStore.getState().setCombat(combat);

    render(<CombatDock />);

    expect(screen.getByRole('region', { name: 'Combat dock' })).toBeTruthy();
    expect(screen.getByText('Combat · Round 3')).toBeTruthy();
    expect(screen.getByText("Ada's turn")).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Inspect combatant' })).toHaveValue('combatant-1');
    expect(screen.getByText('20/24 HP')).toBeTruthy();
    expect(screen.getByText('AC 16')).toBeTruthy();
    expect(screen.getByText('Initiative order')).toBeTruthy();
    expect(screen.getByText('Player actions')).toBeTruthy();
    expect(screen.getByText('Planned actions')).toBeTruthy();
    expect(screen.getByText('Commit plan')).toBeTruthy();
    expect(screen.queryByText('DM controls')).toBeNull();
  });

  it('exposes recent healing in a collapsible combat log', () => {
    if (!combat) throw new Error('Expected an active combat fixture');
    useCombatStore.getState().setCombat({ ...combat, action_log: [
      { action_id: 'cast', action_type: 'spell', actor_id: 'combatant-1', target_ids: ['combatant-1'],
        outcome: 'Mend', healing_done: 4, round_number: 3 },
    ] });
    render(<CombatDock />);

    const summary = screen.getByText('Combat log', { selector: 'summary' });
    expect(summary.closest('details')).not.toHaveAttribute('open');
    fireEvent.click(summary);
    expect(summary.closest('details')).toHaveAttribute('open');
    expect(screen.getByText('+4 HP')).toBeVisible();
  });

  it('opens and closes combat setup only from an explicit DM action', () => {
    useGameStore.setState({ sessionRole: 'owner' });

    render(<CombatDock />);

    expect(screen.queryByRole('region', { name: 'Combat dock' })).toBeNull();
    expect(screen.queryByText('DM work surface')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /set up combat/i }));
    expect(screen.getByText('Combat setup')).toBeTruthy();
    expect(screen.getByText('DM controls')).toBeTruthy();
    expect(screen.getByText('Game mode')).toBeTruthy();
    expect(screen.getByText('DM work surface')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /cancel setup/i }));
    expect(screen.queryByRole('region', { name: 'Combat dock' })).toBeNull();
    expect(screen.getByRole('button', { name: /set up combat/i })).toBeTruthy();
  });

  it('closes setup when the session changes', () => {
    useGameStore.setState({ sessionRole: 'owner', sessionId: 'ROOM-A' });
    render(<CombatDock />);
    fireEvent.click(screen.getByRole('button', { name: /set up combat/i }));
    expect(screen.getByText('DM work surface')).toBeTruthy();

    act(() => useGameStore.setState({ sessionId: 'ROOM-B' }));

    expect(screen.queryByText('DM work surface')).toBeNull();
    expect(screen.getByRole('button', { name: /set up combat/i })).toBeTruthy();
  });

  it('collapses the combat body without unmounting the dock', () => {
    useCombatStore.getState().setCombat(combat);
    render(<CombatDock />);

    fireEvent.click(screen.getByRole('button', { expanded: true }));

    expect(screen.queryByText('Initiative order')).toBeNull();
    expect(screen.getByRole('button', { expanded: false })).toBeTruthy();
  });

  it('continues only this actor and table movement, preserving other queued actions', () => {
    useCombatStore.getState().setCombat(combat);
    usePlanningStore.setState({ isPlanningMode: true, selectedSpriteId: 'token-1', queue: [
      { id: 'own', action_type: 'move', label: 'Move', sequence_index: 0,
        actor_id: 'combatant-1', table_id: 'table-1', target_x: 40, target_y: 60, cost_ft: 5 },
      { id: 'peer', action_type: 'move', label: 'Move', sequence_index: 1,
        actor_id: 'other', table_id: 'table-1', target_x: 900, target_y: 900, cost_ft: 100 },
      { id: 'other-table', action_type: 'move', label: 'Move', sequence_index: 2,
        actor_id: 'combatant-1', table_id: 'table-2', target_x: 800, target_y: 800, cost_ft: 100 },
    ] });
    render(<CombatDock />);
    expect(screen.getByRole('button', { name: 'Confirm movement from 40,60 with 20ft' })).toBeTruthy();
    expect(usePlanningStore.getState().queue).toHaveLength(3);
  });

  it('starts planning and queues confirmed movement for the active actor', () => {
    useCombatStore.getState().setCombat(combat);
    render(<CombatDock />);

    fireEvent.click(screen.getByRole('button', { name: 'Plan turn' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm movement from 10,20 with 25ft' }));

    expect(usePlanningStore.getState().selectedSpriteId).toBe('token-1');
    expect(usePlanningStore.getState().queue).toEqual([
      expect.objectContaining({
        action_type: 'move',
        actor_id: 'combatant-1',
        table_id: 'table-1',
        path: [[10, 20], [64, 96]],
        target_x: 64,
        target_y: 96,
        cost_ft: 15,
        cost_type: 'movement',
      }),
    ]);
  });

  it('hides a stale movement preview when the turn changes to another token', () => {
    useCombatStore.getState().setCombat(combat);
    const encounter = useCombatStore.getState().combat!;
    const ada = encounter.combatants[0];
    const borin = { ...ada, combatant_id: 'combatant-2', entity_id: 'token-2', name: 'Borin' };
    useCombatStore.setState({ combat: { ...encounter, combatants: [ada, borin] } });
    render(<CombatDock />);
    fireEvent.click(screen.getByRole('button', { name: 'Plan turn' }));
    expect(screen.getByRole('button', { name: /confirm movement/i })).toBeInTheDocument();

    act(() => useCombatStore.setState({ combat: { ...encounter, combatants: [ada, borin], current_turn_index: 1 } }));

    expect(screen.getByText("Borin's turn")).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /confirm movement/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Plan turn' }));
    expect(usePlanningStore.getState().selectedSpriteId).toBe('token-2');
  });

  it.each([['stunned', false], ['grappled', false], ['incapacitated', true]])(
    'updates the movement preview when the planned actor becomes %s', (condition, canMove) => {
      useCombatStore.getState().setCombat(combat);
      const encounter = useCombatStore.getState().combat!;
      render(<CombatDock />);
      fireEvent.click(screen.getByRole('button', { name: 'Plan turn' }));
      expect(screen.getByRole('button', { name: /confirm movement/i })).toBeInTheDocument();

      act(() => useCombatStore.setState({ combat: { ...encounter, combatants: [{
        ...encounter.combatants[0], conditions: [{
          condition_id: 'condition', condition_type: condition, source: 'test',
          duration_type: 'permanent', duration_remaining: null,
        }],
      }] } }));

      const preview = screen.queryByRole('button', { name: /confirm movement/i });
      if (canMove) expect(preview).toBeInTheDocument();
      else expect(preview).not.toBeInTheDocument();
      expect(usePlanningStore.getState().selectedSpriteId).toBe('token-1');
      expect(screen.getByRole('button', { name: 'Stop planning' })).toBeEnabled();
    },
  );

  it.each([0, 1, 2])('uses the full initiative roster when defeated skipping is disabled at index %i', index => {
    useCombatStore.getState().setCombat(combat);
    const current = useCombatStore.getState().combat!;
    const ada = current.combatants[0];
    useCombatStore.setState({ combat: { ...current, settings: { ...current.settings, skip_defeated: false },
      current_turn_index: index, combatants: [
        { ...ada, combatant_id: 'fallen', entity_id: 'fallen-token', name: 'Fallen', is_defeated: true },
        ada,
        { ...ada, combatant_id: 'borin', entity_id: 'borin-token', name: 'Borin', controlled_by: ['9'] },
      ] } });
    render(<CombatDock />);
    expect(screen.getByText(`${['Fallen', 'Ada', 'Borin'][index]}'s turn`)).toBeInTheDocument();
    if (index === 1) expect(screen.getByRole('button', { name: 'Plan turn' })).toBeEnabled();
    else expect(screen.queryByRole('button', { name: 'Plan turn' })).toBeNull();
  });
});
