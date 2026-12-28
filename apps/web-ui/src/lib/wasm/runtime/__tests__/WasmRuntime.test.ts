import { useGameStore } from '@/store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emitWasmEvent } from '../../wasmEvents';
import { ActionsClient, TableManager } from '../../generated/ttrpg_rust_core';
import { WasmRuntime } from '../WasmRuntime';

const mocks = vi.hoisted(() => {
  const renderEngine = {
    render: vi.fn(),
    remove_sprite: vi.fn(() => true),
    selection_hit_test_sprite: vi.fn(() => 'sprite-1'),
    selection_set_sprites: vi.fn(() => true),
    selection_set_frame: vi.fn(() => true),
    selection_clear_frame: vi.fn(),
    selection_hit_test_frame: vi.fn(() => 'rotate'),
    selection_preview_transform: vi.fn(() => true),
    update_sprite_position: vi.fn(() => true),
    free: vi.fn(),
    set_camera: vi.fn(),
    set_current_user_id: vi.fn(),
    set_gm_mode: vi.fn(),
    set_active_layer: vi.fn(),
    set_layer_visibility: vi.fn(),
    set_grid_enabled: vi.fn(),
    set_runtime_operation_handler: vi.fn(),
    set_runtime_event_handler: vi.fn(),
    clear_runtime_operation_handler: vi.fn(),
    clear_runtime_event_handler: vi.fn(),
    set_shape_style: vi.fn(),
    get_render_diagnostics: vi.fn(() => ({
      frameNumber: 7,
      drawCalls: 12,
    })),
    get_occlusion_revision: vi.fn(() => 9),
    get_active_table_id: vi.fn(() => 'table-1'),
    capture_active_table_thumbnail: vi.fn(() => new Uint8Array(4 * 4 * 4).fill(255)),
    compute_sight_visibility_polygons: vi.fn(() => [[{ x: 1, y: 2 }]]),
    compute_light_visibility_polygons: vi.fn(() => [[{ x: 3, y: 4 }]]),
    paint_replace_object_snapshot: vi.fn(() => true),
    paint_upsert_object: vi.fn(() => true),
    paint_remove_object: vi.fn(() => true),
    paint_hit_test_object: vi.fn(() => 'paint-1'),
    paint_hit_test_handle: vi.fn(() => 'se'),
    paint_select_object: vi.fn(() => true),
    paint_select_objects: vi.fn(() => true),
    paint_clear_object_selection: vi.fn(),
    paint_selected_object_id: vi.fn(() => 'paint-1'),
    paint_object_revision: vi.fn(() => 7),
    paint_object_count: vi.fn(() => 3),
    paint_object_mesh_rebuild_count: vi.fn(() => 5),
    paint_set_draft: vi.fn(() => true),
    paint_clear_draft: vi.fn(() => true),
    paint_clear_drafts: vi.fn(),
    paint_draft_count: vi.fn(() => 2),
  };

  return {
    initializeWasmCore: vi.fn(),
    initGameRenderer: vi.fn(),
    version: vi.fn(() => '1.2.3-test'),
    renderEngine,
    actionsFree: vi.fn(),
    calculateAssetHash: vi.fn(() => 'hash-test'),
    planningFree: vi.fn(),
    tableFree: vi.fn(),
    bridgeInit: vi.fn(),
    bridgeCleanup: vi.fn(),
    bridgeSetProtocol: vi.fn(),
    integrationInitialize: vi.fn(),
    integrationDetach: vi.fn(),
    integrationDispose: vi.fn(),
    isTableVisuallyReady: vi.fn(() => true),
    coordinatorCallbacks: null as null | {
      onTableHydrated?: (tableId: string) => void;
      onTableHydrationError?: (error: Error) => void;
      onTableDeleted?: (tableId: string) => void;
    },
    assetIntegrationInitialize: vi.fn(),
    assetIntegrationDispose: vi.fn(),
  };
});

vi.mock('../../wasmCore', () => ({
  initializeWasmCore: mocks.initializeWasmCore,
}));

vi.mock('../../generated/ttrpg_rust_core', () => ({
  ActionsClient: vi.fn(function () { return { free: mocks.actionsFree }; }),
  calculate_asset_hash: mocks.calculateAssetHash,
  PlanningManager: vi.fn(function () { return { free: mocks.planningFree }; }),
  TableManager: vi.fn(function () { return { free: mocks.tableFree }; }),
  init_game_renderer: mocks.initGameRenderer,
  version: mocks.version,
}));

vi.mock('../../wasmBridge', () => ({
  wasmBridgeService: {
    init: mocks.bridgeInit,
    cleanup: mocks.bridgeCleanup,
    setProtocol: mocks.bridgeSetProtocol,
  },
}));

vi.mock('../../wasmEvents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../wasmEvents')>();
  return {
    ...actual,
    emitWasmEvent: vi.fn(actual.emitWasmEvent),
  };
});

vi.mock('../WasmSyncCoordinator', () => ({
  WasmSyncCoordinator: vi.fn(function (_resolver, callbacks) {
    mocks.coordinatorCallbacks = callbacks;
    return {
    start: vi.fn(),
    initialize: mocks.integrationInitialize,
    detachRenderer: mocks.integrationDetach,
    dispose: mocks.integrationDispose,
    isTableVisuallyReady: mocks.isTableVisuallyReady,
    };
  }),
}));

vi.mock('@features/assets', () => ({
  assetIntegrationService: {
    initialize: mocks.assetIntegrationInitialize,
    dispose: mocks.assetIntegrationDispose,
  },
}));

describe('WasmRuntime', () => {
  it('invalidates retired scene framing and preview capture without affecting another table', () => {
    const runtime = new WasmRuntime();
    runtime.store.setSnapshot({ hydratedTableId: 'resident', frameTableId: 'resident' });
    mocks.coordinatorCallbacks?.onTableDeleted?.('inactive');
    expect(runtime.status.frameTableId).toBe('resident');
    mocks.coordinatorCallbacks?.onTableDeleted?.('resident');
    expect(runtime.status.hydratedTableId).toBeNull();
    expect(runtime.status.frameTableId).toBeNull();
    expect(emitWasmEvent).toHaveBeenCalledWith('table-preview-invalidated', { table_id: 'resident' });
    expect(runtime.captureActiveTableThumbnail('resident', 100, 100)).toBeNull();
    runtime.dispose();
  });
  it('owns local sprite selection queries and previews without sending durable commands', async () => {
    await runtime.attachCanvas(canvas, { userId: 1, role: 'owner', activeLayer: 'map' });
    expect(runtime.hitTestSelectionSprite(10, 20)).toBe('sprite-1');
    expect(runtime.selectSelectionSprites(['sprite-1'])).toBe(true);
    expect(runtime.previewSelectionSprite('sprite-1', 30, 40)).toBe(true);
    expect(mocks.renderEngine.selection_set_sprites).toHaveBeenCalledWith(['sprite-1']);
    expect(mocks.renderEngine.update_sprite_position).toHaveBeenCalledWith('sprite-1', 30, 40);
  });
  it('owns shared frame picking and complete sprite previews through the renderer boundary', async () => {
    await runtime.attachCanvas(canvas, { userId: 1, role: 'owner', activeLayer: 'map' });
    const corners = [0, 0, 100, 0, 100, 50, 0, 50];
    expect(runtime.setSelectionFrame('table-1', corners)).toBe(true);
    expect(mocks.renderEngine.selection_set_frame).toHaveBeenCalledWith('table-1', new Float32Array(corners));
    expect(runtime.hitTestSelectionFrame(50, -28, 6)).toBe('rotate');
    expect(runtime.previewSelectionSpriteTransform('sprite-1', { x: 10, y: 20, scale_x: 2, scale_y: 3, rotation: 90 })).toBe(true);
    expect(mocks.renderEngine.selection_preview_transform).toHaveBeenCalledWith('sprite-1', 10, 20, 2, 3, 90);
    runtime.clearSelectionFrame();
    expect(mocks.renderEngine.selection_clear_frame).toHaveBeenCalledOnce();
    runtime.detachCanvas();
    expect(runtime.setSelectionFrame('table-1', corners)).toBe(false);
    expect(runtime.hitTestSelectionFrame(50, -28, 6)).toBeNull();
  });
  let runtime: WasmRuntime;
  let canvas: HTMLCanvasElement;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.initializeWasmCore.mockResolvedValue(undefined);
    mocks.initGameRenderer.mockReturnValue(mocks.renderEngine);
    mocks.isTableVisuallyReady.mockReturnValue(true);
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 17));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    runtime = new WasmRuntime();
    canvas = document.createElement('canvas');
  });

  afterEach(() => {
    runtime.dispose();
    useGameStore.setState({ activeTableId: null });
    vi.unstubAllGlobals();
  });

  it('initializes the wasm module and owned engine objects once', async () => {
    await runtime.initialize();
    await runtime.initialize();

    expect(mocks.initializeWasmCore).toHaveBeenCalledTimes(1);
    expect(runtime.status).toMatchObject({
      isModuleReady: true,
      isCanvasAttached: false,
      isContextLost: false,
      error: null,
      version: '1.2.3-test',
      hydratedTableId: null,
      frameTableId: null,
    });
    expect(runtime.getActionsEngine()).not.toBeNull();
    expect('getNetworkClient' in runtime).toBe(false);
    expect('getTableSync' in runtime).toBe(false);
    expect(runtime.calculateAssetHash(new Uint8Array([1, 2]))).toBe('hash-test');
  });

  it('attaches a canvas, wires side-effect services, and starts the render loop', async () => {
    const engine = await runtime.attachCanvas(canvas, {
      userId: 42,
      role: 'owner',
      activeLayer: 'tokens',
    });

    expect(engine).toBe(mocks.renderEngine);
    expect(mocks.initGameRenderer).toHaveBeenCalledWith(canvas);
    expect(mocks.renderEngine.set_camera).toHaveBeenCalledWith(0, 0, 1);
    expect(mocks.renderEngine.set_current_user_id).toHaveBeenCalledWith(42);
    expect(mocks.renderEngine.set_gm_mode).toHaveBeenCalledWith(true);
    expect(mocks.renderEngine.set_active_layer).toHaveBeenCalledWith('tokens');
    expect(mocks.renderEngine.set_runtime_operation_handler).toHaveBeenCalledWith(expect.any(Function));
    expect(mocks.renderEngine.set_runtime_event_handler).toHaveBeenCalledWith(expect.any(Function));
    expect(mocks.bridgeInit).toHaveBeenCalled();
    expect(mocks.integrationInitialize).toHaveBeenCalledWith(mocks.renderEngine);
    expect(mocks.assetIntegrationInitialize).toHaveBeenCalled();
    expect(requestAnimationFrame).toHaveBeenCalled();
    expect(runtime.status.isCanvasAttached).toBe(true);
  });

  it('reuses an attached engine while updating mutable canvas context', async () => {
    await runtime.attachCanvas(canvas, { userId: 1, role: 'player', activeLayer: 'map' });
    const second = await runtime.attachCanvas(canvas, { userId: 2, role: 'owner', activeLayer: 'light' });

    expect(second).toBe(mocks.renderEngine);
    expect(mocks.initGameRenderer).toHaveBeenCalledTimes(1);
    expect(mocks.renderEngine.set_current_user_id).toHaveBeenLastCalledWith(2);
    expect(mocks.renderEngine.set_gm_mode).toHaveBeenLastCalledWith(true);
    expect(mocks.renderEngine.set_active_layer).toHaveBeenLastCalledWith('light');
  });

  it('applies authoritative paint objects through typed runtime methods', async () => {
    await runtime.attachCanvas(canvas, {
      userId: 42,
      role: 'owner',
      activeLayer: 'tokens',
    });
    const object = {
      id: 'dd830253-e2bf-4a92-9862-eabe85f79c99',
      table_id: '9e8ed60d-f18c-4f47-a5ce-fc04db50506a',
      kind: 'line' as const,
      geometry: {
        kind: 'line' as const,
        start: { x: 0, y: 0, pressure: 1 },
        end: { x: 10, y: 10, pressure: 1 },
      },
      transform: { x: 0, y: 0, scale_x: 1, scale_y: 1 },
      style: { stroke_rgba: [1, 0, 0, 1] as [number, number, number, number], width: 2, fill_rgba: null },
      created_by: 42,
      version: 1,
      z_order: 1,
      created_at: '2026-09-29T00:00:00Z',
      updated_at: '2026-09-29T00:00:00Z',
    };

    expect(runtime.replacePaintObjectSnapshot('table-1', 6, [object])).toBe(true);
    expect(mocks.renderEngine.paint_replace_object_snapshot).toHaveBeenCalledWith(
      'table-1',
      6,
      JSON.stringify([object]),
    );
    expect(runtime.upsertPaintObject('table-1', 7, object)).toBe(true);
    expect(mocks.renderEngine.paint_upsert_object).toHaveBeenCalledWith(
      'table-1',
      7,
      JSON.stringify(object),
    );
    expect(runtime.removePaintObject('table-1', 8, 'paint-1', 1)).toBe(true);
    expect(mocks.renderEngine.paint_remove_object).toHaveBeenCalledWith(
      'table-1',
      8,
      'paint-1',
      1,
    );
    expect(runtime.hitTestPaintObject(10, 20, 4)).toBe('paint-1');
    expect(runtime.hitTestPaintHandle('paint-1', 10, 20, 6)).toBe('se');
    expect(runtime.selectPaintObject('paint-1')).toBe(true);
    expect(runtime.selectPaintObjects(['paint-1', 'paint-2'])).toBe(true);
    expect(mocks.renderEngine.paint_select_objects).toHaveBeenCalledWith('["paint-1","paint-2"]');
    expect(runtime.getSelectedPaintObjectId()).toBe('paint-1');
    runtime.clearPaintObjectSelection();
    expect(mocks.renderEngine.paint_clear_object_selection).toHaveBeenCalledOnce();
    expect(runtime.getPaintObjectRevision()).toBe(7);
    expect(runtime.getPaintObjectCount()).toBe(3);
    expect(runtime.getPaintObjectMeshRebuildCount()).toBe(5);
  });

  it('keeps transient paint drafts behind typed runtime methods', async () => {
    await runtime.attachCanvas(canvas, {
      userId: 42,
      role: 'owner',
      activeLayer: 'tokens',
    });
    const draft = {
      id: 'dd830253-e2bf-4a92-9862-eabe85f79c99',
      kind: 'line' as const,
      geometry: {
        kind: 'line' as const,
        start: { x: 0, y: 0, pressure: 1 },
        end: { x: 10, y: 10, pressure: 1 },
      },
      transform: { x: 0, y: 0, scale_x: 1, scale_y: 1 },
      style: {
        stroke_rgba: [1, 0, 0, 1] as [number, number, number, number],
        width: 2,
        fill_rgba: null,
      },
    };

    expect(runtime.setPaintDraft('table-1', 'local', draft)).toBe(true);
    expect(mocks.renderEngine.paint_set_draft).toHaveBeenCalledWith(
      'table-1',
      'local',
      JSON.stringify(draft),
    );
    expect(runtime.getPaintDraftCount()).toBe(2);
    expect(runtime.clearPaintDraft('local')).toBe(true);
    runtime.clearPaintDrafts();
    expect(mocks.renderEngine.paint_clear_drafts).toHaveBeenCalledOnce();
  });

  it('captures only a fully rendered matching table through the runtime boundary', async () => {
    canvas.width = 4;
    canvas.height = 4;
    await runtime.attachCanvas(canvas, { userId: 1, role: 'owner', activeLayer: 'map' });
    mocks.coordinatorCallbacks?.onTableHydrated?.('table-1');
    const renderFrame = vi.mocked(requestAnimationFrame).mock.calls[0][0];
    renderFrame(1);

    const image = runtime.captureActiveTableThumbnail('table-1', 4, 4);

    expect(image).toMatchObject({ width: 4, height: 4 });
    expect(image?.data).toHaveLength(64);
    expect(mocks.renderEngine.capture_active_table_thumbnail).toHaveBeenCalledWith('table-1', 4, 4);
    expect(runtime.captureActiveTableThumbnail('other-table', 4, 4)).toBeNull();
  });

  it('invalidates the framed preview after a visual setting changes', async () => {
    await runtime.attachCanvas(canvas, { userId: 1, role: 'owner', activeLayer: 'map' });
    mocks.coordinatorCallbacks?.onTableHydrated?.('table-1');
    vi.mocked(requestAnimationFrame).mock.calls[0][0](1);

    runtime.setActiveLayer('tokens');
    runtime.setLayerVisibility('tokens', false);
    runtime.setGridEnabled(false);

    expect(mocks.renderEngine.set_active_layer).toHaveBeenCalledWith('tokens');
    expect(mocks.renderEngine.set_layer_visibility).toHaveBeenCalledWith('tokens', false);
    expect(emitWasmEvent).toHaveBeenCalledTimes(3);
    expect(emitWasmEvent).toHaveBeenLastCalledWith(
      'table-preview-invalidated',
      { table_id: 'table-1' },
    );
  });

  it('routes shape style through the generated render contract', async () => {
    await runtime.attachCanvas(canvas, { userId: null, role: null, activeLayer: 'map' });

    runtime.setShapeStyle('#ff8800', 0.75, true);

    expect(mocks.renderEngine.set_shape_style).toHaveBeenCalledWith('#ff8800', 0.75, true);
  });

  it('queries renderer-owned visibility through the generated runtime boundary', async () => {
    await runtime.attachCanvas(canvas, { userId: null, role: null, activeLayer: 'map' });
    const sources = new Float32Array([10, 20, 120]);
    expect(runtime.getOcclusionRevision()).toBe(9);
    expect(runtime.computeSightVisibilityPolygons(sources)).toEqual([[{ x: 1, y: 2 }]]);
    expect(runtime.computeLightVisibilityPolygons(sources)).toEqual([[{ x: 3, y: 4 }]]);
    expect(mocks.renderEngine.get_occlusion_revision).toHaveBeenCalledOnce();
    expect(mocks.renderEngine.compute_sight_visibility_polygons).toHaveBeenCalledWith(sources);
    expect(mocks.renderEngine.compute_light_visibility_polygons).toHaveBeenCalledWith(sources);
  });

  it('detaches the canvas and cleans up renderer-owned services', async () => {
    await runtime.attachCanvas(canvas, { userId: null, role: null, activeLayer: 'map' });

    runtime.detachCanvas();

    expect(cancelAnimationFrame).toHaveBeenCalledWith(17);
    expect(mocks.integrationDetach).toHaveBeenCalled();
    expect(mocks.assetIntegrationDispose).toHaveBeenCalled();
    expect(mocks.renderEngine.clear_runtime_operation_handler).toHaveBeenCalled();
    expect(mocks.renderEngine.clear_runtime_event_handler).toHaveBeenCalled();
    expect(mocks.renderEngine.free).toHaveBeenCalled();
    expect(runtime.getRenderEngine()).toBeNull();
    expect(runtime.status.isCanvasAttached).toBe(false);
    expect(mocks.integrationDispose).not.toHaveBeenCalled();
  });

  it('fully disposes session synchronization and can restart for effect replay', async () => {
    const protocol = { createSprite: vi.fn() };
    runtime.setProtocol(protocol);
    await runtime.initialize();
    runtime.dispose();
    expect(mocks.integrationDispose).toHaveBeenCalledOnce();
    expect(mocks.actionsFree).toHaveBeenCalledOnce();
    expect(mocks.tableFree).toHaveBeenCalledOnce();
    expect(runtime.status.isModuleReady).toBe(false);

    runtime.start();
    expect(mocks.bridgeSetProtocol).toHaveBeenLastCalledWith(protocol);
    await runtime.attachCanvas(canvas, { userId: 1, role: 'owner', activeLayer: 'map' });
    expect(runtime.status.isCanvasAttached).toBe(true);
    expect(ActionsClient).toHaveBeenCalledTimes(2);
    runtime.dispose();
    expect(mocks.actionsFree).toHaveBeenCalledTimes(2);
  });

  it('cannot allocate runtime objects after disposal during module initialization', async () => {
    let resolve!: () => void;
    mocks.initializeWasmCore.mockReturnValueOnce(new Promise<void>(done => { resolve = done; }));
    const initializing = runtime.initialize();
    const rejected = expect(initializing).rejects.toMatchObject({ name: 'AbortError' });
    runtime.dispose();
    resolve();
    await rejected;
    expect(ActionsClient).not.toHaveBeenCalled();
    expect(TableManager).not.toHaveBeenCalled();
    expect(runtime.status).toMatchObject({ isModuleReady: false, error: null });
  });

  it('a stale initialization failure cannot clear readiness from a restarted generation', async () => {
    let reject!: (error: Error) => void;
    mocks.initializeWasmCore.mockReturnValueOnce(new Promise<void>((_done, failed) => { reject = failed; }));
    const initializing = runtime.initialize();
    const rejected = expect(initializing).rejects.toThrow('old generation');
    runtime.dispose();
    await runtime.initialize();
    reject(new Error('old generation'));
    await rejected;
    expect(runtime.status).toMatchObject({ isModuleReady: true, error: null });
    expect(ActionsClient).toHaveBeenCalledOnce();
  });

  it('cannot attach a canvas after detaching while initialization is pending', async () => {
    let resolve!: () => void;
    mocks.initializeWasmCore.mockReturnValueOnce(new Promise<void>(done => { resolve = done; }));
    const attaching = runtime.attachCanvas(canvas, { userId: 1, role: 'owner', activeLayer: 'map' });
    const rejected = expect(attaching).rejects.toMatchObject({ name: 'AbortError' });
    runtime.detachCanvas();
    resolve();
    await rejected;
    expect(mocks.initGameRenderer).not.toHaveBeenCalled();
    expect(runtime.status.isCanvasAttached).toBe(false);
  });

  it('only the newest canvas attachment allocates a renderer after delayed initialization', async () => {
    let resolve!: () => void;
    mocks.initializeWasmCore.mockReturnValueOnce(new Promise<void>(done => { resolve = done; }));
    const oldAttachment = runtime.attachCanvas(canvas, { userId: 1, role: 'owner', activeLayer: 'map' });
    const rejected = expect(oldAttachment).rejects.toMatchObject({ name: 'AbortError' });
    const newCanvas = document.createElement('canvas');
    const newAttachment = runtime.attachCanvas(newCanvas, { userId: 1, role: 'owner', activeLayer: 'tokens' });
    resolve();
    await rejected;
    await newAttachment;
    expect(mocks.initGameRenderer).toHaveBeenCalledOnce();
    expect(mocks.initGameRenderer).toHaveBeenCalledWith(newCanvas);
  });

  it('recreates the renderer and replays synchronization after WebGL context restoration', async () => {
    await runtime.attachCanvas(canvas, { userId: 42, role: 'owner', activeLayer: 'tokens' });
    mocks.coordinatorCallbacks?.onTableHydrated?.('table-1');

    const contextLost = new Event('webglcontextlost', { cancelable: true });
    canvas.dispatchEvent(contextLost);

    expect(contextLost.defaultPrevented).toBe(true);
    expect(cancelAnimationFrame).toHaveBeenCalledWith(17);
    expect(mocks.integrationDetach).toHaveBeenCalledTimes(1);
    expect(mocks.assetIntegrationDispose).not.toHaveBeenCalled();
    expect(mocks.renderEngine.free).toHaveBeenCalledTimes(1);
    expect(runtime.getRenderEngine()).toBeNull();
    expect(runtime.status).toMatchObject({
      isCanvasAttached: true,
      isContextLost: true,
      hydratedTableId: 'table-1',
      frameTableId: null,
    });

    canvas.dispatchEvent(new Event('webglcontextrestored'));

    expect(mocks.initGameRenderer).toHaveBeenCalledTimes(2);
    expect(mocks.integrationInitialize).toHaveBeenCalledTimes(2);
    expect(mocks.assetIntegrationInitialize).toHaveBeenCalledTimes(2);
    expect(mocks.renderEngine.set_current_user_id).toHaveBeenLastCalledWith(42);
    expect(mocks.renderEngine.set_active_layer).toHaveBeenLastCalledWith('tokens');
    expect(runtime.getRenderEngine()).toBe(mocks.renderEngine);
    expect(runtime.status).toMatchObject({
      isCanvasAttached: true,
      isContextLost: false,
      frameTableId: null,
      error: null,
    });
  });

  it('does not restore a renderer after its canvas has detached', async () => {
    await runtime.attachCanvas(canvas, { userId: null, role: null, activeLayer: 'map' });
    canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
    runtime.detachCanvas();

    canvas.dispatchEvent(new Event('webglcontextrestored'));

    expect(mocks.initGameRenderer).toHaveBeenCalledTimes(1);
    expect(runtime.getRenderEngine()).toBeNull();
    expect(runtime.status).toMatchObject({ isCanvasAttached: false, isContextLost: false });
  });

  it('routes Rust sprite create operations through the attached protocol', async () => {
    useGameStore.setState({ activeTableId: 'table-1' });
    const protocol = { createSprite: vi.fn() };
    runtime.setProtocol(protocol);
    await runtime.attachCanvas(canvas, { userId: null, role: null, activeLayer: 'map' });

    const callback = mocks.renderEngine.set_runtime_operation_handler.mock.calls[0][0];
    runtime.store.setSnapshot({ hydratedTableId: 'table-1', frameTableId: 'table-1' });
    mocks.renderEngine.get_active_table_id.mockClear();
    callback({
      type: 'spriteCreateRequested',
      data: { sprite_id: 'shape-1', x: 10, y: 12, obstacle_type: 'rectangle' },
    });
    expect(mocks.renderEngine.get_active_table_id).not.toHaveBeenCalled();
    expect(mocks.renderEngine.remove_sprite).not.toHaveBeenCalled();
    expect(protocol.createSprite).not.toHaveBeenCalled();
    await Promise.resolve();

    expect(protocol.createSprite).toHaveBeenCalledWith({
      sprite_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      table_id: 'table-1',
      x: 10,
      y: 12,
      obstacle_type: 'rectangle',
    });
    expect(mocks.renderEngine.remove_sprite).toHaveBeenCalledWith('shape-1');
  });

  it.each(['unframed', 'selection', 'hydration', 'detach', 'protocol', 'missing preview'])(
    'discards a deferred placement after a change in %s', async (change) => {
      const protocol = { createSprite: vi.fn() };
      const replacement = { createSprite: vi.fn() };
      runtime.setProtocol(protocol);
      await runtime.attachCanvas(canvas, { userId: null, role: null, activeLayer: 'map' });
      useGameStore.setState({ activeTableId: 'table-1' });
      runtime.store.setSnapshot({ hydratedTableId: 'table-1', frameTableId: change === 'unframed' ? null : 'table-1' });
      const callback = mocks.renderEngine.set_runtime_operation_handler.mock.calls[0][0];
      callback({ type: 'spriteCreateRequested', data: { sprite_id: 'preview' } });
      if (change === 'selection') useGameStore.setState({ activeTableId: 'table-2' });
      if (change === 'hydration') mocks.coordinatorCallbacks?.onTableHydrated?.('table-2');
      if (change === 'detach') runtime.detachCanvas();
      if (change === 'protocol') runtime.setProtocol(replacement);
      if (change === 'missing preview') mocks.renderEngine.remove_sprite.mockReturnValueOnce(false);
      await Promise.resolve();
      expect(protocol.createSprite).not.toHaveBeenCalled();
      expect(replacement.createSprite).not.toHaveBeenCalled();
      expect(mocks.renderEngine.remove_sprite).toHaveBeenCalledTimes(['hydration', 'detach'].includes(change) ? 0 : 1);
    }
  );

  it('bridges Rust spriteAdded runtime events to existing browser listeners', async () => {
    const listener = vi.fn();
    window.addEventListener('spriteAdded', listener);
    await runtime.attachCanvas(canvas, { userId: null, role: null, activeLayer: 'map' });

    const callback = mocks.renderEngine.set_runtime_event_handler.mock.calls[0][0];
    callback({ type: 'spriteAdded', data: {} });

    expect(listener).toHaveBeenCalledTimes(1);
    expect(emitWasmEvent).toHaveBeenCalledWith('spriteAdded', {});
    window.removeEventListener('spriteAdded', listener);
  });

  it('publishes frame readiness only after textures settle and a frame renders', async () => {
    mocks.isTableVisuallyReady.mockReturnValue(false);
    await runtime.attachCanvas(canvas, { userId: null, role: null, activeLayer: 'map' });
    mocks.coordinatorCallbacks?.onTableHydrated?.('table-1');

    expect(runtime.status).toMatchObject({
      hydratedTableId: 'table-1',
      frameTableId: null,
      tableHydrationError: null,
    });

    const renderFrame = vi.mocked(requestAnimationFrame).mock.calls[0][0];
    renderFrame(0);
    expect(runtime.status.frameTableId).toBeNull();
    expect(mocks.isTableVisuallyReady).toHaveBeenCalledWith('table-1');

    mocks.isTableVisuallyReady.mockReturnValue(true);
    mocks.renderEngine.get_active_table_id.mockReturnValueOnce('other-table');
    renderFrame(12);
    expect(runtime.status.frameTableId).toBeNull();
    renderFrame(16);
    expect(runtime.status.frameTableId).toBe('table-1');
  });

  it('reports measured render submission time and current diagnostics', async () => {
    const onFrame = vi.fn();
    const now = vi.spyOn(performance, 'now')
      .mockReturnValueOnce(100)
      .mockReturnValueOnce(103.5);
    await runtime.attachCanvas(canvas, {
      userId: null,
      role: null,
      activeLayer: 'map',
      onFrame,
    });

    const renderFrame = vi.mocked(requestAnimationFrame).mock.calls[0][0];
    renderFrame(0);

    expect(onFrame).toHaveBeenCalledWith({ timestamp: 100, cpuDurationMs: 3.5 });
    expect(runtime.getRenderDiagnostics()).toEqual({ frameNumber: 7, drawCalls: 12 });
    now.mockRestore();
  });

  it('surfaces table hydration errors without changing the hydrated table', async () => {
    await runtime.attachCanvas(canvas, { userId: null, role: null, activeLayer: 'map' });
    const error = new Error('invalid snapshot');
    mocks.coordinatorCallbacks?.onTableHydrationError?.(error);

    expect(runtime.status.tableHydrationError).toBe(error);
    expect(runtime.status.hydratedTableId).toBeNull();
  });

  it('bridges Rust preview and movement runtime events to existing browser listeners', async () => {
    const received: Array<[string, unknown]> = [];
    const recordEvent = (type: string): EventListener => (event: Event) => {
      received.push([type, (event as CustomEvent).detail]);
    };
    const subscriptions: Array<[string, EventListener]> = [
      ['sprite-drag-preview', recordEvent('sprite-drag-preview')],
      ['sprite-resize-preview', recordEvent('sprite-resize-preview')],
      ['sprite-rotate-preview', recordEvent('sprite-rotate-preview')],
      ['wasm-light-moved', recordEvent('wasm-light-moved')],
      ['wasm-wall-moved', recordEvent('wasm-wall-moved')],
      ['wasm-tool-mode-changed', recordEvent('wasm-tool-mode-changed')],
      ['wasm-cursor-hint', recordEvent('wasm-cursor-hint')],
      ['wallDrawn', recordEvent('wallDrawn')],
      ['polygonCreated', recordEvent('polygonCreated')],
      ['tokenDoubleClick', recordEvent('tokenDoubleClick')],
      ['measurementComplete', recordEvent('measurementComplete')],
      ['textSpriteClick', recordEvent('textSpriteClick')],
      ['wasm-sprite-operation', recordEvent('wasm-sprite-operation')],
      ['request-asset-download', recordEvent('request-asset-download')],
    ];
    subscriptions.forEach(([type, listener]) => window.addEventListener(type, listener));
    await runtime.attachCanvas(canvas, { userId: null, role: null, activeLayer: 'map' });

    const callback = mocks.renderEngine.set_runtime_event_handler.mock.calls[0][0];
    callback({ type: 'spriteDragPreview', data: { spriteId: 'unhydrated', x: 0, y: 0 } });
    runtime.store.setSnapshot({ hydratedTableId: 'table-2', frameTableId: 'table-1' });
    callback({ type: 'spriteDragPreview', data: { spriteId: 'unframed', x: 0, y: 0 } });
    callback({ type: 'spriteOperationCompleted', data: { spriteId: 'stale', operation: 'move', data: {} } });
    callback({ type: 'lightMoved', data: { lightId: 'stale', x: 1, y: 2 } });
    callback({ type: 'wallMoved', data: { wallId: 'stale' } });
    callback({ type: 'polygonCreated', data: { vertices: [] } });
    callback({ type: 'measurementComplete', data: { distance: 10 } });
    callback({ type: 'tokenDoubleClick', data: { spriteId: 'stale' } });
    callback({ type: 'textSpriteClick', data: { x: 1, y: 1 } });
    runtime.store.setSnapshot({ hydratedTableId: 'table-1', frameTableId: 'table-1' });
    mocks.renderEngine.get_active_table_id.mockClear();
    callback({ type: 'spriteDragPreview', data: { spriteId: 's1', x: 10, y: 20 } });
    callback({ type: 'spriteResizePreview', data: { spriteId: 's1', width: 30, height: 40 } });
    callback({ type: 'spriteRotatePreview', data: { spriteId: 's1', rotation: 45 } });
    callback({ type: 'lightMoved', data: { lightId: 'l1', x: 50, y: 60 } });
    callback({ type: 'wallMoved', data: { wallId: 'w1', x1: 1, y1: 2, x2: 3, y2: 4 } });
    callback({ type: 'toolModeChanged', data: { mode: 'move' } });
    callback({ type: 'cursorHint', data: { cursor: 'pointer' } });
    runtime.store.setSnapshot({ hydratedTableId: 'table-2', frameTableId: 'table-1' });
    callback({ type: 'wallDrawn', data: { x1: 1, y1: 2, x2: 3, y2: 4 } });
    runtime.store.setSnapshot({ hydratedTableId: 'table-1', frameTableId: 'table-1' });
    callback({ type: 'wallDrawn', data: { x1: 5, y1: 6, x2: 7, y2: 8 } });
    callback({ type: 'polygonCreated', data: { vertices: [{ x: 1, y: 2 }] } });
    callback({ type: 'tokenDoubleClick', data: { spriteId: 's1' } });
    callback({ type: 'measurementComplete', data: { distance: 10, gameUnits: 5, gridUnits: 1 } });
    callback({ type: 'textSpriteClick', data: { x: 15, y: 20 } });
    callback({ type: 'spriteOperationCompleted', data: { spriteId: 's1', operation: 'move', data: { x: 1, y: 2 } } });
    callback({ type: 'assetDownloadRequested', data: { asset_id: 'asset-1' } });

    expect(received).toEqual([
      ['sprite-drag-preview', { tableId: 'table-1', spriteId: 's1', x: 10, y: 20 }],
      ['sprite-resize-preview', { tableId: 'table-1', spriteId: 's1', width: 30, height: 40 }],
      ['sprite-rotate-preview', { tableId: 'table-1', spriteId: 's1', rotation: 45 }],
      ['wasm-light-moved', { tableId: 'table-1', lightId: 'l1', x: 50, y: 60 }],
      ['wasm-wall-moved', { tableId: 'table-1', wallId: 'w1', x1: 1, y1: 2, x2: 3, y2: 4 }],
      ['wasm-tool-mode-changed', { mode: 'move' }],
      ['wasm-cursor-hint', { cursor: 'pointer' }],
      ['wallDrawn', { tableId: 'table-1', x1: 5, y1: 6, x2: 7, y2: 8 }],
      ['polygonCreated', { tableId: 'table-1', vertices: [{ x: 1, y: 2 }] }],
      ['tokenDoubleClick', { tableId: 'table-1', spriteId: 's1' }],
      ['measurementComplete', { tableId: 'table-1', distance: 10, gameUnits: 5, gridUnits: 1 }],
      ['textSpriteClick', { tableId: 'table-1', x: 15, y: 20 }],
      ['wasm-sprite-operation', { tableId: 'table-1', spriteId: 's1', operation: 'move', data: { x: 1, y: 2 } }],
      ['request-asset-download', { asset_id: 'asset-1' }],
    ]);

    expect(mocks.renderEngine.get_active_table_id).not.toHaveBeenCalled();
    subscriptions.forEach(([type, listener]) => window.removeEventListener(type, listener));
  });

  it('records initialization errors and allows a later retry', async () => {
    const error = new Error('boom');
    mocks.initializeWasmCore.mockRejectedValueOnce(error);

    await expect(runtime.initialize()).rejects.toThrow('boom');

    expect(runtime.status).toMatchObject({
      isModuleReady: false,
      error,
    });

    await runtime.initialize();

    expect(mocks.initializeWasmCore).toHaveBeenCalledTimes(2);
    expect(runtime.status.error).toBeNull();
    expect(runtime.status.isModuleReady).toBe(true);
  });

  it('propagates attachCanvas initialization errors without attaching a canvas', async () => {
    const error = new Error('init failed');
    mocks.initializeWasmCore.mockRejectedValueOnce(error);

    await expect(
      runtime.attachCanvas(canvas, { userId: null, role: null, activeLayer: 'map' }),
    ).rejects.toThrow('init failed');

    expect(mocks.initGameRenderer).not.toHaveBeenCalled();
    expect(runtime.status.error).toBe(error);
    expect(runtime.status.isModuleReady).toBe(false);
    expect(runtime.status.isCanvasAttached).toBe(false);
  });
});
