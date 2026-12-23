import { useOptionalProtocol } from '@lib/api';
import type { Message, MessageHandler, WebClientProtocol } from '@lib/websocket';
import { createMessage, isChatConfirmation, isChatModerationEvent, MessageType, readChatDelivery } from '@lib/websocket';
import type { ChatHistoryRequestData, ChatModerateData, ChatModerationAction, ChatSubmissionData } from '@lib/websocket/chat.generated';
import { useCallback, useEffect } from 'react';
import { useChatStore } from '../chatStore';
import { chatLengthError } from '../chatText';

const DEFAULT_HISTORY_COUNT = 30;
const MAX_HISTORY_PAGE = 100;

interface ChatBinding {
  references: number;
  messageHandler: MessageHandler;
  confirmationHandler: MessageHandler;
  errorHandler: MessageHandler;
  moderationHandler: MessageHandler;
  unsubscribeConnection?: () => void;
}

const protocolBindings = new WeakMap<WebClientProtocol, ChatBinding>();

function requestHistory(protocol: WebClientProtocol, count = DEFAULT_HISTORY_COUNT, beforeId?: number) {
  protocol.sendMessage(createMessage(MessageType.CHAT_REQUEST, {
    count: Number.isFinite(count) ? Math.max(1, Math.min(Math.trunc(count), MAX_HISTORY_PAGE)) : DEFAULT_HISTORY_COUNT,
    ...(beforeId != null ? { before_id: beforeId } : {}),
  } satisfies ChatHistoryRequestData));
}

function attachProtocol(protocol: WebClientProtocol): () => void {
  const existing = protocolBindings.get(protocol);
  if (existing) {
    existing.references += 1;
    return () => detachProtocol(protocol);
  }

  const sessionId = protocol.getSessionCode();
  const isActiveSession = () => useChatStore.getState().activeSessionId === sessionId;
  const messageHandler: MessageHandler = (message: Message) => {
    if (!isActiveSession()) return;
    const data = readChatDelivery(message);
    if (!data) return;
    if ('messages' in data && data.session_id !== sessionId) return;
    useChatStore.getState().receiveMessages('messages' in data ? data.messages : [data.message],
      { viewerId: protocol.getUserId() });
  };
  const confirmationHandler: MessageHandler = (message: Message) => {
    if (!isActiveSession() || !isChatConfirmation(message)) return;
    const { client_operation_id, chat_message } = message.data;
    if (client_operation_id === chat_message.client_operation_id) {
      useChatStore.getState().receiveMessages([chat_message], { receiptId: client_operation_id });
    }
  };
  const moderationHandler: MessageHandler = (message: Message) => {
    if (!isActiveSession() || !isChatModerationEvent(message)) return;
    useChatStore.getState().receiveMessages([message.data.message], { viewerId: protocol.getUserId() });
  };
  const errorHandler: MessageHandler = (message: Message) => {
    const operationId = message.correlation_id;
    if (!isActiveSession() || !operationId) return;
    useChatStore.getState().failMessage(operationId);
  };

  protocol.registerHandler(MessageType.CHAT, messageHandler);
  protocol.registerHandler(MessageType.CHAT_CONFIRMATION, confirmationHandler);
  protocol.registerHandler(MessageType.CHAT_MODERATION, moderationHandler);
  protocol.registerHandler(MessageType.ERROR, errorHandler);
  if (protocol.isConnected()) requestHistory(protocol);
  const unsubscribeConnection = protocol.onConnectionStateChange?.((state) => {
    if (state === 'connected') requestHistory(protocol);
  });
  protocolBindings.set(protocol, {
    references: 1,
    messageHandler,
    confirmationHandler,
    errorHandler,
    moderationHandler,
    unsubscribeConnection,
  });
  return () => detachProtocol(protocol);
}

function detachProtocol(protocol: WebClientProtocol) {
  const binding = protocolBindings.get(protocol);
  if (!binding) return;
  binding.references -= 1;
  if (binding.references > 0) return;
  binding.unsubscribeConnection?.();
  protocol.unregisterHandler(MessageType.CHAT, binding.messageHandler);
  protocol.unregisterHandler(MessageType.CHAT_CONFIRMATION, binding.confirmationHandler);
  protocol.unregisterHandler(MessageType.CHAT_MODERATION, binding.moderationHandler);
  protocol.unregisterHandler(MessageType.ERROR, binding.errorHandler);
  protocolBindings.delete(protocol);
}

function newOperationId(): string {
  return crypto.randomUUID();
}

export function useChatWebSocket(_url: string, user: string) {
  const protocol = useOptionalProtocol()?.protocol ?? null;
  const sessionId = protocol?.getSessionCode() ?? `detached:${_url}`;

  useEffect(() => {
    useChatStore.getState().setActiveSession(sessionId);
  }, [sessionId]);

  useEffect(() => protocol ? attachProtocol(protocol) : undefined, [protocol]);

  const sendOperation = useCallback((text: string, operationId: string, timestamp: number, optimistic = true) => {
    const trimmed = text.trim();
    if (!trimmed || chatLengthError(trimmed)) return false;
    if (optimistic) {
      useChatStore.getState().addMessage({
        id: operationId,
        localOperationId: operationId,
        client_operation_id: operationId,
        user,
        text: trimmed,
        timestamp,
        deliveryStatus: 'pending',
      });
    }

    if (protocol?.isConnected()) {
      const message = createMessage(MessageType.CHAT, {
        text: trimmed, client_operation_id: operationId, timestamp,
      } satisfies Required<Pick<ChatSubmissionData, 'text' | 'client_operation_id' | 'timestamp'>>);
      message.message_id = operationId;
      if (!protocol.sendMessage(message)) useChatStore.getState().failMessage(operationId);
    } else {
      useChatStore.getState().failMessage(operationId);
    }
    return true;
  }, [protocol, user]);

  const sendMessage = useCallback((text: string) => {
    const operationId = newOperationId();
    return sendOperation(text, operationId, Date.now()) ? operationId : null;
  }, [sendOperation]);

  const retryMessage = useCallback((clientOperationId: string) => {
    const message = useChatStore.getState().messages.find(
      (candidate) => candidate.localOperationId === clientOperationId
    );
    if (!message || message.deliveryStatus !== 'failed') return;
    useChatStore.getState().retryMessage(clientOperationId);
    sendOperation(message.text, clientOperationId, message.timestamp, false);
  }, [sendOperation]);

  const loadOlderMessages = useCallback(() => {
    if (!protocol?.isConnected()) return;
    let oldest: number | undefined;
    for (const { server_cursor } of useChatStore.getState().messages) {
      if (server_cursor !== undefined && (oldest === undefined || server_cursor < oldest)) oldest = server_cursor;
    }
    requestHistory(protocol, MAX_HISTORY_PAGE, oldest);
  }, [protocol]);

  const moderateMessage = useCallback((
    messageId: string,
    action: ChatModerationAction,
    reason?: string,
  ) => {
    if (!protocol?.isConnected()) return;
    protocol.sendMessage(createMessage(MessageType.CHAT_MODERATE, {
      message_id: messageId,
      action,
      ...(reason?.trim() ? { reason: reason.trim() } : {}),
    } satisfies ChatModerateData));
  }, [protocol]);

  return {
    sendMessage,
    retryMessage,
    moderateMessage,
    loadOlderMessages,
    loadAllMessages: loadOlderMessages,
    loadRecentMessages: (count = DEFAULT_HISTORY_COUNT) => {
      if (protocol?.isConnected()) requestHistory(protocol, count);
    },
  };
}
