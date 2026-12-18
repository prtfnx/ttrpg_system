import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { decodeCombatState } from '../../services/combatStateAdapter';
import { useCombatStore } from '../../stores/combatStore';
import { CombatLog } from '../CombatLog';

const withLog = (entries: object[]) => useCombatStore.getState().setCombat(decodeCombatState({
  combat_id: 'encounter', table_id: 'table', round_number: 3, current_turn_index: 0,
  combatants: [
    { combatant_id: 'caster', entity_id: 'caster-token', name: 'Ada' },
    { combatant_id: 'ally', entity_id: 'ally-token', name: 'Borin' },
    { combatant_id: 'enemy', entity_id: 'enemy-token', name: 'Cal' },
  ],
  action_log: entries,
}));

beforeEach(() => {
  useCombatStore.setState({ combat: null });
});

describe('CombatLog', () => {
  it('shows empty message when no combat', () => {
    render(<CombatLog />);
    expect(screen.getByText(/no actions yet/i)).toBeTruthy();
  });

  it('shows empty message when combat has no log entries', () => {
    withLog([]);
    render(<CombatLog />);
    expect(screen.getByText(/no actions yet/i)).toBeTruthy();
  });

  it('shows canonical spell and attack entries with the latest action first', () => {
    withLog([
      { action_id: 'attack', actor_id: 'ally', action_type: 'attack', target_ids: ['enemy'],
        round_number: 2, damage_dealt: 8, healing_done: 0, outcome: 'hit' },
      { action_id: 'cast', actor_id: 'caster', action_type: 'spell', target_ids: ['caster', 'ally'],
        round_number: 3, damage_dealt: 0, healing_done: 5, outcome: 'Mend' },
    ]);
    render(<CombatLog />);

    expect(screen.getByText('R3')).toBeVisible();
    expect(screen.getByText('Ada')).toBeVisible();
    expect(screen.getByText('Borin')).toBeVisible();
    expect(screen.getByText('→ Ada, Borin')).toBeVisible();
    expect(screen.getByText('→ Cal')).toBeVisible();
    expect(screen.getByText('-8 dmg')).toBeVisible();
    expect(screen.getByText('+5 HP')).toBeVisible();
    expect(screen.queryByText('+0 HP')).toBeNull();
    expect(screen.getAllByText(/^(Mend|hit)$/).map(element => element.textContent)).toEqual(['Mend', 'hit']);
  });

  it('renders projected history without fabricating hidden healing totals or showing unknown IDs', () => {
    withLog([{ action_id: 'cast', actor_id: 'removed-caster', action_type: 'spell',
      target_ids: ['ally', 'removed-npc'], outcome: 'Mend' }]);
    render(<CombatLog />);

    expect(screen.getByText('Mend')).toBeVisible();
    expect(screen.getByText('→ Borin')).toBeVisible();
    expect(screen.queryByText(/removed-/)).toBeNull();
    expect(screen.queryByText(/HP/)).toBeNull();
  });
});
