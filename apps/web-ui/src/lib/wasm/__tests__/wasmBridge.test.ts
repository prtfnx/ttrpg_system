import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock heavy deps before importing bridge
vi.mock('@/store', () => ({
  useGameStore: {
    setState: vi.fn(),
    getState: vi.fn(() => ({
      sessionRole: 'dm',
      userId: 1,
      activeTableId: 'tbl-1',
      canControlSprite: vi.fn(() => true),
      updateSprite: vi.fn(),
      updateWall: vi.fn(),
    })),
  },
}));

vi.mock('@features/auth', () => ({
  authService: { getUserInfo: vi.fn(() => ({ id: 1 })) },
}));

vi.mock('@features/session/types/roles', () => ({
  isDM: vi.fn(() => true),
  canInteract: vi.fn(() => true),
}));

vi.mock('@lib/api', () => ({
  useOptionalProtocol: vi.fn(() => ({ protocol: null })),
}));

vi.mock('@lib/websocket', () => ({
  createMessage: vi.fn((type, data) => ({ type, data })),
  MessageType: {
    SPRITE_MOVE: 'sprite_move',
    SPRITE_SCALE: 'sprite_scale',
    SPRITE_ROTATE: 'sprite_rotate',
  },
}));

vi.mock('react-toastify', () => ({
  toast: { error: vi.fn() },
}));

import { useGameStore } from '@/store';
import { canInteract, isDM } from '@features/session/types/roles';
import { wasmBridgeService } from '@lib/wasm/wasmBridge';
import { toast } from 'react-toastify';

function mockStore(overrides: Record<string, unknown> = {}) {
  vi.mocked(useGameStore.getState).mockReturnValue({
    sessionRole: 'dm',
    userId: 1,
    activeTableId: 'tbl-1',
    canControlSprite: vi.fn(() => true),
    updateSprite: vi.fn(),
    updateWall: vi.fn(),
    ...overrides,
  } as unknown as ReturnType<typeof useGameStore.getState>);
}

function dispatchWasmOp(operation: string, spriteId: string, data: Record<string, number>) {
  window.dispatchEvent(new CustomEvent('wasm-sprite-operation', {
    detail: { tableId: 'tbl-1', operation, spriteId, data },
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  mockStore();
  vi.mocked(isDM).mockReturnValue(true);
  vi.mocked(canInteract).mockReturnValue(true);
  wasmBridgeService.init();
});

afterEach(() => {
  wasmBridgeService.cleanup();
  vi.useRealTimers();
});

describe('WasmBridgeService', () => {
  it('does not request a snapshot while older table commands keep settling', () => {
    const protocol = { sendMessage: vi.fn(), resynchronizeTable: vi.fn() };
    wasmBridgeService.setProtocol(protocol as never);
    dispatchWasmOp('move', 's2', { x: 10, y: 10 });
    window.dispatchEvent(new CustomEvent('command-transmitted', { detail: {
      actionId: protocol.sendMessage.mock.calls[0][0].data.action_id, messageId: 'wire' } }));
    vi.advanceTimersByTime(4000);
    window.dispatchEvent(new CustomEvent('table-command-progress', { detail: { tableId: 'tbl-1' } }));
    vi.advanceTimersByTime(4000);
    expect(protocol.resynchronizeTable).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(protocol.resynchronizeTable).toHaveBeenCalledWith('tbl-1');
  });
  it('starts raw confirmation timing from transmission after a bounded queue wait', () => {
    const protocol = { sendMessage: vi.fn(), resynchronizeTable: vi.fn() };
    wasmBridgeService.setProtocol(protocol as never);
    dispatchWasmOp('move', 's2', { x: 10, y: 10 });
    vi.advanceTimersByTime(20_000);
    expect(protocol.resynchronizeTable).not.toHaveBeenCalled();
    window.dispatchEvent(new CustomEvent('command-transmitted', { detail: {
      actionId: protocol.sendMessage.mock.calls[0][0].data.action_id, messageId: 'wire' } }));
    vi.advanceTimersByTime(4999); expect(protocol.resynchronizeTable).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1); expect(protocol.resynchronizeTable).toHaveBeenCalledWith('tbl-1');
  });
  it('rejects an earlier change without losing later local intent and accepts canonical coordinates', async () => {
    const protocol = { sendMessage: vi.fn() };
    wasmBridgeService.setProtocol(protocol as never);
    wasmBridgeService.seedSpriteState('pipeline', { x: 0, y: 0 });
    dispatchWasmOp('move', 'pipeline', { x: 10, y: 10 });
    dispatchWasmOp('move', 'pipeline', { x: 20.5, y: 20.5 });
    const [first, second] = protocol.sendMessage.mock.calls.map(call => call[0].data.action_id);
    const revert = vi.fn();
    window.addEventListener('sprite-revert', revert);
    try {
      window.dispatchEvent(new CustomEvent('sprite-action-rejected', { detail: { actionId: first, reason: 'denied' } }));
      await Promise.resolve();
      expect(revert.mock.lastCall![0].detail.originalState).toEqual({ x: 20.5, y: 20.5 });
      window.dispatchEvent(new CustomEvent('sprite-action-confirmed', {
        detail: { actionId: second, state: { x: 20, y: 20 } },
      }));
      await Promise.resolve();
      expect(revert.mock.lastCall![0].detail.originalState).toEqual({ x: 20, y: 20 });
    } finally { window.removeEventListener('sprite-revert', revert); }
  });

  it('tracks combined-selection moves with the existing acknowledgement and timeout owner', () => {
    const protocol = { sendMessage: vi.fn() };
    wasmBridgeService.setProtocol(protocol as never);
    wasmBridgeService.seedSpriteState('combined', { x: 1, y: 2 });
    wasmBridgeService.commitSelectionMove(protocol as never, 'tbl-1', 'combined', 10, 20);
    const message = protocol.sendMessage.mock.calls[0][0];
    expect(message.data).toMatchObject({ table_id: 'tbl-1', sprite_id: 'combined',
      from: { x: 1, y: 2 }, to: { x: 10, y: 20 }, action_id: expect.any(String) });
    window.dispatchEvent(new CustomEvent('sprite-action-confirmed', { detail: { actionId: message.data.action_id } }));
    vi.advanceTimersByTime(6000);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('rejects selection moves bound to an old protocol, inactive table or disposed owner', () => {
    const protocol = { sendMessage: vi.fn() };
    const stale = { sendMessage: vi.fn() };
    wasmBridgeService.setProtocol(protocol as never);
    wasmBridgeService.commitSelectionMove(stale as never, 'tbl-1', 'sprite', 10, 20);
    wasmBridgeService.commitSelectionMove(protocol as never, 'old-table', 'sprite', 10, 20);
    wasmBridgeService.cleanup();
    wasmBridgeService.commitSelectionMove(protocol as never, 'tbl-1', 'sprite', 10, 20);
    expect(protocol.sendMessage).not.toHaveBeenCalled();
    expect(stale.sendMessage).not.toHaveBeenCalled();
  });

  it('bounds unconfirmed selection moves and reports rejection through the shared owner', () => {
    const protocol = { sendMessage: vi.fn() };
    wasmBridgeService.setProtocol(protocol as never);
    wasmBridgeService.commitSelectionMove(protocol as never, 'tbl-1', 'sprite', 10, 20);
    wasmBridgeService.commitSelectionMove(protocol as never, 'tbl-1', 'sprite', 30, 40);
    expect(protocol.sendMessage).toHaveBeenCalledTimes(2);
    const actionId = protocol.sendMessage.mock.calls[0][0].data.action_id;
    vi.mocked(toast.error).mockClear();
    window.dispatchEvent(new CustomEvent('sprite-action-rejected', { detail: { actionId, reason: 'denied' } }));
    expect(toast.error).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(6000);
    expect(toast.error).toHaveBeenCalledOnce();
  });

  it('defers renderer rollback until the WASM callback unwinds and uses the latest server seed', async () => {
    const protocol = { sendMessage: vi.fn(() => { throw new Error('offline'); }) };
    wasmBridgeService.setProtocol(protocol as never);
    wasmBridgeService.seedSpriteState('deferred', { x: 1, y: 2 });
    const onRevert = vi.fn();
    window.addEventListener('sprite-revert', onRevert);
    try {
      dispatchWasmOp('move', 'deferred', { x: 10, y: 20 });
      expect(onRevert).not.toHaveBeenCalled();
      wasmBridgeService.seedSpriteState('deferred', { x: 30, y: 40 });
      await Promise.resolve();
      expect(onRevert).toHaveBeenCalledOnce();
      expect(onRevert.mock.calls[0][0].detail.originalState).toEqual({ x: 30, y: 40 });
    } finally {
      window.removeEventListener('sprite-revert', onRevert);
    }
  });

  it.each(['switch', 'cleanup', 'protocol', 'remove'])('drops queued rollback after %s', async (change) => {
    const protocol = { sendMessage: vi.fn(() => { throw new Error('offline'); }) };
    wasmBridgeService.setProtocol(protocol as never);
    wasmBridgeService.seedSpriteState('queued', { x: 1, y: 2 });
    const onRevert = vi.fn();
    window.addEventListener('sprite-revert', onRevert);
    try {
      dispatchWasmOp('move', 'queued', { x: 10, y: 20 });
      if (change === 'switch') mockStore({ activeTableId: 'other-table' });
      if (change === 'cleanup') wasmBridgeService.cleanup();
      if (change === 'protocol') wasmBridgeService.setProtocol(null);
      if (change === 'remove') window.dispatchEvent(new CustomEvent('sprite-removed', { detail: { sprite_id: 'queued' } }));
      await Promise.resolve();
      expect(onRevert).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('sprite-revert', onRevert);
    }
  });

  it('keeps the newest optimistic transform without renderer re-entry', async () => {
    const protocol = { sendMessage: vi.fn() };
    wasmBridgeService.setProtocol(protocol as never);
    const onRevert = vi.fn();
    window.addEventListener('sprite-revert', onRevert);
    try {
      dispatchWasmOp('move', 'preview', { x: 10, y: 20 });
      dispatchWasmOp('move', 'preview', { x: 30, y: 40 });
      expect(onRevert).not.toHaveBeenCalled();
      await Promise.resolve();
      expect(onRevert.mock.calls[0][0].detail.originalState).toEqual({ x: 30, y: 40 });
      expect(protocol.sendMessage).toHaveBeenCalledTimes(2);
    } finally {
      window.removeEventListener('sprite-revert', onRevert);
    }
  });

  it('registers a pending command before a synchronous acknowledgement', () => {
    const protocol = { sendMessage: vi.fn(message => window.dispatchEvent(new CustomEvent('sprite-action-confirmed', {
      detail: { actionId: message.data.action_id },
    }))) };
    wasmBridgeService.setProtocol(protocol as never);
    dispatchWasmOp('move', 'sync', { x: 10, y: 20 });
    vi.advanceTimersByTime(6000);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('pipelines unconfirmed transforms for the same sprite property', () => {
    const protocol = { sendMessage: vi.fn() };
    wasmBridgeService.setProtocol(protocol as never);
    dispatchWasmOp('move', 'busy', { x: 10, y: 20 });
    dispatchWasmOp('move', 'busy', { x: 30, y: 40 });
    expect(protocol.sendMessage).toHaveBeenCalledTimes(2);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('does not overwrite newer authoritative state with an old confirmation', () => {
    const protocol = { sendMessage: vi.fn() };
    wasmBridgeService.setProtocol(protocol as never);
    wasmBridgeService.seedSpriteState('newer', { x: 0, y: 0 });
    dispatchWasmOp('move', 'newer', { x: 10, y: 20 });
    const actionId = protocol.sendMessage.mock.calls[0][0].data.action_id;
    wasmBridgeService.seedSpriteState('newer', { x: 50, y: 60 });
    window.dispatchEvent(new CustomEvent('sprite-action-confirmed', { detail: { actionId } }));
    dispatchWasmOp('move', 'newer', { x: 70, y: 80 });
    expect(protocol.sendMessage.mock.calls[1][0].data.from).toEqual({ x: 50, y: 60 });
  });

  it('ignores stale timeouts after table switches and clears tracking on protocol changes', () => {
    const protocol = { sendMessage: vi.fn() };
    wasmBridgeService.setProtocol(protocol as never);
    dispatchWasmOp('move', 'old', { x: 10, y: 20 });
    mockStore({ activeTableId: 'tbl-2' });
    vi.advanceTimersByTime(6000);
    expect(toast.error).not.toHaveBeenCalled();
    mockStore();
    dispatchWasmOp('move', 'old', { x: 10, y: 20 });
    wasmBridgeService.setProtocol(null);
    vi.advanceTimersByTime(6000);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('handles send exceptions immediately without leaving a timeout', () => {
    const protocol = { sendMessage: vi.fn(() => { throw new Error('offline'); }) };
    wasmBridgeService.setProtocol(protocol as never);
    wasmBridgeService.seedSpriteState('failed', { x: 1, y: 2 });
    dispatchWasmOp('move', 'failed', { x: 10, y: 20 });
    expect(toast.error).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(6000);
    expect(toast.error).toHaveBeenCalledOnce();
  });

  it('cancels pending commands for deleted sprites and rejects spectator authoring', () => {
    const protocol = { sendMessage: vi.fn() };
    wasmBridgeService.setProtocol(protocol as never);
    dispatchWasmOp('move', 'deleted', { x: 10, y: 20 });
    window.dispatchEvent(new CustomEvent('sprite-removed', { detail: { sprite_id: 'deleted' } }));
    vi.advanceTimersByTime(6000);
    expect(toast.error).not.toHaveBeenCalled();
    vi.mocked(canInteract).mockReturnValue(false);
    dispatchWasmOp('move', 'spectator', { x: 10, y: 20 });
    expect(protocol.sendMessage).toHaveBeenCalledTimes(1);
  });
  describe('init / cleanup', () => {
    it('init is idempotent — double init does not double-register', () => {
      const eventsReceived: number[] = [];
      const recordProtocol = { sendMessage: vi.fn() };
      wasmBridgeService.setProtocol(recordProtocol as never);
      mockStore({ activeTableId: 'tbl-1' });

      // init already called in beforeEach; calling again should be a no-op
      wasmBridgeService.init();

      dispatchWasmOp('move', 's1', { x: 5, y: 5 });
      // Only one sendMessage call despite double init
      expect(recordProtocol.sendMessage).toHaveBeenCalledTimes(1);
      void eventsReceived;
    });

    it('cleanup removes event listeners', () => {
      const protocol = { sendMessage: vi.fn() };
      wasmBridgeService.setProtocol(protocol as never);
      mockStore({ activeTableId: 'tbl-1' });

      wasmBridgeService.cleanup();
      dispatchWasmOp('move', 's1', { x: 10, y: 10 });

      expect(protocol.sendMessage).not.toHaveBeenCalled();
    });
  });

  describe('setProtocol', () => {
    it('assigns the protocol', () => {
      const protocol = { sendMessage: vi.fn() };
      wasmBridgeService.setProtocol(protocol as never);
      mockStore({ activeTableId: 'tbl-1' });
      wasmBridgeService.seedSpriteState('s1', { x: 0, y: 0 });

      dispatchWasmOp('move', 's1', { x: 20, y: 20 });

      expect(protocol.sendMessage).toHaveBeenCalledOnce();
    });
  });

  describe('seedSpriteState', () => {
    it('seeds positions correctly', () => {
      wasmBridgeService.seedSpriteState('s1', { x: 10, y: 20 });
      // Verify by triggering a move and checking the "from" in the message
      const protocol = { sendMessage: vi.fn() };
      wasmBridgeService.setProtocol(protocol as never);
      mockStore({ activeTableId: 'tbl-1' });

      dispatchWasmOp('move', 's1', { x: 100, y: 100 });
      const msg = protocol.sendMessage.mock.calls[0][0] as { data: { from: { x: number; y: number } } };
      expect(msg.data.from).toEqual({ x: 10, y: 20 });
    });

    it('ignores empty spriteId', () => {
      // Should not throw
      expect(() => wasmBridgeService.seedSpriteState('', { x: 1, y: 1 })).not.toThrow();
    });
  });

  describe('wasm-sprite-operation event', () => {
    it('ignores stale sprite and light releases when the new table reuses the same ID', () => {
      const protocol = { sendMessage: vi.fn() };
      wasmBridgeService.setProtocol(protocol as never);
      mockStore({ activeTableId: 'tbl-2' });
      dispatchWasmOp('move', 's1', { x: 1, y: 2 });
      dispatchWasmOp('resize', 's1', { width: 30, height: 40 });
      dispatchWasmOp('rotate', 's1', { rotation: 45 });
      window.dispatchEvent(new CustomEvent('wasm-light-moved', {
        detail: { tableId: 'tbl-1', lightId: 's1', x: 1, y: 2 },
      }));
      expect(protocol.sendMessage).not.toHaveBeenCalled();
    });

    it('sends move commit via protocol', () => {
      const protocol = { sendMessage: vi.fn() };
      wasmBridgeService.setProtocol(protocol as never);
      mockStore({ activeTableId: 'tbl-1' });

      dispatchWasmOp('move', 's1', { x: 50, y: 60 });

      expect(protocol.sendMessage).toHaveBeenCalledOnce();
    });

    it('sends resize commit via protocol', () => {
      const protocol = { sendMessage: vi.fn() };
      wasmBridgeService.setProtocol(protocol as never);
      mockStore({ activeTableId: 'tbl-1' });

      dispatchWasmOp('resize', 's1', { width: 64, height: 64 });

      expect(protocol.sendMessage).toHaveBeenCalledOnce();
    });

    it('sends rotate commit via protocol', () => {
      const protocol = { sendMessage: vi.fn() };
      wasmBridgeService.setProtocol(protocol as never);
      mockStore({ activeTableId: 'tbl-1' });

      dispatchWasmOp('rotate', 's1', { rotation: 45 });

      expect(protocol.sendMessage).toHaveBeenCalledOnce();
    });

    it('skips send if no active tableId', () => {
      const protocol = { sendMessage: vi.fn() };
      wasmBridgeService.setProtocol(protocol as never);
      mockStore({ activeTableId: null });

      dispatchWasmOp('move', 's1', { x: 5, y: 5 });

      expect(protocol.sendMessage).not.toHaveBeenCalled();
    });

    it('denies operation and emits revert when non-DM cannot control sprite', async () => {
      wasmBridgeService.setProtocol({ sendMessage: vi.fn() } as never);
      vi.mocked(isDM).mockReturnValue(false);
      const canControlSprite = vi.fn(() => false);
      mockStore({ sessionRole: 'player', canControlSprite });
      wasmBridgeService.seedSpriteState('s1', { x: 0, y: 0 });

      const revertEvents: Event[] = [];
      const onRevert = (e: Event) => revertEvents.push(e);
      window.addEventListener('sprite-revert', onRevert);
      try {
        dispatchWasmOp('move', 's1', { x: 99, y: 99 });
        expect(revertEvents).toHaveLength(0);
        await Promise.resolve();
        expect(revertEvents).toHaveLength(1);
      } finally {
        window.removeEventListener('sprite-revert', onRevert);
      }
    });

    it('resynchronizes an uncertain action without assuming rejection', () => {
      const protocol = { sendMessage: vi.fn(), resynchronizeTable: vi.fn() };
      wasmBridgeService.setProtocol(protocol as never);
      mockStore({ activeTableId: 'tbl-1' });

      dispatchWasmOp('move', 's2', { x: 10, y: 10 });
      window.dispatchEvent(new CustomEvent('command-transmitted', { detail: {
        actionId: protocol.sendMessage.mock.calls[0][0].data.action_id, messageId: 'wire' } }));
      vi.advanceTimersByTime(6000);

      expect(protocol.resynchronizeTable).toHaveBeenCalledWith('tbl-1');
      expect(toast.error).not.toHaveBeenCalled();
    });
  });

  describe('sprite-action-confirmed event', () => {
    it('clears pending action without reverting', () => {
      const protocol = { sendMessage: vi.fn() };
      wasmBridgeService.setProtocol(protocol as never);
      mockStore({ activeTableId: 'tbl-1' });

      dispatchWasmOp('move', 's1', { x: 10, y: 10 });
      const actionId = (protocol.sendMessage.mock.calls[0][0] as { data: { action_id: string } }).data.action_id;

      window.dispatchEvent(new CustomEvent('sprite-action-confirmed', { detail: { actionId } }));
      vi.advanceTimersByTime(6000);

      // No toast because pending was cleared before timeout
      expect(toast.error).not.toHaveBeenCalled();
    });
  });

  describe('sprite-action-rejected event', () => {
    it('shows toast on rejection', () => {
      const protocol = { sendMessage: vi.fn() };
      wasmBridgeService.setProtocol(protocol as never);
      mockStore({ activeTableId: 'tbl-1' });

      dispatchWasmOp('move', 's1', { x: 5, y: 5 });
      const actionId = (protocol.sendMessage.mock.calls[0][0] as { data: { action_id: string } }).data.action_id;

      window.dispatchEvent(new CustomEvent('sprite-action-rejected', {
        detail: { actionId, reason: 'server_rejected' },
      }));

      expect(toast.error).toHaveBeenCalledOnce();
    });
  });

  describe('wasm-light-moved event', () => {
    it('uses the same optimistic command owner without sending a second store update', async () => {
      const moveSprite = vi.fn();
      const updateSprite = vi.fn();
      const protocol = { moveSprite, sendMessage: vi.fn() };
      wasmBridgeService.setProtocol(protocol as never);
      mockStore({ updateSprite });

      window.dispatchEvent(new CustomEvent('wasm-light-moved', {
        detail: { tableId: 'tbl-1', lightId: 'light-1', x: 100, y: 200 },
      }));

      await Promise.resolve();
      expect(protocol.sendMessage).toHaveBeenCalledOnce();
      expect(protocol.sendMessage.mock.calls[0][0].data).toMatchObject({ sprite_id: 'light-1', to: { x: 100, y: 200 } });
      expect(moveSprite).not.toHaveBeenCalled();
      expect(updateSprite).not.toHaveBeenCalled();
    });
  });

  describe('wasm-wall-moved event', () => {
    const endpoints = { x1: 1, y1: 2, x2: 3, y2: 4 };
    const wall = { table_id: 'tbl-1', wall_id: 'w1', ...endpoints };

    it('restores the renderer from the store when the drag cannot be queued', async () => {
      const updateWall = vi.fn();
      const protocol = { updateWall: vi.fn(() => undefined) };
      wasmBridgeService.setProtocol(protocol as never);
      mockStore({ walls: [wall], updateWall });
      window.dispatchEvent(new CustomEvent('wasm-wall-moved', {
        detail: { tableId: 'tbl-1', wallId: 'w1', x1: 0, y1: 0, x2: 50, y2: 50 },
      }));
      expect(updateWall).not.toHaveBeenCalled();
      await Promise.resolve();
      expect(protocol.updateWall).toHaveBeenCalledOnce();
      expect(updateWall).toHaveBeenCalledExactlyOnceWith('w1', endpoints);
    });

    it('skips a wall removed before the drag callback settles', async () => {
      const updateWall = vi.fn();
      const protocol = { updateWall: vi.fn() };
      wasmBridgeService.setProtocol(protocol as never);
      mockStore({ walls: [wall], updateWall });
      window.dispatchEvent(new CustomEvent('wasm-wall-moved', {
        detail: { tableId: 'tbl-1', wallId: 'w1', x1: 0, y1: 0, x2: 50, y2: 50 },
      }));
      mockStore({ walls: [], updateWall });
      await Promise.resolve();
      expect(protocol.updateWall).not.toHaveBeenCalled();
      expect(updateWall).not.toHaveBeenCalled();
    });

    it('drops a deferred wall update when the active table changes before the microtask', async () => {
      const protocol = { updateWall: vi.fn() };
      const updateWall = vi.fn();
      wasmBridgeService.setProtocol(protocol as never);
      mockStore({ updateWall });
      window.dispatchEvent(new CustomEvent('wasm-wall-moved', {
        detail: { tableId: 'tbl-1', wallId: 'w1', x1: 0, y1: 0, x2: 10, y2: 10 },
      }));
      mockStore({ activeTableId: 'tbl-2', updateWall });
      await Promise.resolve();
      expect(updateWall).not.toHaveBeenCalled();
      expect(protocol.updateWall).not.toHaveBeenCalled();
    });

    it('defers the command and preserves the wall baseline for protocol rollback', async () => {
      const updateWall = vi.fn();
      const protoUpdateWall = vi.fn(() => 'request-1');
      const protocol = { updateWall: protoUpdateWall, sendMessage: vi.fn() };
      wasmBridgeService.setProtocol(protocol as never);
      mockStore({ walls: [wall], updateWall });

      window.dispatchEvent(new CustomEvent('wasm-wall-moved', {
        detail: { tableId: 'tbl-1', wallId: 'w1', x1: 0, y1: 0, x2: 50, y2: 50 },
      }));

      expect(updateWall).not.toHaveBeenCalled();
      expect(protoUpdateWall).not.toHaveBeenCalled();

      await Promise.resolve();

      expect(updateWall).not.toHaveBeenCalled();
      expect(protoUpdateWall).toHaveBeenCalledWith('w1', { x1: 0, y1: 0, x2: 50, y2: 50 });
    });
  });

  describe('sprite-created event', () => {
    it('seeds committed position for new sprite', () => {
      window.dispatchEvent(new CustomEvent('sprite-created', {
        detail: { sprite_id: 'new-s1', x: 30, y: 40 },
      }));

      // Verify by checking the "from" in a subsequent move
      const protocol = { sendMessage: vi.fn() };
      wasmBridgeService.setProtocol(protocol as never);
      mockStore({ activeTableId: 'tbl-1' });
      dispatchWasmOp('move', 'new-s1', { x: 100, y: 100 });

      const msg = protocol.sendMessage.mock.calls[0][0] as { data: { from: { x: number; y: number } } };
      expect(msg.data.from).toEqual({ x: 30, y: 40 });
    });
  });
});
