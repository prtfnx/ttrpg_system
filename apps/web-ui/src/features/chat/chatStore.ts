import { create } from 'zustand';
import type { CharacterRollSystemEvent, PersistedChatRow } from '@lib/websocket/chat.generated';

export type { CharacterRollSystemEvent };

export interface ChatMessage {
  id: string;
  client_operation_id?: string;
  server_cursor?: number;
  user: string;
  user_id?: number | null;
  text: string;
  timestamp: number;
  tooltip?: string;
  channel?: 'public' | 'whisper';
  recipient_user_id?: number;
  redacted?: boolean;
  redacted_at?: string;
  redacted_by_user_id?: number | null;
  deleted?: boolean;
  deleted_at?: string;
  deleted_by_user_id?: number | null;
  moderation_reason?: string;
  kind?: 'system';
  system_event?: CharacterRollSystemEvent;
  deliveryStatus?: 'pending' | 'sent' | 'failed';
  localOperationId?: string;
}

interface ChatState {
  activeSessionId: string | null;
  messagesBySession: Record<string, ChatMessage[]>;
  messages: ChatMessage[];
  setActiveSession: (sessionId: string) => void;
  addMessage: (msg: ChatMessage) => void;
  setMessages: (msgs: ChatMessage[]) => void;
  receiveMessages: (rows: PersistedChatRow[], source: { viewerId: number | null } | { receiptId: string }) => void;
  failMessage: (clientOperationId: string) => void;
  retryMessage: (clientOperationId: string) => void;
  clearMessages: () => void;
}

function updateLocalDelivery(state: ChatState, id: string, from: 'pending' | 'failed', to: 'pending' | 'failed') {
  if (!state.activeSessionId) return state;
  const index = state.messages.findIndex(row => row.localOperationId === id && row.deliveryStatus === from);
  if (index < 0) return state;
  const messages = [...state.messages];
  messages[index] = { ...messages[index], deliveryStatus: to };
  return { messages, messagesBySession: { ...state.messagesBySession, [state.activeSessionId]: messages } };
}

export const useChatStore = create<ChatState>((set) => ({
  activeSessionId: null,
  messagesBySession: {},
  messages: [],
  setActiveSession: (sessionId) => set((state) => ({
    activeSessionId: sessionId,
    messages: state.messagesBySession[sessionId] ?? [],
  })),
  addMessage: (msg) => set((state) => {
    if (!state.activeSessionId) return state;
    const existingIndex = state.messages.findIndex((message) => message.id === msg.id);
    const messages = existingIndex >= 0
      ? state.messages.map((message, index) => index === existingIndex ? msg : message)
      : [...state.messages, msg];
    return {
      messages,
      messagesBySession: { ...state.messagesBySession, [state.activeSessionId]: messages },
    };
  }),
  setMessages: (msgs) => set((state) => {
    if (!state.activeSessionId) return state;
    return {
      messages: msgs,
      messagesBySession: { ...state.messagesBySession, [state.activeSessionId]: msgs },
    };
  }),
  receiveMessages: (rows, source) => set((state) => {
    if (!state.activeSessionId || !rows.length) return state;
    const byId = new Map(state.messages.map(row => [row.id, row]));
    for (const row of rows) {
      const existing = byId.get(row.id);
      const operationId = row.client_operation_id;
      const owned = 'receiptId' in source ? source.receiptId === operationId
        : source.viewerId != null && source.viewerId === row.user_id;
      const pending = owned ? byId.get(operationId) : undefined;
      const replacesLocal = pending?.localOperationId === operationId && pending.deliveryStatus !== 'sent';
      if (replacesLocal) byId.delete(operationId);
      // A history snapshot or delayed receipt can predate a moderation broadcast.
      const newerModeration = existing?.deleted && !row.deleted
        || existing?.redacted && !row.deleted && !row.redacted;
      const settled = newerModeration ? existing : row;
      const localOperationId = replacesLocal ? operationId : existing?.localOperationId;
      byId.set(row.id, { ...settled, deliveryStatus: 'sent', ...(localOperationId && { localOperationId }) });
    }
    const messages = [...byId.values()].sort((a, b) => a.timestamp - b.timestamp);
    return {
      messages,
      messagesBySession: { ...state.messagesBySession, [state.activeSessionId]: messages },
    };
  }),
  failMessage: (id) => set(state => updateLocalDelivery(state, id, 'pending', 'failed')),
  retryMessage: (id) => set(state => updateLocalDelivery(state, id, 'failed', 'pending')),
  clearMessages: () => set((state) => {
    if (!state.activeSessionId) return { messages: [], messagesBySession: {} };
    return {
      messages: [],
      messagesBySession: { ...state.messagesBySession, [state.activeSessionId]: [] },
    };
  }),
}));
