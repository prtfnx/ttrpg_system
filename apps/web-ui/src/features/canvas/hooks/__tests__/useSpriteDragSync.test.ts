import { renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MessageType } from '@lib/websocket/message';
import { useSpriteDragSync } from '../useSpriteDragSync';

const { store, listeners } = vi.hoisted(() => {
  const store = { activeTableId: 't1' as string | null };
  return { store, listeners: new Set<(state: typeof store, previous: typeof store) => void>() };
});
vi.mock('@/store', () => ({ useGameStore: {
  getState: () => store,
  subscribe: (listener: (state: typeof store, previous: typeof store) => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
} }));
afterEach(() => { vi.useRealTimers(); store.activeTableId = 't1'; listeners.clear(); });

function event(type: string, detail: object) {
  window.dispatchEvent(new CustomEvent(type, { detail: { tableId: store.activeTableId, ...detail } }));
}

function switchTable(tableId: string) {
  const previous = { ...store };
  store.activeTableId = tableId;
  for (const listener of listeners) listener(store, previous);
}

it('never stamps an older sample with a newly active table', () => {
  vi.useFakeTimers();
  const send = vi.fn(); const hook = renderHook(() => useSpriteDragSync(send));
  event('sprite-drag-preview', { spriteId: 'one', x: 10, y: 20 });
  switchTable('t2');
  vi.advanceTimersByTime(50);
  expect(send).not.toHaveBeenCalled();
  hook.unmount();
});

it('does not revive a sample if the user switches away and back before the flush', () => {
  vi.useFakeTimers();
  const send = vi.fn();
  const hook = renderHook(() => useSpriteDragSync(send));
  event('sprite-drag-preview', { spriteId: 'one', x: 10, y: 20 });
  switchTable('t2');
  switchTable('t1');
  vi.advanceTimersByTime(50);
  expect(send).not.toHaveBeenCalled();
  hook.unmount();
});

it('drops samples from the previous rendered table during a switch', () => {
  vi.useFakeTimers();
  const send = vi.fn();
  const hook = renderHook(() => useSpriteDragSync(send));
  switchTable('t2');
  event('sprite-drag-preview', { tableId: 't1', spriteId: 'one', x: 10, y: 20 });
  event('sprite-rotate-preview', { tableId: 't2', spriteId: 'two', rotation: 25 });
  vi.advanceTimersByTime(50);
  expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    type: MessageType.SPRITE_ROTATE_PREVIEW,
    data: expect.objectContaining({ table_id: 't2', id: 'two' }),
  }));
  hook.unmount();
});

it('coalesces samples, carries sequence/expiry and cancels the final tail on commit', () => {
  vi.useFakeTimers();
  const send = vi.fn(); const hook = renderHook(() => useSpriteDragSync(send));
  event('sprite-drag-preview', { spriteId: 'one', x: 10, y: 20 });
  event('sprite-drag-preview', { spriteId: 'one', x: 30, y: 40 });
  vi.advanceTimersByTime(50);
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ id: 'one', table_id: 't1', x: 30, y: 40, sequence: 2 }) }));
  event('sprite-drag-preview', { spriteId: 'one', x: 50, y: 60 });
  event('wasm-sprite-operation', { spriteId: 'one', operation: 'move' });
  vi.advanceTimersByTime(50);
  expect(send).toHaveBeenCalledTimes(1);
  event('sprite-resize-preview', { spriteId: 'one', width: 60, height: 60 });
  hook.unmount();
  vi.advanceTimersByTime(50);
  expect(send).toHaveBeenCalledTimes(1);
});

it('keeps a resize on the new table when an older drag sample is dropped', () => {
  vi.useFakeTimers();
  const send = vi.fn();
  const hook = renderHook(() => useSpriteDragSync(send));
  event('sprite-drag-preview', { spriteId: 'one', x: 10, y: 20 });
  switchTable('t2');
  event('sprite-resize-preview', { spriteId: 'two', width: 60, height: 70 });
  vi.advanceTimersByTime(50);
  expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    type: MessageType.SPRITE_RESIZE_PREVIEW,
    data: expect.objectContaining({ id: 'two', table_id: 't2', width: 60, height: 70 }),
  }));
  hook.unmount();
});

it('keeps a new drag when a release arrives from a prior table with the same sprite ID', () => {
  vi.useFakeTimers();
  const send = vi.fn();
  const hook = renderHook(() => useSpriteDragSync(send));
  switchTable('t2');
  event('sprite-drag-preview', { spriteId: 'one', x: 10, y: 20 });
  event('wasm-sprite-operation', { tableId: 't1', spriteId: 'one', operation: 'move' });
  vi.advanceTimersByTime(50);
  expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    data: expect.objectContaining({ table_id: 't2', id: 'one' }),
  }));
  hook.unmount();
});

it('only cancels a queued sample for the committed sprite and operation', () => {
  vi.useFakeTimers();
  const send = vi.fn();
  const hook = renderHook(() => useSpriteDragSync(send));
  event('sprite-drag-preview', { spriteId: 'two', x: 10, y: 20 });
  event('sprite-rotate-preview', { spriteId: 'one', rotation: 30 });
  event('wasm-sprite-operation', { spriteId: 'one', operation: 'move' });
  event('wasm-sprite-operation', { spriteId: 'one', operation: 'rotate' });
  vi.advanceTimersByTime(50);
  expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    type: MessageType.SPRITE_DRAG_PREVIEW, data: expect.objectContaining({ id: 'two' }),
  }));
  hook.unmount();
});
