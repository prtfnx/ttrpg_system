import { emitProtocolEvent } from '@lib/websocket/protocolEvents';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CombatHpReview } from '../CombatHpReview';

const protocol = vi.hoisted(() => ({
  getUserId: vi.fn(() => 7),
  requestCombatHpReview: vi.fn(() => 'review-1'),
  saveCombatHp: vi.fn(() => 'save-1'),
}));

vi.mock('@lib/api', () => ({
  useOptionalProtocol: () => ({ protocol, isConnected: true }),
}));

describe('CombatHpReview', () => {
  beforeEach(() => vi.clearAllMocks());

  it('saves the explicitly reviewed version and waits for the original outcome', async () => {
    const user = userEvent.setup();
    render(<CombatHpReview characterId="hero" ownerId={7} />);
    await user.click(screen.getByRole('button', { name: 'Review combat HP' }));
    expect(protocol.requestCombatHpReview).toHaveBeenCalledWith('hero');

    const review = { success: true, combat_hp_review: { encounter_id: 'encounter', hp: 0, current_hp: 20, version: 2 } };
    act(() => emitProtocolEvent('character-combat-hp-response', { requestId: 'another-review', data: review }));
    expect(screen.queryByRole('button', { name: 'Save combat HP' })).toBeNull();
    act(() => emitProtocolEvent('character-combat-hp-response', { requestId: 'review-1', data: review }));
    expect(screen.getByText(/Final combat HP 0/)).toBeInTheDocument();
    expect(protocol.saveCombatHp).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Save combat HP' }));
    expect(protocol.saveCombatHp).toHaveBeenCalledWith('hero', 'encounter', 2);
    act(() => emitProtocolEvent('character-combat-hp-response', { requestId: 'save-1', data: { outcome: 'unknown' } }));
    expect(screen.getByRole('button', { name: 'Save combat HP' })).toBeDisabled();
    act(() => emitProtocolEvent('character-combat-hp-response', { requestId: 'save-1', data: { success: true } }));
    expect(screen.getByRole('status')).toHaveTextContent('Combat HP saved.');
  });

  it('shows the control only for the character owner', () => {
    render(<CombatHpReview characterId="hero" ownerId={9} />);
    expect(screen.queryByRole('button')).toBeNull();
  });
});
