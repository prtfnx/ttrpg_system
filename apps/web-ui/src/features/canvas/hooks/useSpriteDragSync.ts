import { useGameStore } from '@/store';
import { onWasmEvent, type WasmEventMap } from '@lib/wasm/wasmEvents';
import { createMessage, MessageType, type Message } from '@lib/websocket/message';
import { useEffect, useRef } from 'react';

const THROTTLE_MS = 50;
const PREVIEW_LIFETIME_MS = 1500;

type Operation = WasmEventMap['wasm-sprite-operation']['operation'];
type PreviewMessage = typeof MessageType.SPRITE_DRAG_PREVIEW
  | typeof MessageType.SPRITE_RESIZE_PREVIEW | typeof MessageType.SPRITE_ROTATE_PREVIEW;

interface PendingPreview {
  tableId: string;
  spriteId: string;
  message: Message;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
}

export function useSpriteDragSync(sendMessage: (message: Message) => void) {
  const sequence = useRef(0);

  useEffect(() => {
    const pending = new Map<Operation, PendingPreview>();
    const clearPending = () => {
      for (const sample of pending.values()) clearTimeout(sample.timer);
      pending.clear();
    };

    function enqueue(operation: Operation, type: PreviewMessage, tableId: string, spriteId: string, fields: Record<string, number>) {
      if (!tableId || tableId !== useGameStore.getState().activeTableId
        || !spriteId || !Object.values(fields).every(Number.isFinite)) return;
      const expiresAt = Date.now() + PREVIEW_LIFETIME_MS;
      const message = createMessage(type, {
        ...fields, id: spriteId, table_id: tableId, expires_at: expiresAt, sequence: ++sequence.current,
      });
      const timer = pending.get(operation)?.timer ?? setTimeout(() => {
        const sample = pending.get(operation);
        pending.delete(operation);
        if (sample && sample.expiresAt > Date.now() && sample.tableId === useGameStore.getState().activeTableId) {
          sendMessage(sample.message);
        }
      }, THROTTLE_MS);
      pending.set(operation, { spriteId, tableId, message, expiresAt, timer });
    }

    const cleanups = [
      useGameStore.subscribe((state, previous) => {
        if (state.activeTableId !== previous.activeTableId) clearPending();
      }),
      onWasmEvent('sprite-drag-preview', ({ tableId, spriteId, x, y }) =>
        enqueue('move', MessageType.SPRITE_DRAG_PREVIEW, tableId, spriteId, { x, y })),
      onWasmEvent('sprite-resize-preview', ({ tableId, spriteId, width, height }) =>
        enqueue('resize', MessageType.SPRITE_RESIZE_PREVIEW, tableId, spriteId, { width, height })),
      onWasmEvent('sprite-rotate-preview', ({ tableId, spriteId, rotation }) =>
        enqueue('rotate', MessageType.SPRITE_ROTATE_PREVIEW, tableId, spriteId, { rotation })),
      onWasmEvent('wasm-sprite-operation', ({ operation, spriteId }) => {
        const sample = pending.get(operation);
        if (sample?.spriteId !== spriteId || sample.tableId !== useGameStore.getState().activeTableId) return;
        clearTimeout(sample.timer);
        pending.delete(operation);
      }),
    ];

    return () => {
      cleanups.forEach(cleanup => cleanup());
      clearPending();
    };
  }, [sendMessage]);
}
