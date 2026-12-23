import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useChatStore } from '../chatStore';
import { useChatWebSocket } from '../hooks/useChatWebSocket';
import { MessageType } from '@lib/websocket';

// Minimal protocol mock — no real WebSocket needed
const makeProtocol = (connected = false) => ({
  getSessionCode: vi.fn().mockReturnValue('session-a'),
  getUserId: vi.fn().mockReturnValue(2),
  registerHandler: vi.fn(),
  unregisterHandler: vi.fn(),
  onConnectionStateChange: vi.fn(),
  isConnected: vi.fn().mockReturnValue(connected),
  sendMessage: vi.fn().mockReturnValue(true),
});

vi.mock('@lib/api', () => ({
  useOptionalProtocol: vi.fn().mockReturnValue(null),
}));

// Prevent jsdom WebSocket from making real connections
class MockWebSocket {
  readyState = 1; // OPEN
  onmessage: ((e: MessageEvent) => void) | null = null;
  close = vi.fn();
  send = vi.fn();
  url: string;
  constructor(url: string) { this.url = url; }
}
vi.stubGlobal('WebSocket', MockWebSocket);

import { useOptionalProtocol } from '@lib/api';

describe('useChatWebSocket', () => {
  beforeEach(() => {
    vi.mocked(useOptionalProtocol).mockReturnValue(null);
    useChatStore.setState({ activeSessionId: null, messages: [], messagesBySession: {} });
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('sendMessage validation', () => {
    it('does not add a message when text is empty', () => {
      const { result } = renderHook(() => useChatWebSocket('ws://test', 'Alice'));
      act(() => { result.current.sendMessage(''); });
      expect(useChatStore.getState().messages).toHaveLength(0);
    });

    it('does not add a message when text exceeds 500 chars', () => {
      const { result } = renderHook(() => useChatWebSocket('ws://test', 'Alice'));
      act(() => { result.current.sendMessage('x'.repeat(501)); });
      expect(useChatStore.getState().messages).toHaveLength(0);
    });

    it('sends exactly 500 Unicode code points and keeps the excess out of the send queue', () => {
      const protocol = makeProtocol(true);
      vi.mocked(useOptionalProtocol).mockReturnValue({ protocol } as unknown as ReturnType<typeof useOptionalProtocol>);
      const { result } = renderHook(() => useChatWebSocket('ws://test', 'Alice'));
      protocol.sendMessage.mockClear();
      const text = '🌍'.repeat(500);
      act(() => {
        expect(result.current.sendMessage(text + 'x')).toBeNull();
        result.current.sendMessage(text);
      });
      expect(protocol.sendMessage).toHaveBeenCalledTimes(1);
      expect(protocol.sendMessage.mock.calls[0][0].data.text).toBe(text);
      expect(useChatStore.getState().messages).toHaveLength(1);
    });

    it('marks a message failed when no authenticated protocol is available', () => {
      const { result } = renderHook(() => useChatWebSocket('ws://test', 'Alice'));
      act(() => { result.current.sendMessage('Hello!'); });
      const msgs = useChatStore.getState().messages;
      expect(msgs).toHaveLength(1);
      expect(msgs[0].text).toBe('Hello!');
      expect(msgs[0].user).toBe('Alice');
      expect(msgs[0].deliveryStatus).toBe('failed');
    });

    it('sends via protocol when connected', () => {
      const protocol = makeProtocol(true);
      vi.mocked(useOptionalProtocol).mockReturnValue({ protocol } as unknown as ReturnType<typeof useOptionalProtocol>);
      const { result } = renderHook(() => useChatWebSocket('ws://test', 'Bob'));
      expect(protocol.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
        type: MessageType.CHAT_REQUEST,
        data: { count: 30 },
      }));
      act(() => { result.current.sendMessage('Hey'); });
      expect(protocol.sendMessage).toHaveBeenCalledTimes(2);
      expect(protocol.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({
        type: MessageType.CHAT,
        data: { text: 'Hey', client_operation_id: expect.any(String), timestamp: expect.any(Number) },
      }));
      expect(useChatStore.getState().messages[0].text).toBe('Hey');
    });

    it('makes a connected send refused by the transport available for retry', () => {
      const protocol = makeProtocol(true);
      vi.mocked(useOptionalProtocol).mockReturnValue({ protocol } as unknown as ReturnType<typeof useOptionalProtocol>);
      const { result } = renderHook(() => useChatWebSocket('ws://test', 'Bob'));
      protocol.sendMessage.mockReturnValueOnce(false);
      act(() => { result.current.sendMessage('Retry me'); });
      const [row] = useChatStore.getState().messages;
      expect(row.deliveryStatus).toBe('failed');
      act(() => result.current.retryMessage(row.id));
      expect(protocol.sendMessage.mock.lastCall?.[0].message_id).toBe(row.id);
      expect(useChatStore.getState().messages[0].deliveryStatus).toBe('pending');
    });

    it('uses one valid operation ID in chat data and retains it across retry', () => {
      const protocol = makeProtocol(false);
      vi.mocked(useOptionalProtocol).mockReturnValue({ protocol } as unknown as ReturnType<typeof useOptionalProtocol>);
      const { result } = renderHook(() => useChatWebSocket('ws://test', 'Bob'));

      let operationId: string | null = null;
      act(() => { operationId = result.current.sendMessage('Stable result'); });
      expect(operationId).toMatch(/^[A-Za-z0-9._-]{1,64}$/);
      expect(useChatStore.getState().messages[0].deliveryStatus).toBe('failed');

      protocol.isConnected.mockReturnValue(true);
      act(() => { result.current.retryMessage(operationId!); });

      const sent = protocol.sendMessage.mock.calls[0][0];
      expect(sent).toMatchObject({
        type: MessageType.CHAT,
        message_id: operationId,
        data: {
          client_operation_id: operationId, text: 'Stable result', timestamp: useChatStore.getState().messages[0].timestamp,
        },
      });
      expect(useChatStore.getState().messages[0].deliveryStatus).toBe('pending');
    });

    it('marks the matching optimistic message failed when the server rejects it', () => {
      const protocol = makeProtocol(true);
      vi.mocked(useOptionalProtocol).mockReturnValue({ protocol } as unknown as ReturnType<typeof useOptionalProtocol>);
      const { result } = renderHook(() => useChatWebSocket('ws://test', 'Bob'));
      let operationId: string | null = null;
      act(() => { operationId = result.current.sendMessage('Rejected'); });
      const errorHandler = protocol.registerHandler.mock.calls.find(
        ([type]) => type === MessageType.ERROR,
      )![1];

      act(() => errorHandler({
        type: MessageType.ERROR,
        data: { error: 'Rejected' },
        correlation_id: operationId!,
        version: '0.1',
        priority: 5,
      }));

      expect(useChatStore.getState().messages[0].deliveryStatus).toBe('failed');
    });

    it('loads chat history from protocol messages', () => {
      const protocol = makeProtocol(true);
      vi.mocked(useOptionalProtocol).mockReturnValue({ protocol } as unknown as ReturnType<typeof useOptionalProtocol>);
      renderHook(() => useChatWebSocket('ws://test', 'Bob'));
      const handler = protocol.registerHandler.mock.calls[0][1];

      act(() => {
        handler({
          type: MessageType.CHAT,
          data: {
            messages: [
              { id: '1', user: 'Alice', user_id: 1, client_operation_id: 'a', server_cursor: 1,
                channel: 'public', text: 'Old message', timestamp: 1 },
              { id: '2', user: 'Bob', user_id: 2, client_operation_id: 'b', server_cursor: 2,
                channel: 'public', text: 'Recent message', timestamp: 2 },
            ],
            count: 2, requested_count: 30, next_cursor: null, session_id: 'session-a',
          },
          version: '0.1',
          priority: 5,
        });
      });

      expect(useChatStore.getState().messages.map((m) => m.text)).toEqual([
        'Old message',
        'Recent message',
      ]);
    });

    it('adds a persisted typed roll received through public chat', () => {
      const protocol = makeProtocol(true);
      vi.mocked(useOptionalProtocol).mockReturnValue({ protocol } as unknown as ReturnType<typeof useOptionalProtocol>);
      renderHook(() => useChatWebSocket('ws://test', 'Bob'));
      const handler = protocol.registerHandler.mock.calls[0][1];

      act(() => {
        handler({
          type: MessageType.CHAT,
          data: {
            message: {
              id: 'roll-chat-1',
              client_operation_id: 'system.roll.1', server_cursor: 2, user_id: 7,
              user: 'System',
              text: 'Thorin — attack: 18',
              timestamp: 1,
              channel: 'public',
              kind: 'system',
              system_event: {
                schemaVersion: 1,
                type: 'character_roll',
                actor: { user_id: 7, username: 'Bob' },
                payload: {
                  character_id: 'char-1', character_name: 'Thorin', user_id: 7,
                  roll_type: 'attack', skill: 'melee', modifier: 5,
                  die_roll: 13, total: 18, advantage: false, disadvantage: false,
                  description: 'attack: 18',
                },
              },
            },
          },
          version: '0.1',
          priority: 5,
        });
      });

      expect(useChatStore.getState().messages).toEqual([
        expect.objectContaining({
          id: 'roll-chat-1',
          kind: 'system',
          deliveryStatus: 'sent',
        }),
      ]);
    });

    it('requests chat history when protocol connects after mount', () => {
      const unsubscribe = vi.fn();
      const protocol = makeProtocol(false);
      protocol.onConnectionStateChange.mockReturnValue(unsubscribe);
      vi.mocked(useOptionalProtocol).mockReturnValue({ protocol } as unknown as ReturnType<typeof useOptionalProtocol>);

      const { unmount } = renderHook(() => useChatWebSocket('ws://test', 'Bob'));

      expect(protocol.sendMessage).not.toHaveBeenCalled();
      protocol.isConnected.mockReturnValue(true);
      const listener = protocol.onConnectionStateChange.mock.calls[0][0];

      act(() => {
        listener('connected');
      });

      expect(protocol.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
        type: MessageType.CHAT_REQUEST,
        data: { count: 30 },
      }));

      unmount();
      expect(unsubscribe).toHaveBeenCalled();
    });

    it.each([[3.7, 3], [NaN, 30], [Infinity, 30], [-1, 1], [300, 100]])(
      'normalizes a requested page size of %s to %s', (input, count) => {
        const protocol = makeProtocol(true);
        vi.mocked(useOptionalProtocol).mockReturnValue({ protocol } as unknown as ReturnType<typeof useOptionalProtocol>);
        const { result } = renderHook(() => useChatWebSocket('ws://test', 'Bob'));
        act(() => result.current.loadRecentMessages(input));
        expect(protocol.sendMessage.mock.lastCall?.[0].data).toEqual({ count });
      }
    );

    it('loads one bounded older history page', () => {
      const protocol = makeProtocol(true);
      vi.mocked(useOptionalProtocol).mockReturnValue({ protocol } as unknown as ReturnType<typeof useOptionalProtocol>);
      const { result } = renderHook(() => useChatWebSocket('ws://test', 'Bob'));
      protocol.sendMessage.mockClear();

      act(() => { result.current.loadAllMessages(); });

      expect(protocol.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
        type: MessageType.CHAT_REQUEST,
        data: { count: 100 },
      }));
    });

    it('reconciles an optimistic message from server confirmation', () => {
      const protocol = makeProtocol(true);
      vi.mocked(useOptionalProtocol).mockReturnValue({ protocol } as unknown as ReturnType<typeof useOptionalProtocol>);
      const { result } = renderHook(() => useChatWebSocket('ws://test', 'Bob'));
      act(() => { result.current.sendMessage('Hello'); });
      const operationId = useChatStore.getState().messages[0].client_operation_id!;
      const confirmationHandler = protocol.registerHandler.mock.calls.find(
        ([type]) => type === MessageType.CHAT_CONFIRMATION
      )![1];

      const row = { id: 'server-1', client_operation_id: operationId, user: 'Bob', user_id: 2,
        channel: 'public', server_cursor: 42, text: 'Hello', timestamp: 1 };
      const receipt = { client_operation_id: operationId, persisted: true, message: 'Saved', chat_message: row };
      const receive = (data: typeof receipt) => confirmationHandler({ type: MessageType.CHAT_CONFIRMATION, data });
      act(() => {
        receive({ ...receipt, persisted: false });
        receive({ ...receipt, chat_message: { ...row, client_operation_id: 'other' } });
      });
      expect(useChatStore.getState().messages[0].deliveryStatus).toBe('pending');
      act(() => receive(receipt));

      expect(useChatStore.getState().messages).toEqual([
        expect.objectContaining({ id: 'server-1', deliveryStatus: 'sent' }),
      ]);
    });

    it('ignores incomplete rows, inconsistent pages, and deliveries belonging to another session', () => {
      const protocol = makeProtocol(true);
      vi.mocked(useOptionalProtocol).mockReturnValue({ protocol } as unknown as ReturnType<typeof useOptionalProtocol>);
      renderHook(() => useChatWebSocket('ws://test', 'Bob'));
      const handler = protocol.registerHandler.mock.calls.find(([type]) => type === MessageType.CHAT)![1];
      const row = { id: '1', user: 'Bob', user_id: 2, client_operation_id: 'op', server_cursor: 2,
        channel: 'public', text: 'Saved', timestamp: 1 };
      const page = { messages: [row], session_id: 'session-a', requested_count: 1, count: 1, next_cursor: null };
      const receive = (data: object) => handler({ type: MessageType.CHAT, data });
      act(() => {
        receive({ message: { id: 'op', text: 'A send intent' } });
        receive({ ...page, count: 0 });
        receive({ ...page, session_id: 'session-b' });
        receive({ ...page, messages: [{ ...row, timestamp: '1' }] });
      });
      expect(useChatStore.getState().messages).toEqual([]);
      act(() => {
        useChatStore.getState().setActiveSession('session-b');
        receive({ message: row });
        receive(page);
      });
      expect(useChatStore.getState().messages).toEqual([]);
    });

    it('sends a moderation request and replaces a row only with a matching server event', () => {
      const protocol = makeProtocol(true);
      vi.mocked(useOptionalProtocol).mockReturnValue({ protocol } as unknown as ReturnType<typeof useOptionalProtocol>);
      const { result } = renderHook(() => useChatWebSocket('ws://test', 'Bob'));
      const row = { id: 'server-1', client_operation_id: 'op', server_cursor: 1, user: 'Former player',
        user_id: null, text: 'original', timestamp: 1, channel: 'public' as const };
      act(() => {
        useChatStore.getState().addMessage(row);
        result.current.moderateMessage(row.id, 'delete', '  Duplicate  ');
      });
      expect(protocol.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
        type: MessageType.CHAT_MODERATE, data: { message_id: row.id, action: 'delete', reason: 'Duplicate' },
      }));

      const handler = protocol.registerHandler.mock.calls.find(([type]) => type === MessageType.CHAT_MODERATION)![1];
      const deleted = { ...row, text: '[message deleted]', deleted: true, deleted_by_user_id: null };
      const event = { type: MessageType.CHAT_MODERATION, data: { action: 'delete', message: deleted } };
      act(() => handler({ ...event, data: { action: 'redact', message: deleted } }));
      expect(useChatStore.getState().messages).toEqual([row]);
      act(() => handler(event));
      expect(useChatStore.getState().messages).toEqual([{ ...deleted, deliveryStatus: 'sent' }]);
    });

    it('shares one transport binding between simultaneous chat surfaces', () => {
      const protocol = makeProtocol(true);
      vi.mocked(useOptionalProtocol).mockReturnValue({ protocol } as unknown as ReturnType<typeof useOptionalProtocol>);
      const first = renderHook(() => useChatWebSocket('ws://test', 'Bob'));
      const second = renderHook(() => useChatWebSocket('ws://test', 'Bob'));

      expect(protocol.registerHandler).toHaveBeenCalledTimes(4);
      expect(protocol.sendMessage).toHaveBeenCalledTimes(1);
      first.unmount();
      expect(protocol.unregisterHandler).not.toHaveBeenCalled();
      second.unmount();
      expect(protocol.unregisterHandler).toHaveBeenCalledTimes(4);
    });
  });

});
