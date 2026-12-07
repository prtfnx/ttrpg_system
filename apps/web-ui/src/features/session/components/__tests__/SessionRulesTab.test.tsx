import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useGameStore } from '@/store';
import {
  DEFAULT_RULES,
  useSessionRulesStore,
} from '@features/combat/stores/sessionRulesStore';
import { SessionRulesTab } from '../SessionRulesTab';
import { ProtocolService } from '@lib/api';
import type { Message } from '@lib/websocket';
import { showToast } from '@shared/utils';

describe('SessionRulesTab', () => {
  afterEach(() => vi.restoreAllMocks());
  beforeEach(() => {
    useGameStore.setState({ sessionRole: 'owner' });
    useSessionRulesStore.setState({
      rules: { session_id: 'test', ...DEFAULT_RULES },
      draft: {},
      isDirty: false,
    });
  });

  it('offers only server-validated movement tiers', () => {
    render(<SessionRulesTab />);

    const validationSelect = screen.getByLabelText('Server validation');
    const options = within(validationSelect).getAllByRole('option');

    expect(options.map((option) => option.textContent)).toEqual([
      'Lightweight (segment check, no A*)',
      'Full (server A* pathfinding)',
    ]);
  });

  it('stages the new-encounter death-save default and each NPC health policy', () => {
    render(<SessionRulesTab />);

    const hitPoints = screen.getByLabelText('NPC hit points for players');
    expect(hitPoints).toHaveValue('descriptor');
    expect(within(hitPoints).getAllByRole('option').map(option => option.textContent)).toEqual([
      'Exact hit points', 'Health description', 'Hidden',
    ]);
    fireEvent.change(hitPoints, { target: { value: 'exact' } });
    expect(useSessionRulesStore.getState().draft.show_npc_hp_to_players).toBe('exact');
    fireEvent.change(hitPoints, { target: { value: 'none' } });
    fireEvent.click(screen.getByLabelText('Death saving throws for new encounters'));
    expect(useSessionRulesStore.getState().draft).toMatchObject({
      show_npc_hp_to_players: 'none', death_saves_enabled: false,
    });
  });

  it('stages separate action limits for new encounters, including zero', () => {
    render(<SessionRulesTab />);

    expect(screen.getByRole('heading', { name: 'Turn limits for new encounters' })).toBeVisible();
    fireEvent.change(screen.getByLabelText('Actions per turn'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('Bonus actions per turn'), { target: { value: '0' } });
    fireEvent.change(screen.getByLabelText('Reactions per turn'), { target: { value: '3' } });
    expect(useSessionRulesStore.getState().draft).toEqual({
      actions_per_turn: 2, bonus_actions_per_turn: 0, reactions_per_turn: 3,
    });
  });

  it('offers supported critical hit defaults and leaves massive damage to the DM', () => {
    render(<SessionRulesTab />);

    const critical = screen.getByLabelText('Critical hits for new encounters');
    expect(critical).toHaveValue('double_dice');
    expect(within(critical).getAllByRole('option').map(option => option.getAttribute('value'))).toEqual([
      'double_dice', 'max_dice', 'double_total',
    ]);
    fireEvent.change(critical, { target: { value: 'max_dice' } });
    expect(useSessionRulesStore.getState().draft.critical_hit_rule).toBe('max_dice');
    expect(screen.queryByLabelText('Massive damage rule')).not.toBeInTheDocument();
  });

  it.each([false, true])('sends complete rules and retains the draft before confirmation (sent=%s)', sent => {
    const send = vi.fn((_message: Message) => sent);
    vi.spyOn(ProtocolService, 'getProtocol').mockReturnValue({ sendMessage: send } as never);
    const success = vi.spyOn(showToast, 'success').mockImplementation(() => undefined);
    vi.spyOn(showToast, 'warning').mockImplementation(() => undefined);
    vi.spyOn(showToast, 'error').mockImplementation(() => undefined);
    useSessionRulesStore.setState({
      rules: { session_id: 'test', ...DEFAULT_RULES, default_movement_speed: 60, enforce_line_of_sight: false },
      draft: { out_of_bounds_movement: 'none' }, isDirty: true,
    });
    render(<SessionRulesTab />);
    expect(screen.queryByLabelText('Enforce line of sight')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    expect(send.mock.calls[0][0].data?.rules).toMatchObject({
      out_of_bounds_movement: 'none', default_movement_speed: 60, enforce_line_of_sight: false,
    });
    expect(useSessionRulesStore.getState().draft).toEqual({ out_of_bounds_movement: 'none' });
    expect(useSessionRulesStore.getState().isDirty).toBe(true);
    expect(success).not.toHaveBeenCalled();
  });

  it('defaults to DM-only outside movement and stages each policy', () => {
    render(<SessionRulesTab />);
    const select = screen.getByLabelText('Move sprites outside the table');
    expect(select).toHaveValue('dm_only');
    expect(within(select).getAllByRole('option')).toHaveLength(3);
    fireEvent.change(select, { target: { value: 'all' } });
    expect(useSessionRulesStore.getState().draft.out_of_bounds_movement).toBe('all');
    fireEvent.change(select, { target: { value: 'none' } });
    expect(useSessionRulesStore.getState().draft.out_of_bounds_movement).toBe('none');
  });
});
