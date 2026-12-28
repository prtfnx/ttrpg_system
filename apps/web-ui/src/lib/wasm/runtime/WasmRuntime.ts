import { useGameStore } from '@/store';
import { assetIntegrationService } from '@features/assets';
import type { PaintObject, PaintObjectInput } from '@features/painting/model/paintObject';
import { isDM, type SessionRole } from '@features/session/types/roles';
import { logger } from '@shared/utils/logger';
import { initializeWasmCore } from '../wasmCore';
import { wasmBridgeService } from '../wasmBridge';
import { emitWasmEvent, type WasmEventMap } from '../wasmEvents';
import {
  ActionsClient,
  PlanningManager,
  TableManager,
  calculate_asset_hash,
  init_game_renderer,
  version,
  type RenderEngine,
} from '../generated/ttrpg_rust_core';
import type { AttachCanvasOptions, WasmRuntimePort } from './WasmRuntimePort';
import {
  createBrowserAssetCache,
  type AssetCacheStats,
  type AssetInfo,
  type BrowserAssetCache,
  type CacheAssetOptions,
} from './BrowserAssetCache';
import type { RenderDiagnostics, RenderFrameSample, VisibilityPoint } from './types';
import { WasmSyncCoordinator } from './WasmSyncCoordinator';
import { WasmRuntimeStore, type WasmRuntimeSnapshot } from './wasmStore';

type RuntimeProtocol = {
  createSprite?: (spriteData: Record<string, unknown>) => void;
};

type WasmRuntimeOperation = {
  type?: string;
  data?: unknown;
};

type WasmRuntimeEvent = {
  type?: string;
  data?: unknown;
};

type RuntimeBrowserEventName = keyof Pick<
  WasmEventMap,
  | 'request-asset-download'
  | 'wasm-cursor-hint'
  | 'wasm-light-moved'
  | 'measurementComplete'
  | 'polygonCreated'
  | 'wasm-sprite-operation'
  | 'sprite-drag-preview'
  | 'sprite-resize-preview'
  | 'sprite-rotate-preview'
  | 'textSpriteClick'
  | 'wasm-tool-mode-changed'
  | 'tokenDoubleClick'
  | 'wallDrawn'
  | 'wasm-wall-moved'
>;

const RUNTIME_EVENT_BROWSER_NAMES = {
  assetDownloadRequested: 'request-asset-download',
  cursorHint: 'wasm-cursor-hint',
  lightMoved: 'wasm-light-moved',
  measurementComplete: 'measurementComplete',
  polygonCreated: 'polygonCreated',
  spriteOperationCompleted: 'wasm-sprite-operation',
  spriteDragPreview: 'sprite-drag-preview',
  spriteResizePreview: 'sprite-resize-preview',
  spriteRotatePreview: 'sprite-rotate-preview',
  textSpriteClick: 'textSpriteClick',
  toolModeChanged: 'wasm-tool-mode-changed',
  tokenDoubleClick: 'tokenDoubleClick',
  wallDrawn: 'wallDrawn',
  wallMoved: 'wasm-wall-moved',
} satisfies Record<string, RuntimeBrowserEventName>;

export class WasmRuntime implements WasmRuntimePort {
  readonly store = new WasmRuntimeStore();

  private initPromise: Promise<void> | null = null;
  private started = false;
  private generation = 0;
  private attachmentGeneration = 0;
  private renderEngine: RenderEngine | null = null;
  private actionsEngine: ActionsClient | null = null;
  private assetCache: BrowserAssetCache | null = null;
  private planningManager: PlanningManager | null = null;
  private tableManager: TableManager | null = null;
  private animationFrameId: number | null = null;
  private onFrame: ((sample: RenderFrameSample) => void) | null = null;
  private attachedCanvas: HTMLCanvasElement | null = null;
  private attachedOptions: AttachCanvasOptions | null = null;
  private protocol: RuntimeProtocol | null = null;
  private bridgeProtocol: unknown = null;
  private readonly syncCoordinator = new WasmSyncCoordinator(
    (url, expectedHash) => this.resolveDownloadedAsset(url, expectedHash),
    {
      onTableHydrated: tableId => this.store.setSnapshot({
        hydratedTableId: tableId,
        frameTableId: null,
        tableHydrationError: null,
      }),
      onTableHydrationError: error => this.store.setSnapshot({ tableHydrationError: error }),
      onTableDeleted: tableId => {
        if (this.status.hydratedTableId === tableId) {
          this.invalidateFramedPreview();
          this.store.setSnapshot({ hydratedTableId: null, frameTableId: null, tableHydrationError: null });
        }
      },
    },
  );
  private readonly runtimeEventHandler = (event: WasmRuntimeEvent) => {
    this.handleRuntimeEvent(event);
  };
  private readonly contextLostHandler = (event: Event) => {
    if (event.currentTarget !== this.attachedCanvas) return;
    event.preventDefault();
    // Session-level asset protocol listeners must survive a transient GPU
    // reset; they are disposed only when the canvas/runtime actually detaches.
    this.releaseRenderer(false);
    this.store.setSnapshot({
      isContextLost: true,
      frameTableId: null,
      error: null,
    });
  };
  private readonly contextRestoredHandler = (event: Event) => {
    if (event.currentTarget !== this.attachedCanvas || !this.attachedOptions) return;
    const canvas = this.attachedCanvas;
    if (!canvas) return;

    try {
      this.initializeRenderer(canvas, this.attachedOptions);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.store.setSnapshot({ error: err, isContextLost: true });
      logger.error('Failed to restore Rust WASM renderer after WebGL context restoration', err);
    }
  };

  get status(): WasmRuntimeSnapshot {
    return this.store.getSnapshot();
  }

  captureActiveTableThumbnail(tableId: string, width: number, height: number) {
    const engine = this.renderEngine;
    const status = this.status;
    if (!engine
      || status.hydratedTableId !== tableId
      || status.frameTableId !== tableId
      || engine.get_active_table_id() !== tableId) {
      return null;
    }

    const canvasWidth = this.attachedCanvas?.width ?? width;
    const canvasHeight = this.attachedCanvas?.height ?? height;
    const scale = Math.min(1, canvasWidth / width, canvasHeight / height);
    const captureWidth = Math.max(1, Math.floor(width * scale));
    const captureHeight = Math.max(1, Math.floor(height * scale));
    const pixels = engine.capture_active_table_thumbnail(tableId, captureWidth, captureHeight);
    const data = pixels instanceof Uint8ClampedArray
      ? pixels
      : new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength);
    return { data: new Uint8ClampedArray(data), width: captureWidth, height: captureHeight };
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.generation += 1;
    this.syncCoordinator.start();
    wasmBridgeService.setProtocol(this.bridgeProtocol as never);
  }

  async initialize(): Promise<void> {
    this.start();
    if (this.initPromise) return this.initPromise;
    const generation = this.generation;

    this.initPromise = initializeWasmCore()
      .then(() => {
        if (!this.started || generation !== this.generation) {
          throw new DOMException('Runtime initialization was cancelled', 'AbortError');
        }
        this.actionsEngine ??= new ActionsClient();
        this.assetCache ??= createBrowserAssetCache(calculate_asset_hash);
        this.tableManager ??= new TableManager();
        this.store.setSnapshot({
          isModuleReady: true,
          error: null,
          version: version(),
        });
      })
      .catch(error => {
        const err = error instanceof Error || error instanceof DOMException ? error : new Error(String(error));
        if (this.started && generation === this.generation) {
          this.initPromise = null;
          this.store.setSnapshot({ error: err, isModuleReady: false });
        }
        throw err;
      });

    return this.initPromise;
  }

  async attachCanvas(canvas: HTMLCanvasElement, options: AttachCanvasOptions): Promise<RenderEngine> {
    this.start();
    const generation = this.generation;
    const attachmentGeneration = ++this.attachmentGeneration;
    await this.initialize();
    if (!this.started || generation !== this.generation || attachmentGeneration !== this.attachmentGeneration) {
      throw new DOMException('Canvas attachment was cancelled', 'AbortError');
    }

    if (this.renderEngine) {
      if (this.attachedCanvas !== canvas) this.detachCanvas();
    }

    if (this.renderEngine) {
      this.attachedOptions = options;
      this.setUserContext(options.userId, options.role);
      this.setActiveLayer(options.activeLayer);
      this.onFrame = options.onFrame ?? null;
      return this.renderEngine;
    }

    if (this.attachedCanvas === canvas && this.status.isContextLost) {
      throw new Error('Cannot attach a renderer while the WebGL context is lost');
    }

    this.attachedCanvas = canvas;
    this.attachedOptions = options;
    canvas.addEventListener('webglcontextlost', this.contextLostHandler);
    canvas.addEventListener('webglcontextrestored', this.contextRestoredHandler);

    try {
      return this.initializeRenderer(canvas, options);
    } catch (error) {
      canvas.removeEventListener('webglcontextlost', this.contextLostHandler);
      canvas.removeEventListener('webglcontextrestored', this.contextRestoredHandler);
      this.attachedCanvas = null;
      this.attachedOptions = null;
      throw error;
    }
  }

  detachCanvas(): void {
    this.attachmentGeneration += 1;
    this.attachedCanvas?.removeEventListener('webglcontextlost', this.contextLostHandler);
    this.attachedCanvas?.removeEventListener('webglcontextrestored', this.contextRestoredHandler);
    this.attachedCanvas = null;
    this.attachedOptions = null;
    this.releaseRenderer();
    this.store.setSnapshot({
      isCanvasAttached: false,
      isContextLost: false,
      hydratedTableId: null,
      frameTableId: null,
    });
  }

  private releaseRenderer(disposeCanvasIntegration = true): void {
    if (this.animationFrameId !== null) {
      cancelAnimationFrame(this.animationFrameId);
      this.animationFrameId = null;
    }
    this.syncCoordinator.detachRenderer();
    if (disposeCanvasIntegration) assetIntegrationService.dispose();
    this.onFrame = null;

    this.clearRuntimeCallbacks(this.renderEngine);

    try {
      this.renderEngine?.free();
    } catch {
      // best-effort wasm cleanup
    }

    this.renderEngine = null;
  }

  dispose(): void {
    this.started = false;
    this.generation += 1;
    this.detachCanvas();
    this.syncCoordinator.dispose();
    wasmBridgeService.cleanup();
    wasmBridgeService.setProtocol(null);

    try { this.actionsEngine?.free(); } catch {}
    this.assetCache?.dispose();
    try { this.planningManager?.free(); } catch {}
    try { this.tableManager?.free(); } catch {}

    this.actionsEngine = null;
    this.assetCache = null;
    this.planningManager = null;
    this.tableManager = null;
    this.initPromise = null;
    this.store.setSnapshot({
      isModuleReady: false,
      isCanvasAttached: false,
      isContextLost: false,
      error: null,
      version: null,
      hydratedTableId: null,
      frameTableId: null,
      tableHydrationError: null,
    });
  }

  setProtocol(protocol: unknown | null): void {
    this.protocol = this.toRuntimeProtocol(protocol);
    this.bridgeProtocol = protocol;
    wasmBridgeService.setProtocol(protocol as never);
  }

  getRenderEngine(): RenderEngine | null {
    return this.renderEngine;
  }

  getRenderDiagnostics(): RenderDiagnostics | null {
    const engine = this.renderEngine as (RenderEngine & {
      get_render_diagnostics?: () => RenderDiagnostics;
    }) | null;
    return engine?.get_render_diagnostics?.() ?? null;
  }

  getActionsEngine(): ActionsClient | null {
    return this.actionsEngine;
  }

  getPlanningManager(): PlanningManager | null {
    if (!this.planningManager && this.status.isModuleReady) {
      this.planningManager = new PlanningManager(50, 5 / 50);
    }
    return this.planningManager;
  }

  getTableManager(): TableManager | null {
    return this.tableManager;
  }

  getOcclusionRevision(): number {
    return this.renderEngine?.get_occlusion_revision() ?? 0;
  }

  computeSightVisibilityPolygons(sources: Float32Array): VisibilityPoint[][] {
    return (this.renderEngine?.compute_sight_visibility_polygons(sources) ?? []) as VisibilityPoint[][];
  }

  computeLightVisibilityPolygons(sources: Float32Array): VisibilityPoint[][] {
    return (this.renderEngine?.compute_light_visibility_polygons(sources) ?? []) as VisibilityPoint[][];
  }

  configureAssetCache(options: { maxCacheBytes?: number; maxAgeMs?: number; downloadTimeoutMs?: number }): void {
    this.requireAssetCache().configure(options);
  }

  downloadAsset(url: string, expectedHash?: string): Promise<string> {
    return this.requireAssetCache().download(url, expectedHash);
  }

  private async resolveDownloadedAsset(url: string, expectedHash?: string): Promise<string> {
    const cachedAssetId = await this.downloadAsset(url, expectedHash);
    const cachedAsset = this.getAssetInfo(cachedAssetId);
    if (!cachedAsset) throw new Error('Downloaded asset was not retained');
    return cachedAsset.url;
  }

  cacheAssetBytes(data: Uint8Array, options: CacheAssetOptions): string {
    return this.requireAssetCache().cacheBytes(data, options);
  }

  calculateAssetHash(data: Uint8Array): string {
    if (!this.status.isModuleReady) return '';
    return calculate_asset_hash(data);
  }

  getAssetInfo(assetId: string): AssetInfo | null {
    return this.requireAssetCache().getInfo(assetId);
  }

  hasAsset(assetId: string): boolean {
    return this.requireAssetCache().has(assetId);
  }

  hasAssetByHash(xxhash: string): boolean {
    return this.requireAssetCache().hasHash(xxhash);
  }

  getAssetByHash(xxhash: string): string | null {
    return this.requireAssetCache().getByHash(xxhash);
  }

  removeAsset(assetId: string): boolean {
    return this.requireAssetCache().remove(assetId);
  }

  cleanupAssetCache(): void {
    this.requireAssetCache().cleanup();
  }

  clearAssetCache(): void {
    this.requireAssetCache().clear();
  }

  listAssets(): AssetInfo[] {
    return this.requireAssetCache().list();
  }

  getAssetCacheStats(): AssetCacheStats {
    return this.requireAssetCache().getStats();
  }

  private requireAssetCache(): BrowserAssetCache {
    if (!this.assetCache) throw new Error('Asset cache is unavailable before WASM initialization');
    return this.assetCache;
  }

  setUserContext(userId: number | null, role: SessionRole | string | null): void {
    const engine = this.renderEngine;
    if (!engine) return;
    if (userId != null) engine.set_current_user_id(userId);
    engine.set_gm_mode(isDM(role as SessionRole | null));
  }

  setActiveLayer(layerName: string): void {
    this.renderEngine?.set_active_layer(layerName);
    this.invalidateFramedPreview();
  }

  setLayerVisibility(layerName: string, visible: boolean): void {
    this.renderEngine?.set_layer_visibility(layerName, visible);
    this.invalidateFramedPreview();
  }

  setGridEnabled(enabled: boolean): void {
    this.renderEngine?.set_grid_enabled(enabled);
    this.invalidateFramedPreview();
  }

  setGridSnapping(enabled: boolean): void {
    this.renderEngine?.set_grid_snapping(enabled);
  }

  setGridSize(size: number): void {
    this.renderEngine?.set_grid_size(size);
    this.invalidateFramedPreview();
  }

  setAmbientLight(level: number): void {
    this.renderEngine?.set_ambient_light(level);
    this.invalidateFramedPreview();
  }

  setShapeStyle(color: string, opacity: number, filled: boolean): void {
    this.renderEngine?.set_shape_style(color, opacity, filled);
  }

  setTableUnits(tableId: string | null, gridCellPx: number, cellDistance: number, distanceUnit: string): void {
    if (!tableId) return;
    this.tableManager?.set_table_units(tableId, gridCellPx, cellDistance, distanceUnit);
  }

  addWall(wall: unknown): void {
    this.renderEngine?.add_wall(JSON.stringify(wall));
    this.invalidateFramedPreview();
  }

  addWalls(walls: unknown[]): void {
    walls.forEach(wall => this.addWall(wall));
  }

  updateWall(wallId: string, updates: unknown): void {
    this.renderEngine?.update_wall(wallId, JSON.stringify(updates));
    this.invalidateFramedPreview();
  }

  removeWall(wallId: string): void {
    this.renderEngine?.remove_wall(wallId);
    this.invalidateFramedPreview();
  }

  clearWalls(): void {
    this.renderEngine?.clear_walls();
    this.invalidateFramedPreview();
  }

  replacePaintObjectSnapshot(
    tableId: string,
    revision: number,
    objects: readonly PaintObject[],
  ): boolean {
    const applied = this.renderEngine?.paint_replace_object_snapshot(
      tableId,
      revision,
      JSON.stringify(objects),
    ) ?? false;
    if (applied) this.invalidateFramedPreview();
    return applied;
  }

  upsertPaintObject(tableId: string, revision: number, object: PaintObject): boolean {
    const applied = this.renderEngine?.paint_upsert_object(
      tableId,
      revision,
      JSON.stringify(object),
    ) ?? false;
    if (applied) this.invalidateFramedPreview();
    return applied;
  }

  removePaintObject(
    tableId: string,
    revision: number,
    objectId: string,
    deletedVersion: number,
  ): boolean {
    const applied = this.renderEngine?.paint_remove_object(
      tableId,
      revision,
      objectId,
      deletedVersion,
    ) ?? false;
    if (applied) this.invalidateFramedPreview();
    return applied;
  }

  hitTestPaintObject(worldX: number, worldY: number, tolerance: number): string | null {
    return this.renderEngine?.paint_hit_test_object(worldX, worldY, tolerance) ?? null;
  }

  hitTestPaintHandle(
    objectId: string,
    worldX: number,
    worldY: number,
    tolerance: number,
  ): string | null {
    return this.renderEngine?.paint_hit_test_handle(
      objectId,
      worldX,
      worldY,
      tolerance,
    ) ?? null;
  }

  selectPaintObject(objectId: string): boolean {
    const selected = this.renderEngine?.paint_select_object(objectId) ?? false;
    if (selected) this.invalidateFramedPreview();
    return selected;
  }

  selectPaintObjects(objectIds: readonly string[]): boolean {
    const selected = this.renderEngine?.paint_select_objects(JSON.stringify(objectIds)) ?? false;
    if (selected) this.invalidateFramedPreview();
    return selected;
  }

  clearPaintObjectSelection(): void {
    this.renderEngine?.paint_clear_object_selection();
    this.invalidateFramedPreview();
  }

  hitTestSelectionSprite(worldX: number, worldY: number): string | null {
    return this.renderEngine?.selection_hit_test_sprite(worldX, worldY) ?? null;
  }

  selectSelectionSprites(spriteIds: readonly string[]): boolean {
    const selected = this.renderEngine?.selection_set_sprites([...spriteIds]) ?? false;
    if (selected) this.invalidateFramedPreview();
    return selected;
  }

  previewSelectionSprite(spriteId: string, x: number, y: number): boolean {
    const updated = this.renderEngine?.update_sprite_position(spriteId, x, y) ?? false;
    if (updated) this.invalidateFramedPreview();
    return updated;
  }

  previewSelectionSpriteTransform(spriteId: string, transform: { x: number; y: number; scale_x: number; scale_y: number; rotation: number }): boolean {
    const updated = this.renderEngine?.selection_preview_transform(spriteId, transform.x, transform.y,
      transform.scale_x, transform.scale_y, transform.rotation) ?? false;
    if (updated) this.invalidateFramedPreview();
    return updated;
  }

  setSelectionFrame(tableId: string, coordinates: readonly number[]): boolean {
    const updated = this.renderEngine?.selection_set_frame(tableId, new Float32Array(coordinates)) ?? false;
    if (updated) this.invalidateFramedPreview();
    return updated;
  }

  clearSelectionFrame(): void {
    this.renderEngine?.selection_clear_frame();
    this.invalidateFramedPreview();
  }

  hitTestSelectionFrame(x: number, y: number, tolerance: number): string | null {
    return this.renderEngine?.selection_hit_test_frame(x, y, tolerance) ?? null;
  }

  getSelectedPaintObjectId(): string | null {
    return this.renderEngine?.paint_selected_object_id() ?? null;
  }

  getPaintObjectRevision(): number {
    return this.renderEngine?.paint_object_revision() ?? 0;
  }

  getPaintObjectCount(): number {
    return this.renderEngine?.paint_object_count() ?? 0;
  }

  getPaintObjectMeshRebuildCount(): number {
    return this.renderEngine?.paint_object_mesh_rebuild_count() ?? 0;
  }

  setPaintDraft(tableId: string, key: string, draft: PaintObjectInput): boolean {
    const applied = this.renderEngine?.paint_set_draft(tableId, key, JSON.stringify(draft)) ?? false;
    if (applied) this.invalidateFramedPreview();
    return applied;
  }

  clearPaintDraft(key: string): boolean {
    const cleared = this.renderEngine?.paint_clear_draft(key) ?? false;
    if (cleared) this.invalidateFramedPreview();
    return cleared;
  }

  clearPaintDrafts(): void {
    this.renderEngine?.paint_clear_drafts();
    this.invalidateFramedPreview();
  }

  getPaintDraftCount(): number {
    return this.renderEngine?.paint_draft_count() ?? 0;
  }

  applyLayerSettings(settings: Record<string, Record<string, unknown>>): void {
    const engine = this.renderEngine;
    if (!engine) return;

    for (const [layer, setting] of Object.entries(settings)) {
      if (typeof setting.opacity === 'number') engine.set_layer_opacity(layer, setting.opacity);
      if (typeof setting.visible === 'boolean') engine.set_layer_visibility(layer, setting.visible);
      const tint = setting.tint_color ?? setting.color;
      if (Array.isArray(tint) && tint.length >= 3) {
        engine.set_layer_color(
          layer,
          Number(tint[0]),
          Number(tint[1]),
          Number(tint[2]),
        );
      }
      if (typeof setting.blend_mode === 'string') engine.set_layer_blend_mode(layer, setting.blend_mode);
    }
    this.invalidateFramedPreview();
  }

  private invalidateFramedPreview(): void {
    if (this.status.frameTableId) {
      emitWasmEvent('table-preview-invalidated', { table_id: this.status.frameTableId });
    }
  }

  private startRenderLoop(): void {
    if (this.animationFrameId !== null) return;

    const render = () => {
      try {
        const renderStart = performance.now();
        this.renderEngine?.render();
        const renderEnd = performance.now();
        const status = this.status;
        if (
          status.hydratedTableId
          && status.frameTableId !== status.hydratedTableId
          && this.syncCoordinator.isTableVisuallyReady(status.hydratedTableId)
          // Input callbacks run inside a mutable Rust borrow. Verify the engine
          // here, after render returns, so they can use the framed ID safely.
          && this.renderEngine?.get_active_table_id() === status.hydratedTableId
        ) {
          this.store.setSnapshot({ frameTableId: status.hydratedTableId });
        }
        this.onFrame?.({
          timestamp: renderStart,
          cpuDurationMs: Math.max(0, renderEnd - renderStart),
        });
      } catch (error) {
        logger.error('Rust WASM render error', error);
      }

      if (this.renderEngine) {
        this.animationFrameId = requestAnimationFrame(render);
      } else {
        this.animationFrameId = null;
      }
    };

    this.animationFrameId = requestAnimationFrame(render);
  }

  private initializeRenderer(canvas: HTMLCanvasElement, options: AttachCanvasOptions): RenderEngine {
    const engine = init_game_renderer(canvas);

    try {
      engine.set_camera(0, 0, 1.0);
      this.renderEngine = engine;
      this.onFrame = options.onFrame ?? null;
      this.registerRuntimeCallbacks(engine);
      this.setUserContext(options.userId, options.role);
      this.setActiveLayer(options.activeLayer);

      wasmBridgeService.init();
      this.syncCoordinator.initialize(engine);
      assetIntegrationService.initialize();
      this.startRenderLoop();
      this.store.setSnapshot({
        isCanvasAttached: true,
        isContextLost: false,
        frameTableId: null,
        error: null,
      });
      return engine;
    } catch (error) {
      this.releaseRenderer();
      throw error;
    }
  }

  private clearRuntimeCallbacks(engine: RenderEngine | null): void {
    try { engine?.clear_runtime_operation_handler(); } catch {}
    try { engine?.clear_runtime_event_handler(); } catch {}
  }

  private registerRuntimeCallbacks(engine: RenderEngine): void {
    engine.set_runtime_operation_handler((operation: WasmRuntimeOperation) => {
      if (this.renderEngine === engine) this.handleRuntimeOperation(operation);
    });
    engine.set_runtime_event_handler(this.runtimeEventHandler);
  }

  private handleRuntimeOperation(operation: WasmRuntimeOperation): void {
    if (operation.type !== 'spriteCreateRequested') {
      logger.warn('[WasmRuntime] Ignoring unknown WASM runtime operation', { type: operation.type });
      return;
    }

    const data = operation.data;
    if (!this.isRecord(data) || typeof data.sprite_id !== 'string' || !data.sprite_id) return;
    const previewId = data.sprite_id;
    const engine = this.renderEngine;
    const protocol = this.protocol;
    const { hydratedTableId, frameTableId } = this.status;
    const selected = useGameStore.getState().activeTableId;
    // Mouse-up owns a mutable Rust borrow until the callback returns. Even
    // reading the active table from the engine here would re-enter that borrow.
    queueMicrotask(() => {
      try {
        if (!engine || engine !== this.renderEngine || !hydratedTableId
          || this.status.hydratedTableId !== hydratedTableId
          || engine.get_active_table_id() !== hydratedTableId || !engine.remove_sprite(previewId)) return;
        if (!protocol || protocol !== this.protocol || frameTableId !== hydratedTableId
          || this.status.frameTableId !== frameTableId || selected !== frameTableId
          || useGameStore.getState().activeTableId !== frameTableId) return;
        protocol.createSprite?.({ ...data, table_id: frameTableId, sprite_id: crypto.randomUUID() });
      } catch (error) {
        logger.error('Failed to submit WASM shape placement', error);
      }
    });
  }

  private toRuntimeProtocol(protocol: unknown | null): RuntimeProtocol | null {
    if (!this.isRecord(protocol) || typeof protocol.createSprite !== 'function') {
      return null;
    }
    return { createSprite: protocol.createSprite.bind(protocol) as RuntimeProtocol['createSprite'] };
  }

  private handleRuntimeEvent(event: WasmRuntimeEvent): void {
    if (event.type === 'spriteAdded') {
      emitWasmEvent('spriteAdded', {});
      return;
    }

    if (this.isRuntimeEventType(event.type)) {
      const browserEventName = RUNTIME_EVENT_BROWSER_NAMES[event.type];
      const detail = this.isRecord(event.data) ? event.data : {};
      if (event.type === 'wallDrawn' || event.type === 'wallMoved' || event.type === 'lightMoved'
        || event.type === 'polygonCreated' || event.type === 'measurementComplete'
        || event.type === 'textSpriteClick' || event.type === 'tokenDoubleClick'
        || event.type === 'spriteOperationCompleted' || event.type === 'spriteDragPreview'
        || event.type === 'spriteResizePreview' || event.type === 'spriteRotatePreview') {
        const { frameTableId, hydratedTableId } = this.status;
        if (frameTableId && frameTableId === hydratedTableId) {
          this.emitRuntimeBrowserEvent(browserEventName, { ...detail, tableId: frameTableId });
        }
        return;
      }
      this.emitRuntimeBrowserEvent(browserEventName, detail);
      return;
    }

    logger.warn('[WasmRuntime] Ignoring unknown WASM runtime event', { type: event.type });
  }

  private emitRuntimeBrowserEvent<K extends RuntimeBrowserEventName>(
    type: K,
    detail: Record<string, unknown>,
  ): void {
    emitWasmEvent(type, detail as WasmEventMap[K]);
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  private isRuntimeEventType(value: unknown): value is keyof typeof RUNTIME_EVENT_BROWSER_NAMES {
    return typeof value === 'string' && value in RUNTIME_EVENT_BROWSER_NAMES;
  }
}
