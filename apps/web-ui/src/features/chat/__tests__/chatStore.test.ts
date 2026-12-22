import { beforeEach, describe, expect, it } from 'vitest';
import type { ChatMessage } from '../chatStore';
import { useChatStore } from '../chatStore';

const makeMsg = (overrides?: Partial<ChatMessage>): ChatMessage => ({
  id: '1',
  user: 'Alice',
  text: 'Hello',
  timestamp: 1000,
  ...overrides,
});

describe('chatStore', () => {
  beforeEach(() => {
    useChatStore.setState({ activeSessionId: null, messages: [], messagesBySession: {} });
    useChatStore.getState().setActiveSession('session-a');
  });

  it('starts with no messages', () => {
    expect(useChatStore.getState().messages).toHaveLength(0);
  });

  it('addMessage appends to the list', () => {
    useChatStore.getState().addMessage(makeMsg({ id: '1', text: 'Hi' }));
    expect(useChatStore.getState().messages).toHaveLength(1);
    expect(useChatStore.getState().messages[0].text).toBe('Hi');
  });

  it('addMessage preserves existing messages', () => {
    useChatStore.getState().addMessage(makeMsg({ id: '1' }));
    useChatStore.getState().addMessage(makeMsg({ id: '2', text: 'Second' }));
    expect(useChatStore.getState().messages).toHaveLength(2);
  });

  it('setMessages replaces all messages', () => {
    useChatStore.getState().addMessage(makeMsg({ id: '1' }));
    useChatStore.getState().setMessages([makeMsg({ id: '99', text: 'Only' })]);
    const msgs = useChatStore.getState().messages;
    expect(msgs).toHaveLength(1);
    expect(msgs[0].id).toBe('99');
  });

  it('clearMessages empties the list', () => {
    useChatStore.getState().addMessage(makeMsg());
    useChatStore.getState().clearMessages();
    expect(useChatStore.getState().messages).toHaveLength(0);
  });

  it('setMessages with empty array clears messages', () => {
    useChatStore.getState().addMessage(makeMsg());
    useChatStore.getState().setMessages([]);
    expect(useChatStore.getState().messages).toHaveLength(0);
  });

  it('keeps messages isolated when the active session changes', () => {
    useChatStore.getState().addMessage(makeMsg({ id: 'a', text: 'Session A' }));
    useChatStore.getState().setActiveSession('session-b');
    expect(useChatStore.getState().messages).toEqual([]);

    useChatStore.getState().addMessage(makeMsg({ id: 'b', text: 'Session B' }));
    useChatStore.getState().setActiveSession('session-a');
    expect(useChatStore.getState().messages.map((message) => message.id)).toEqual(['a']);
  });

  it('settles a local send once across peer delivery, history, confirmation, and delayed rejection', () => {
    useChatStore.getState().addMessage(makeMsg({
      id: 'operation-1',
      localOperationId: 'operation-1',
      client_operation_id: 'operation-1',
      deliveryStatus: 'pending',
    }));

    const store = useChatStore.getState();
    const row = { id: 'server-1', client_operation_id: 'operation-1', server_cursor: 1,
      channel: 'public' as const, user_id: 2, user: 'Alice', text: 'Hello', timestamp: 1000 };
    const peer = { ...row, id: 'peer', user_id: 3, server_cursor: 2 };
    store.receiveMessages([peer], { viewerId: 2 });
    expect(useChatStore.getState().messages[0].deliveryStatus).toBe('pending');
    store.receiveMessages([row], { viewerId: 2 });
    store.receiveMessages([row], { receiptId: 'operation-1' });
    store.failMessage('operation-1');
    expect(useChatStore.getState().messages).toEqual([
      { ...peer, deliveryStatus: 'sent' },
      { ...row, localOperationId: 'operation-1', deliveryStatus: 'sent' },
    ]);
  });

  it('preserves redactions and deletions when earlier history and receipts arrive late', () => {
    const store = useChatStore.getState();
    const row = { id: 'id', client_operation_id: 'op', server_cursor: 1, user_id: null, user: 'Unknown',
      channel: 'public' as const, text: 'Original', timestamp: 1 };
    const redacted = { ...row, text: '[message redacted]', redacted: true as const };
    const deleted = { ...row, text: '[message deleted]', deleted: true as const };
    store.receiveMessages([redacted], { viewerId: null });
    store.receiveMessages([row], { receiptId: 'op' });
    expect(useChatStore.getState().messages[0].text).toBe(redacted.text);
    store.receiveMessages([deleted], { viewerId: null });
    store.receiveMessages([redacted, row], { viewerId: null });
    expect(useChatStore.getState().messages).toEqual([{ ...deleted, deliveryStatus: 'sent' }]);
  });
});
