import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCombatMessage } from '@lib/websocket/combatMessages';
import { MessageType, type MessageHandler } from '@lib/websocket/message';
import { AIControlPanel } from '../AIControlPanel';

const mockSendMessage = vi.fn();
const mockProtocol = {
  sendMessage: mockSendMessage,
  registerHandler: vi.fn<(type: string, handler: MessageHandler) => void>(),
  unregisterHandler: vi.fn(),
};

vi.mock('../../stores/combatStore', () => ({
  useCombatStore: vi.fn(),
}));

vi.mock('@lib/api', () => ({
  useOptionalProtocol: vi.fn(() => ({ protocol: mockProtocol })),
}));

vi.mock('@lib/websocket', () => ({
  createMessage: vi.fn((type: string, data: unknown) => ({ type, data })),
  MessageType: { COMBAT_COMMAND: 'combat_command', AI_ACTION: 'AI_ACTION' },
}));

vi.mock('../AIControlPanel.module.css', () => ({
  default: { panel: 'panel', title: 'title', row: 'row', name: 'name', select: 'select', toggle: 'toggle', actBtn: 'actBtn' }
}));

import { useCombatStore } from '../../stores/combatStore';

const npc1 = {
  combatant_id: 'npc-1', name: 'Goblin',
  is_npc: true, is_defeated: false,
  hp: 10, conditions: [],
  ai_behavior: 'aggressive', ai_enabled: true,
};

const mockStore = (combat: { combatants: object[]; state_version?: number } | null) => {
  (useCombatStore as unknown as ReturnType<typeof vi.fn>).mockImplementation((selector: (s: unknown) => unknown) =>
    selector({ combat: combat ? { combat_id: 'encounter', ...combat } : null })
  );
};

beforeEach(() => {
  vi.clearAllMocks();
  mockStore(null);
});

describe('AIControlPanel', () => {
  it('returns null when no combat', () => {
    const { container } = render(<AIControlPanel />);
    expect(container.firstChild).toBeNull();
  });

  it('returns null when no NPCs', () => {
    mockStore({ combatants: [{ ...npc1, is_npc: false }] });
    const { container } = render(<AIControlPanel />);
    expect(container.firstChild).toBeNull();
  });

  it('returns null when all NPCs are defeated', () => {
    mockStore({ combatants: [{ ...npc1, is_defeated: true }] });
    const { container } = render(<AIControlPanel />);
    expect(container.firstChild).toBeNull();
  });

  it('renders NPC name and controls', () => {
    mockStore({ combatants: [npc1] });
    render(<AIControlPanel />);
    expect(screen.getByText('Goblin')).toBeTruthy();
    expect(screen.getByRole('combobox')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Suggest action for Goblin' })).toBeEnabled();
    expect(screen.queryByRole('checkbox', { name: 'Auto' })).not.toBeInTheDocument();
  });

  it('changes AI behavior through a canonical DM override', () => {
    mockStore({ combatants: [npc1] });
    render(<AIControlPanel />);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'defensive' } });
    expect(mockSendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'combat_command',
      data: expect.objectContaining({
        commands: [expect.objectContaining({
          actor_id: 'npc-1',
          override_type: 'configure_ai',
          ai_behavior: 'defensive',
        })],
      }),
    }));
  });

  it('shows the latest matching suggestion and clears it when combat advances', async () => {
    mockStore({ combatants: [npc1], state_version: 1 });
    const { rerender } = render(<AIControlPanel />);
    const button = screen.getByRole('button', { name: 'Suggest action for Goblin' });
    fireEvent.click(button);
    const first = mockSendMessage.mock.calls[0][0];
    fireEvent.click(button);
    const latest = mockSendMessage.mock.calls[1][0];
    expect(mockSendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: MessageType.AI_ACTION,
      data: { combatant_id: 'npc-1' },
    }));
    const response = createCombatMessage(MessageType.AI_SUGGESTION, {
      combatant_id: 'npc-1',
      decision: { action_type: 'attack', target_id: 'hero', move_to: null, reasoning: 'Attack the fighter' },
    });
    const handler = mockProtocol.registerHandler.mock.calls[0][1];
    await act(async () => { await handler({ ...response, causation_id: first.message_id }); });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();

    await act(async () => { await handler({ ...response, causation_id: latest.message_id }); });
    expect(screen.getByRole('status')).toHaveTextContent('Goblin — Attack the fighter');

    mockStore({ combatants: [npc1], state_version: 2 });
    rerender(<AIControlPanel />);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(mockProtocol.unregisterHandler).toHaveBeenCalledWith(MessageType.AI_SUGGESTION, handler);
  });
});
