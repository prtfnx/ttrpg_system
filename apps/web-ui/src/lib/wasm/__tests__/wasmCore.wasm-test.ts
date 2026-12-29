/**
 * Real-browser WASM integration tests.
 *
 * These run via Vitest browser mode (Playwright / Chromium) so the generated
 * browser ESM module and WASM binary are loaded through the same source path
 * used by the app runtime.
 *
 * Prerequisites:
 *   1. Build WASM first:  .\scripts\build-wasm.ps1
 *   2. Run tests:          pnpm vitest run --project browser
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import initWasm, {
  PlanningManager,
  RenderEngine,
  TableSync,
  calculate_asset_hash,
  version,
} from '../generated/ttrpg_rust_core';
import { normalizeTableSnapshot } from '../tableSnapshot';
import { WasmRuntime } from '../runtime/WasmRuntime';
import { emitProtocolEvent } from '../../websocket/protocolEvents';
import { useGameStore } from '@/store';

beforeAll(async () => {
  await initWasm({ module_or_path: new URL('../generated/ttrpg_rust_core_bg.wasm', import.meta.url) });
});

function readPixel(canvas: HTMLCanvasElement, x: number, y: number): number[] {
  const gl = canvas.getContext('webgl2');
  if (!gl) throw new Error('WebGL2 context unavailable');
  const pixel = new Uint8Array(4);
  gl.readPixels(x, canvas.height - y - 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
  return [...pixel];
}

function brightness(pixel: number[]): number {
  return pixel[0] + pixel[1] + pixel[2];
}

async function createLoadedImage(width: number, height: number): Promise<HTMLImageElement> {
  const source = document.createElement('canvas');
  source.width = width;
  source.height = height;
  const image = new Image();
  const loaded = new Promise<void>((resolve, reject) => {
    image.onload = () => resolve();
    image.onerror = () => reject(new Error('Failed to create test image'));
  });
  image.src = source.toDataURL('image/png');
  await loaded;
  return image;
}

function hydrateEmptyTable(engine: RenderEngine, tableId: string): void {
  const snapshot = normalizeTableSnapshot({ table_data: {
    table_id: tableId, table_name: 'Test table', width: 200, height: 200,
    scale: 1, grid_cell_px: 50, cell_distance: 5, distance_unit: 'ft', layers: {},
  } });
  engine.handle_table_data(snapshot.renderer);
}

describe('WASM module (real browser)', () => {
  it('keeps the ruler usable after switching tables without completing the old line', () => {
    const canvas = document.createElement('canvas');
    canvas.width = 200;
    canvas.height = 200;
    const engine = new RenderEngine(canvas);
    const handler = vi.fn();
    try {
      hydrateEmptyTable(engine, '550e8400-e29b-41d4-a716-446655440037');
      engine.set_runtime_event_handler(handler);
      engine.set_input_mode_measurement();
      engine.handle_mouse_down_full(10, 20, false, true);
      engine.handle_mouse_move(40, 20);
      hydrateEmptyTable(engine, '550e8400-e29b-41d4-a716-446655440038');
      engine.set_camera(0, 0, 1);
      engine.handle_mouse_up(80, 20);
      expect(handler).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'measurementComplete' }));
      engine.handle_mouse_down_full(30, 20, false, true);
      engine.handle_mouse_move(130, 20);
      engine.handle_mouse_up(130, 20);
      expect(handler).toHaveBeenCalledWith(expect.objectContaining({
        type: 'measurementComplete', data: expect.objectContaining({ distance: 100, gridUnits: 2 }),
      }));
    } finally {
      engine.free();
    }
  });

  it('resumes the ruler after panning without finishing the interrupted drag', () => {
    const engine = new RenderEngine(document.createElement('canvas'));
    const handler = vi.fn();
    try {
      hydrateEmptyTable(engine, '550e8400-e29b-41d4-a716-446655440039');
      engine.set_runtime_event_handler(handler);
      engine.set_camera(0, 0, 1);
      engine.set_input_mode_measurement();
      engine.handle_mouse_down_full(10, 20, false, true);
      engine.start_camera_pan(40, 20);
      engine.handle_mouse_move(70, 20);
      engine.handle_mouse_up(70, 20);
      engine.handle_mouse_up(75, 20);
      expect(handler).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'measurementComplete' }));
      engine.handle_mouse_down_full(30, 20, false, true);
      engine.handle_mouse_move(80, 20);
      engine.handle_mouse_up(80, 20);
      expect(handler).toHaveBeenCalledWith(expect.objectContaining({
        type: 'measurementComplete', data: expect.objectContaining({ distance: 50 }),
      }));
    } finally {
      engine.free();
    }
  });

  it('reports ruler squares separately from feet on a five-foot grid', () => {
    const canvas = document.createElement('canvas');
    canvas.width = 200;
    canvas.height = 200;
    const engine = new RenderEngine(canvas);
    const handler = vi.fn();
    try {
      hydrateEmptyTable(engine, '550e8400-e29b-41d4-a716-446655440036');
      engine.set_runtime_event_handler(handler);
      engine.set_camera(0, 0, 1);
      engine.set_input_mode_measurement();
      engine.handle_mouse_down_full(10, 20, false, true);
      engine.handle_mouse_move(135, 20);
      engine.handle_mouse_up(135, 20);
      expect(handler).toHaveBeenCalledWith(expect.objectContaining({
        type: 'measurementComplete',
        data: expect.objectContaining({ distance: 125, gridUnits: 2.5, gameUnits: 12.5, feet: 12.5 }),
      }));
    } finally {
      engine.free();
    }
  });

  it('routes a rectangle from real mouse-up without borrowing the renderer recursively', async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 220; canvas.height = 140;
    document.body.append(canvas);
    const runtime = new WasmRuntime();
    const tableId = '550e8400-e29b-41d4-a716-446655440035';
    const previous = useGameStore.getState();
    const createSprite = vi.fn();
    try {
      runtime.start();
      runtime.setProtocol({ createSprite });
      const engine = await runtime.attachCanvas(canvas, { userId: 1, role: 'owner', activeLayer: 'tokens' });
      useGameStore.setState({ activeTableId: tableId });
      emitProtocolEvent('table-response', { table_data: {
        table_id: tableId, table_name: 'Shapes', width: 200, height: 120, scale: 1, layers: {},
      } });
      await vi.waitFor(() => expect(runtime.status.frameTableId).toBe(tableId));
      engine.set_input_mode_create_rectangle();
      engine.handle_mouse_down_full(20, 20, false, false);
      engine.handle_mouse_move(90, 80);
      engine.handle_mouse_up(90, 80);
      await Promise.resolve();
      expect(createSprite).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        table_id: tableId, sprite_id: expect.stringMatching(/^[0-9a-f-]{36}$/), obstacle_type: 'rectangle',
      }));
      expect(engine.get_layer_sprite_count('tokens')).toBe(0);
    } finally {
      runtime.dispose(); canvas.remove();
      useGameStore.setState(previous);
    }
  });

  it('cancels an in-progress drag when the next table has a sprite with the same ID', () => {
    const canvas = document.createElement('canvas');
    canvas.width = 200;
    canvas.height = 200;
    const engine = new RenderEngine(canvas);
    const load = (tableId: string) => {
      const snapshot = normalizeTableSnapshot({ table_data: {
        table_id: tableId, table_name: 'Drag scope', width: 200, height: 200, scale: 1,
        layers: { tokens: { token: { sprite_id: 'token', position: [20, 20], width: 30, height: 30 } } },
      } });
      engine.handle_table_data(snapshot.renderer);
    };
    const events: string[] = [];
    try {
      engine.set_runtime_event_handler((event: { type: string }) => events.push(event.type));
      engine.set_gm_mode(true);
      load('550e8400-e29b-41d4-a716-446655440011');
      engine.set_input_mode_select();
      expect(engine.handle_mouse_down_full(30, 30, false, true)).toBe('token');
      engine.handle_mouse_move(45, 45);
      expect(events).toContain('spriteDragPreview');
      load('550e8400-e29b-41d4-a716-446655440012');
      events.length = 0;
      engine.handle_mouse_move(60, 60);
      engine.handle_mouse_up(60, 60);
      expect(engine.get_selected_sprites()).toEqual([]);
      expect(events).not.toContain('spriteDragPreview');
      expect(events).not.toContain('spriteOperationCompleted');
    } finally {
      engine.free();
    }
  });

  it('plans with configured units, terrain, blockers and the submitted snapped endpoint', () => {
    const planner = new PlanningManager(64, 5 / 64);
    try {
      const config = { grid_size: 50, ft_per_unit: 0.2, snap_to_cell: true,
        diagonal_rule: 'standard', bounds: [200, 200], difficult_cells: [[1, 0]] };
      expect(planner.configure(JSON.stringify(config))).toBe(true);
      expect(planner.measure_ft(25, 25, 175, 25)).toBeCloseTo(40);
      expect(planner.start_ghost('hero', 25, 25, 160, 20, 35)).toBeCloseTo(30);
      const terrainDetour = planner.get_ghost('hero');
      expect(terrainDetour).toMatchObject({ preview_x: 175, preview_y: 25 });
      expect(terrainDetour.path.length).toBeGreaterThan(2);
      expect(terrainDetour.path.at(-1)).toEqual([175, 25]);
      expect(planner.configure(JSON.stringify({ ...config, difficult_cells: [] }))).toBe(true);
      planner.set_walls(JSON.stringify([{ x1: 75, y1: 0, x2: 75, y2: 120,
        is_door: false, door_open: false }]));
      expect(planner.start_ghost('hero', 25, 25, 160, 20, 50)).toBeGreaterThan(30);
      const detour = planner.get_ghost('hero');
      expect(detour.path.length).toBeGreaterThan(2);
      expect(detour.path.at(-1)).toEqual([175, 25]);
      planner.set_walls(JSON.stringify([{ x1: 75, y1: 0, x2: 75, y2: 200,
        is_door: false, door_open: false }]));
      expect(planner.start_ghost('hero', 25, 25, 160, 20, 50)).toBe(Infinity);
      expect(planner.get_ghost('hero')).toBeNull();

      planner.set_walls(JSON.stringify([{ x1: 75, y1: 0, x2: 75, y2: 200,
        is_door: true, door_open: false, direction: 'right' }]));
      expect(planner.start_ghost('hero', 25, 25, 160, 20, 50)).toBe(Infinity);
      expect(planner.start_ghost('hero', 175, 25, 25, 25, 50)).toBeCloseTo(30);
      planner.set_walls(JSON.stringify([{ x1: 75, y1: 0, x2: 75, y2: 200,
        is_door: true, door_open: true, direction: 'right' }]));
      expect(planner.start_ghost('hero', 25, 25, 160, 20, 50)).toBeCloseTo(30);
    } finally { planner.free(); }
  });

  it('renders accepted grid sizes above 200 pixels after live application', () => {
    const canvas = document.createElement('canvas');
    canvas.width = 600; canvas.height = 400;
    document.body.append(canvas);
    const engine = new RenderEngine(canvas);
    try {
      for (const size of [201, 300, 500]) {
        engine.handle_table_data(normalizeTableSnapshot({ table_data: {
          table_id: '550e8400-e29b-41d4-a716-446655440099', table_name: 'Grid units',
          width: 1000, height: 1000, scale: 1, grid_cell_px: size,
          cell_distance: 5, distance_unit: 'ft', layers: {},
        } }).renderer);
        // TableSyncService applies the published size after snapshot hydration.
        engine.set_grid_size(size);
        engine.set_grid_enabled(true);
        engine.set_background_color('#000000');
        engine.render();
        const gridPixel = Math.max(
          brightness(readPixel(canvas, size - 1, 80)), brightness(readPixel(canvas, size, 80)),
        );
        expect(gridPixel).toBeGreaterThan(brightness(readPixel(canvas, size + 10, 80)));
        if (size > 201) {
          expect(brightness(readPixel(canvas, 199, 80))).toBe(0);
          expect(brightness(readPixel(canvas, 200, 80))).toBe(0);
        }
      }
    } finally {
      engine.free();
      canvas.remove();
    }
  });

  it('clears a deleted scene and cannot restore it after real renderer reattachment', async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 220; canvas.height = 140;
    document.body.append(canvas);
    const runtime = new WasmRuntime();
    const tableId = '550e8400-e29b-41d4-a716-446655440029';
    const nextId = '550e8400-e29b-41d4-a716-446655440030';
    const payload = (id: string) => ({ table_data: {
      table_id: id, table_name: 'Deletion lifecycle', width: 200, height: 120,
      scale: 1, grid_enabled: false,
      layers: { tokens: [{ sprite_id: 'retired-token', coord_x: 20, coord_y: 50, width: 20, height: 20 }] },
      walls: [{ wall_id: 'retired-wall', x1: 50, y1: 20, x2: 50, y2: 100,
        blocks_light: true, blocks_sight: true }],
    } });
    const previous = useGameStore.getState();
    try {
      runtime.start();
      await runtime.attachCanvas(canvas, { userId: 1, role: 'owner', activeLayer: 'tokens' });
      useGameStore.setState({ activeTableId: tableId });
      emitProtocolEvent('table-response', payload(tableId));
      await vi.waitFor(() => expect(runtime.status.frameTableId).toBe(tableId));
      const engine = runtime.getRenderEngine()!;
      expect(engine.get_layer_sprite_count('tokens')).toBe(1);
      expect(engine.get_wall_ids()).toEqual(['retired-wall']);
      // The protocol clears the active pointer before notifying runtime owners.
      useGameStore.setState({ activeTableId: null, sprites: [], walls: [] });
      emitProtocolEvent('table-deleted', { table_id: tableId });
      engine.render();
      expect(engine.get_layer_sprite_count('tokens')).toBe(0);
      expect(engine.get_sprite_position('retired-token')).toBeUndefined();
      expect(engine.get_wall_ids()).toEqual([]);
      expect(runtime.status.hydratedTableId).toBeNull();
      expect(runtime.status.frameTableId).toBeNull();
      expect(runtime.captureActiveTableThumbnail(tableId, 100, 100)).toBeNull();

      runtime.detachCanvas();
      await runtime.attachCanvas(canvas, { userId: 1, role: 'owner', activeLayer: 'tokens' });
      emitProtocolEvent('table-response', payload(tableId));
      expect(runtime.status.hydratedTableId).toBeNull();
      expect(runtime.getRenderEngine()?.get_layer_sprite_count('tokens')).toBe(0);
      useGameStore.setState({ activeTableId: nextId });
      emitProtocolEvent('table-response', payload(nextId));
      await vi.waitFor(() => expect(runtime.status.frameTableId).toBe(nextId));
      expect(runtime.getRenderEngine()?.get_layer_sprite_count('tokens')).toBe(1);
    } finally {
      runtime.dispose(); canvas.remove();
      useGameStore.setState(previous);
    }
  });
  it('accepts a Python-serialized table only after canonical DTO conversion', () => {
    const snapshot = normalizeTableSnapshot({
      table_data: {
        table_id: '550e8400-e29b-41d4-a716-446655440000',
        table_name: 'Boundary fixture',
        width: 1000,
        height: 800,
        scale: [1, 1],
        position: [12, -4],
        grid_cell_px: 70,
        cell_distance: 5,
        distance_unit: 'ft',
        grid_enabled: false,
        snap_to_grid: true,
        layers: {
          tokens: {
            '1': {
              sprite_id: 'fixture-sprite',
              position: [0, 15],
              texture_path: null,
              scale_x: 1,
              scale_y: 1,
              width: 50,
              height: 50,
              controlled_by: [1],
            },
          },
        },
        walls: [{ wall_id: 'wall-1', x1: 0, y1: 0, x2: 10, y2: 10 }],
      },
    });
    const tableSync = new TableSync();
    try {
      expect(() => tableSync.handle_table_data(snapshot.renderer)).not.toThrow();
      expect(tableSync.get_table_id()).toBe(snapshot.renderer.table_id);
      expect(tableSync.get_sprites()).toEqual([
        expect.objectContaining({ sprite_id: 'fixture-sprite', coord_x: 0, coord_y: 15 }),
      ]);
    } finally {
      tableSync.free();
    }
  });

  it.each(['load', 'error', 'dispose'])('releases texture callbacks after %s', async (outcome) => {
    const onload = vi.spyOn(HTMLImageElement.prototype, 'onload', 'set');
    const deleteTexture = vi.spyOn(WebGL2RenderingContext.prototype, 'deleteTexture');
    const engine = new RenderEngine(document.createElement('canvas'));
    let disposed = false;
    try {
      const images = [...new Set(onload.mock.contexts)] as HTMLImageElement[];
      expect(images.length).toBeGreaterThan(0);
      const image = images[0];
      expect(image.onload).not.toBeNull();
      if (outcome === 'load') {
        image.src = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aY1cAAAAASUVORK5CYII=';
        await vi.waitFor(() => expect(image.onload).toBeNull());
        engine.render();
      } else if (outcome === 'error') {
        image.onerror?.call(image, new Event('error'));
        engine.render();
      } else {
        engine.free();
        disposed = true;
      }
      for (const pending of images) {
        expect(pending.onload).toBeNull();
        expect(pending.onerror).toBeNull();
      }
      if (!disposed) {
        engine.free();
        disposed = true;
      }
      expect(deleteTexture).toHaveBeenCalled();
    } finally {
      if (!disposed) engine.free();
      onload.mockRestore();
      deleteTexture.mockRestore();
    }
  });

  it('reports unavailable WebGL without poisoning the WASM module', () => {
    const canvas = document.createElement('canvas');
    const context = vi.spyOn(canvas, 'getContext').mockReturnValue(null);
    try {
      expect(() => new RenderEngine(canvas)).toThrow('WebGL2 is unavailable');
    } finally {
      context.mockRestore();
    }
    const engine = new RenderEngine(document.createElement('canvas'));
    engine.render();
    engine.free();
  });

  it('keeps rendering after malformed UTF-8 colors arrive from a table', () => {
    const canvas = document.createElement('canvas');
    canvas.width = 400;
    canvas.height = 400;
    const engine = new RenderEngine(canvas);
    try {
      for (const color of ['💥aa', '#💥aa', 'a💥a', 'ééé']) {
        engine.handle_table_data({
          table_id: 'color-regression', table_name: 'Colors', width: 1000, height: 1000, scale: 1,
          layers: { tokens: [{
            sprite_id: 'light-token', texture_path: '', coord_x: 100, coord_y: 100,
            scale_x: 1, scale_y: 1, layer: 'tokens', width: 50, height: 50,
            aura_radius: 100, aura_color: color,
          }] },
        });
        engine.set_background_color(color);
        engine.set_shape_style(color, 1, true);
        engine.render();
        expect(engine.get_active_table_id()).toBe('color-regression');
        expect(engine.get_layer_sprite_count('tokens')).toBe(1);
      }
      engine.set_background_color('#123456');
      engine.render();
    } finally {
      engine.free();
    }
  });

  it('rejects an invalid snapshot before replacing the visible table', () => {
    const engine = new RenderEngine(document.createElement('canvas'));
    try {
      const valid = normalizeTableSnapshot({ table_data: {
        table_id: '550e8400-e29b-41d4-a716-446655440011', table_name: 'Stable', width: 200, height: 200,
        scale: 1, grid_cell_px: 50, cell_distance: 5, distance_unit: 'ft',
        layers: { tokens: {} },
      } });
      engine.handle_table_data(valid.renderer);

      expect(() => engine.handle_table_data({
        ...valid.renderer,
        table_id: '550e8400-e29b-41d4-a716-446655440012',
        layers: { unknown_layer: [] },
      })).toThrow(/Unknown renderer layer/);
      expect(engine.get_active_table_id()).toBe('550e8400-e29b-41d4-a716-446655440011');
    } finally {
      engine.free();
    }
  });

  it('renders a bounded table plane without map imagery or a grid', () => {
    const canvas = document.createElement('canvas');
    canvas.width = 240;
    canvas.height = 160;
    const engine = new RenderEngine(canvas);
    try {
      const snapshot = normalizeTableSnapshot({ table_data: {
        table_id: '550e8400-e29b-41d4-a716-446655440010',
        table_name: 'Surface fallback',
        width: 100,
        height: 100,
        scale: 1,
        grid_enabled: false,
        layers: {},
      } });
      engine.handle_table_data(snapshot.renderer);
      engine.set_grid_enabled(false);
      engine.set_background_color('#204060');
      engine.render();

      const insideTable = readPixel(canvas, 50, 50);
      const outsideTable = readPixel(canvas, 180, 120);
      expect(insideTable.slice(0, 3)).toEqual([32, 64, 96]);
      expect(brightness(insideTable)).toBeGreaterThan(brightness(outsideTable) + 100);
    } finally {
      engine.free();
    }
  });

  it('captures a nonblank fitted thumbnail of the complete table', () => {
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 180;
    const engine = new RenderEngine(canvas);
    const tableId = '550e8400-e29b-41d4-a716-446655440014';
    try {
      const snapshot = normalizeTableSnapshot({ table_data: {
        table_id: tableId,
        table_name: 'Wide thumbnail fixture',
        width: 400,
        height: 100,
        scale: 1,
        grid_enabled: false,
        background_color_hex: '#204060',
        layers: {},
      } });
      engine.handle_table_data(snapshot.renderer);
      engine.set_grid_enabled(false);
      engine.set_background_color('#204060');
      engine.set_camera(300, 0, 3);
      engine.render();

      const pixels = engine.capture_active_table_thumbnail(tableId, 320, 180);
      expect(pixels).toHaveLength(320 * 180 * 4);

      const pixelAt = (x: number, y: number) => {
        const offset = (y * 320 + x) * 4;
        return [...pixels.slice(offset, offset + 4)];
      };
      const center = pixelAt(160, 90);
      const leftInside = pixelAt(14, 90);
      const topLetterbox = pixelAt(160, 10);
      expect(center.slice(0, 3)).toEqual([32, 64, 96]);
      expect(leftInside.slice(0, 3)).toEqual([32, 64, 96]);
      expect(brightness(center)).toBeGreaterThan(brightness(topLetterbox) + 100);

      // Capture restores the interactive camera and submits its frame again.
      expect(readPixel(canvas, 10, 90).slice(0, 3)).toEqual([32, 64, 96]);
      expect(readPixel(canvas, 319, 90).slice(0, 3)).not.toEqual([32, 64, 96]);
    } finally {
      engine.free();
    }
  });

  it('reports renderer-owned counters for a real submitted frame', () => {
    const canvas = document.createElement('canvas');
    canvas.width = 240;
    canvas.height = 160;
    const engine = new RenderEngine(canvas);
    try {
      const snapshot = normalizeTableSnapshot({ table_data: {
        table_id: '550e8400-e29b-41d4-a716-446655440013',
        table_name: 'Diagnostics fixture',
        width: 200,
        height: 120,
        scale: 1,
        grid_enabled: false,
        layers: {
          tokens: {
            first: { sprite_id: 'first', position: [20, 20], width: 20, height: 20 },
            second: { sprite_id: 'second', position: [60, 20], width: 20, height: 20 },
          },
        },
      } });
      engine.handle_table_data(snapshot.renderer);

      engine.render();
      const first = engine.get_render_diagnostics();
      expect(first).toMatchObject({
        frameNumber: 1,
        spritesConsidered: 2,
        spritesDrawn: 2,
        spritesCulled: 0,
        occlusionRevision: 1,
        occlusionRebuilds: 1,
      });
      expect(first.drawCalls).toBeGreaterThanOrEqual(4);
      expect(first.bufferUploads).toBeGreaterThanOrEqual(first.drawCalls);
      expect(first.residentTextures).toBeGreaterThanOrEqual(3);
      expect(first.estimatedTextureBytes).toBeGreaterThanOrEqual(24 * 1024 * 1024);

      engine.render();
      expect(engine.get_render_diagnostics()).toMatchObject({
        frameNumber: 2,
        occlusionRevision: 1,
        occlusionRebuilds: 1,
      });
    } finally {
      engine.free();
    }
  });

  it('retains authoritative paint buffers across unchanged WebGL frames', () => {
    const canvas = document.createElement('canvas');
    canvas.width = 240;
    canvas.height = 160;
    const tableId = '550e8400-e29b-41d4-a716-446655440014';
    const object = {
      id: 'dd830253-e2bf-4a92-9862-eabe85f79c99',
      table_id: tableId,
      kind: 'rectangle',
      geometry: { kind: 'rectangle', width: 40, height: 30 },
      transform: { x: 20, y: 20, scale_x: 1, scale_y: 1 },
      style: { stroke_rgba: [1, 0, 0, 1], width: 4, fill_rgba: [0, 1, 0, 0.5] },
      created_by: 1,
      version: 1,
      z_order: 1,
      created_at: '2026-09-29T00:00:00Z',
      updated_at: '2026-09-29T00:00:00Z',
    };
    const deleteBuffer = vi.spyOn(WebGL2RenderingContext.prototype, 'deleteBuffer');
    const engine = new RenderEngine(canvas);
    try {
      hydrateEmptyTable(engine, tableId);
      expect(engine.paint_replace_object_snapshot(tableId, 1, JSON.stringify([object]))).toBe(true);
      expect(engine.paint_object_mesh_rebuild_count()).toBe(1);

      engine.render();
      const first = engine.get_render_diagnostics();
      engine.render();
      const unchanged = engine.get_render_diagnostics();

      expect(first.bufferUploads).toBeGreaterThanOrEqual(unchanged.bufferUploads + 2);
      expect(engine.paint_object_mesh_rebuild_count()).toBe(1);

      const deletesBeforeUpdate = deleteBuffer.mock.calls.length;
      const updated = {
        ...object,
        version: 2,
        transform: { ...object.transform, x: 30 },
        updated_at: '2026-09-29T00:01:00Z',
      };
      expect(engine.paint_upsert_object(tableId, 2, JSON.stringify(updated))).toBe(true);
      expect(deleteBuffer.mock.calls.length).toBe(deletesBeforeUpdate + 2);
      expect(engine.paint_object_mesh_rebuild_count()).toBe(2);
      engine.render();
      expect(engine.get_render_diagnostics().bufferUploads)
        .toBeGreaterThanOrEqual(unchanged.bufferUploads + 2);

      const deletesBeforeRemoval = deleteBuffer.mock.calls.length;
      expect(engine.paint_remove_object(tableId, 3, object.id, 2)).toBe(true);
      expect(deleteBuffer.mock.calls.length).toBe(deletesBeforeRemoval + 2);
    } finally {
      engine.free();
      deleteBuffer.mockRestore();
    }
  });

  it('renders replaceable paint drafts without mutating the committed scene', () => {
    const canvas = document.createElement('canvas');
    canvas.width = 240;
    canvas.height = 160;
    const tableId = '550e8400-e29b-41d4-a716-446655440014';
    const draft = {
      id: 'dd830253-e2bf-4a92-9862-eabe85f79c99',
      kind: 'freehand',
      geometry: { kind: 'freehand', points: [{ x: 20, y: 20, pressure: 0.5 }] },
      transform: { x: 0, y: 0, scale_x: 1, scale_y: 1 },
      style: { stroke_rgba: [1, 0, 0, 1], width: 8, fill_rgba: null },
    };
    const engine = new RenderEngine(canvas);
    try {
      hydrateEmptyTable(engine, tableId);
      expect(engine.paint_replace_object_snapshot(tableId, 0, '[]')).toBe(true);
      expect(engine.paint_set_draft(tableId, 'local', JSON.stringify(draft))).toBe(true);
      expect(engine.paint_draft_count()).toBe(1);
      expect(engine.paint_object_count()).toBe(0);
      expect(engine.paint_object_mesh_rebuild_count()).toBe(0);
      engine.render();

      const moved = {
        ...draft,
        geometry: { kind: 'freehand', points: [
          { x: 20, y: 20, pressure: 0.5 },
          { x: 60, y: 50, pressure: 1 },
        ] },
      };
      expect(engine.paint_set_draft(tableId, 'local', JSON.stringify(moved))).toBe(true);
      expect(engine.paint_draft_count()).toBe(1);
      engine.render();
      expect(engine.paint_clear_draft('local')).toBe(true);
      expect(engine.paint_draft_count()).toBe(0);
    } finally {
      engine.free();
    }
  });

  it('hit-tests paint handles in stable screen space and clears stale selection', () => {
    const canvas = document.createElement('canvas');
    canvas.width = 240;
    canvas.height = 160;
    const tableId = '550e8400-e29b-41d4-a716-446655440014';
    const object = {
      id: 'dd830253-e2bf-4a92-9862-eabe85f79c99',
      table_id: tableId,
      kind: 'line',
      geometry: {
        kind: 'line',
        start: { x: 0, y: 0, pressure: 1 },
        end: { x: 40, y: 0, pressure: 1 },
      },
      transform: { x: 20, y: 20, scale_x: 1, scale_y: 1 },
      style: { stroke_rgba: [1, 0, 0, 1], width: 4, fill_rgba: null },
      created_by: 1,
      version: 1,
      z_order: 1,
      created_at: '2026-09-30T00:00:00Z',
      updated_at: '2026-09-30T00:00:00Z',
    };
    const engine = new RenderEngine(canvas);
    try {
      hydrateEmptyTable(engine, tableId);
      expect(engine.paint_replace_object_snapshot(tableId, 1, JSON.stringify([object]))).toBe(true);
      expect(engine.paint_select_object(object.id)).toBe(true);
      expect(engine.paint_selected_object_id()).toBe(object.id);
      expect(engine.paint_hit_test_handle(object.id, 61, 20, 2)).toBe('line-end');

      engine.set_camera(0, 0, 2);
      expect(engine.paint_hit_test_handle(object.id, 60.75, 20, 2)).toBe('line-end');
      expect(engine.paint_remove_object(tableId, 2, object.id, 1)).toBe(true);
      expect(engine.paint_selected_object_id()).toBeUndefined();
    } finally {
      engine.free();
    }
  });

  it('accounts for texture replacement, unload, budget, and renderer drop', async () => {
    const firstImage = await createLoadedImage(4, 3);
    const replacementImage = await createLoadedImage(2, 2);
    const deleteTexture = vi.spyOn(WebGL2RenderingContext.prototype, 'deleteTexture');
    const canvas = document.createElement('canvas');
    canvas.width = 240;
    canvas.height = 160;
    const engine = new RenderEngine(canvas);
    let freed = false;
    try {
      const baseline = engine.get_render_diagnostics();
      expect(baseline.estimatedTextureBytes).toBeGreaterThanOrEqual(4);
      expect(baseline.textureBudgetBytes).toBe(96 * 1024 * 1024);
      expect(baseline.textureOverBudgetBytes).toBe(0);

      engine.load_texture('accounted-texture', firstImage);
      const first = engine.get_render_diagnostics();
      expect(first.residentTextures).toBe(baseline.residentTextures + 1);
      expect(first.estimatedTextureBytes).toBe(baseline.estimatedTextureBytes + 4 * 3 * 4);

      const uploadTexture = vi.spyOn(WebGL2RenderingContext.prototype, 'texImage2D');
      const deletesBeforeFailedUpload = deleteTexture.mock.calls.length;
      uploadTexture.mockImplementationOnce(() => {
        throw new Error('synthetic upload failure');
      });
      expect(() => engine.load_texture('accounted-texture', replacementImage)).toThrow();
      expect(engine.get_render_diagnostics()).toMatchObject({
        residentTextures: first.residentTextures,
        estimatedTextureBytes: first.estimatedTextureBytes,
      });
      expect(deleteTexture.mock.calls.length).toBe(deletesBeforeFailedUpload + 1);
      uploadTexture.mockRestore();

      const deletesBeforeReplacement = deleteTexture.mock.calls.length;
      engine.load_texture('accounted-texture', replacementImage);
      const replaced = engine.get_render_diagnostics();
      expect(replaced.residentTextures).toBe(first.residentTextures);
      expect(replaced.estimatedTextureBytes).toBe(baseline.estimatedTextureBytes + 2 * 2 * 4);
      expect(deleteTexture.mock.calls.length).toBe(deletesBeforeReplacement + 1);

      expect(engine.unload_texture('accounted-texture')).toBe(true);
      expect(engine.get_render_diagnostics()).toMatchObject({
        residentTextures: baseline.residentTextures,
        estimatedTextureBytes: baseline.estimatedTextureBytes,
      });

      const residentBeforeDrop = engine.get_render_diagnostics().residentTextures;
      const deletesBeforeDrop = deleteTexture.mock.calls.length;
      engine.free();
      freed = true;
      expect(deleteTexture.mock.calls.length).toBe(deletesBeforeDrop + residentBeforeDrop);
    } finally {
      if (!freed) engine.free();
      deleteTexture.mockRestore();
    }
  });

  it('culls offscreen sprites while retaining text with unknown glyph bounds', () => {
    const canvas = document.createElement('canvas');
    canvas.width = 240;
    canvas.height = 160;
    const engine = new RenderEngine(canvas);
    const tokens: Record<string, {
      sprite_id: string;
      position: [number, number];
      width: number;
      height: number;
      is_text_sprite?: boolean;
      text_content?: string;
    }> = {
      visible: { sprite_id: 'visible', position: [20, 20], width: 20, height: 20 },
    };
    for (let index = 0; index < 50; index += 1) {
      tokens[`offscreen-${index}`] = {
        sprite_id: `offscreen-${index}`,
        position: [1_000 + index * 25, 1_000],
        width: 20,
        height: 20,
      };
    }

    try {
      const snapshot = normalizeTableSnapshot({ table_data: {
        table_id: '550e8400-e29b-41d4-a716-446655440016',
        table_name: 'Culling fixture',
        width: 3_000,
        height: 2_000,
        scale: 1,
        grid_enabled: false,
        layers: { tokens },
      } });
      engine.handle_table_data(snapshot.renderer);
      engine.add_sprite_to_layer('tokens', {
        id: 'offscreen-text', table_id: snapshot.renderer.table_id,
        world_x: 1_000, world_y: 1_000, width: 20, height: 20,
        scale_x: 1, scale_y: 1, rotation: 0, layer: 'tokens',
        texture_id: '', tint_color: [1, 1, 1, 1],
        is_text_sprite: true, text_content: 'Bounds pending',
      });
      engine.render();

      expect(engine.get_render_diagnostics()).toMatchObject({
        spritesConsidered: 52,
        spritesDrawn: 2,
        spritesCulled: 50,
      });

      engine.set_camera(950, 950, 1);
      engine.render();
      expect(engine.get_render_diagnostics()).toMatchObject({
        spritesConsidered: 52,
        spritesDrawn: 10,
        spritesCulled: 42,
      });

      engine.set_camera(1_000, 1_000, 2);
      engine.render();
      expect(engine.get_render_diagnostics()).toMatchObject({
        spritesConsidered: 52,
        spritesDrawn: 7,
        spritesCulled: 45,
      });
    } finally {
      engine.free();
    }
  });

  it('uploads immutable quad indices once while rendering each quad variant', () => {
    const bufferData = vi.spyOn(WebGL2RenderingContext.prototype, 'bufferData');
    const canvas = document.createElement('canvas');
    canvas.width = 240;
    canvas.height = 160;
    const engine = new RenderEngine(canvas);
    const staticElementUploads = (): number => bufferData.mock.calls.filter(
      ([target, , usage]) => target === WebGL2RenderingContext.ELEMENT_ARRAY_BUFFER
        && usage === WebGL2RenderingContext.STATIC_DRAW,
    ).length;

    try {
      expect(staticElementUploads()).toBe(1);
      const snapshot = normalizeTableSnapshot({ table_data: {
        table_id: '550e8400-e29b-41d4-a716-446655440014',
        table_name: 'Quad pipeline fixture',
        width: 200,
        height: 120,
        scale: 1,
        grid_enabled: false,
        layers: {
          tokens: {
            textured: {
              sprite_id: 'textured', position: [20, 20], width: 30, height: 30,
              texture_path: 'font_atlas',
            },
            shape: {
              sprite_id: 'shape', position: [70, 20], width: 30, height: 30,
              obstacle_type: 'rectangle', tint_color: [0.2, 0.7, 0.3, 1],
            },
          },
        },
      } });
      engine.handle_table_data(snapshot.renderer);
      engine.set_gm_mode(true);
      engine.set_input_mode_select();
      expect(engine.handle_mouse_down_full(30, 30, false, true)).toBe('textured');

      engine.render();
      engine.render();

      expect(engine.get_selected_sprites()).toContain('textured');
      expect(staticElementUploads()).toBe(1);
      const gl = canvas.getContext('webgl2');
      expect(gl?.getError()).toBe(gl?.NO_ERROR);
    } finally {
      engine.free();
      bufferData.mockRestore();
    }
  });

  it('resolves lighting attributes and uniforms only during pipeline construction', () => {
    const getAttribLocation = vi.spyOn(WebGL2RenderingContext.prototype, 'getAttribLocation');
    const getUniformLocation = vi.spyOn(WebGL2RenderingContext.prototype, 'getUniformLocation');
    const canvas = document.createElement('canvas');
    canvas.width = 240;
    canvas.height = 160;
    const engine = new RenderEngine(canvas);

    try {
      hydrateEmptyTable(engine, '550e8400-e29b-41d4-a716-446655440015');
      engine.add_light('pipeline-light', 80, 60);
      const attribLookupsAfterConstruction = getAttribLocation.mock.calls.length;
      const uniformLookupsAfterConstruction = getUniformLocation.mock.calls.length;

      engine.render();
      engine.render();

      expect(engine.get_render_diagnostics()).toMatchObject({
        frameNumber: 2,
        activeLights: 1,
      });
      expect(getAttribLocation).toHaveBeenCalledTimes(attribLookupsAfterConstruction);
      expect(getUniformLocation).toHaveBeenCalledTimes(uniformLookupsAfterConstruction);
      const gl = canvas.getContext('webgl2');
      expect(gl?.getError()).toBe(gl?.NO_ERROR);
    } finally {
      engine.free();
      getAttribLocation.mockRestore();
      getUniformLocation.mockRestore();
    }
  });

  it('version() returns a semver string', () => {
    const v = version();
    expect(typeof v).toBe('string');
    expect(v.length).toBeGreaterThan(0);
    const parts = v.split('.');
    expect(parts.length).toBeGreaterThanOrEqual(3);
    parts.forEach(part => expect(part[0]).toMatch(/\d/));
  });

  it('batches sight and light sources against renderer-owned indexes', () => {
    const engine = new RenderEngine(document.createElement('canvas'));
    const sources = new Float32Array([25, 0, 100, 75, 100, 80]);
    try {
      hydrateEmptyTable(engine, '550e8400-e29b-41d4-a716-446655440030');
      expect(engine.compute_sight_visibility_polygons(sources)).toHaveLength(2);
      expect(engine.compute_light_visibility_polygons(sources)).toHaveLength(2);
      expect(engine.get_occlusion_revision()).toBe(1);
    } finally {
      engine.free();
    }
  });

  it('switches complete scenes and replays the active table after real WebGL context restoration', async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 220;
    canvas.height = 140;
    document.body.append(canvas);
    const runtime = new WasmRuntime();
    const tableA = '550e8400-e29b-41d4-a716-446655440021';
    const tableB = '550e8400-e29b-41d4-a716-446655440022';
    const tablePayload = (tableId: string, tokenId: string, x: number, background: string, auraRadius?: number) => ({
      table_data: {
        table_id: tableId,
        table_name: tokenId,
        width: 200,
        height: 120,
        scale: 1,
        grid_enabled: false,
        background_color_hex: background,
        walls: [{
          wall_id: `wall-${tokenId}`,
          table_id: tableId,
          x1: x + 30,
          y1: 20,
          x2: x + 30,
          y2: 100,
          blocks_light: true,
          blocks_sight: true,
        }],
        layers: {
          tokens: [{
            sprite_id: tokenId,
            texture_path: '',
            coord_x: x,
            coord_y: 50,
            scale_x: 1,
            scale_y: 1,
            width: 20,
            height: 20,
          }],
          light: auraRadius ? [{
            sprite_id: `light-${tokenId}`,
            texture_path: '__LIGHT__',
            layer: 'light',
            coord_x: x + 10,
            coord_y: 60,
            scale_x: 1,
            scale_y: 1,
            width: 20,
            height: 20,
            metadata: JSON.stringify({ radius: auraRadius, intensity: 2, color: '#ffffff', isOn: true }),
          }] : [],
        },
      },
    });

    try {
      runtime.start();
      await runtime.attachCanvas(canvas, { userId: 1, role: 'owner', activeLayer: 'tokens' });

      useGameStore.setState({ activeTableId: tableA });
      emitProtocolEvent('table-data-received', tablePayload(tableA, 'token-a', 20, '#203040'));
      await vi.waitFor(() => expect(runtime.status.frameTableId).toBe(tableA));
      expect(runtime.getRenderEngine()?.get_layer_sprite_count('tokens')).toBe(1);
      expect(runtime.getRenderEngine()?.get_sprite_position('token-a')).toBeDefined();
      const visibilityA = runtime.computeSightVisibilityPolygons(new Float32Array([30, 60, 80]));
      expect(visibilityA[0].length).toBeGreaterThan(32);

      useGameStore.setState({ activeTableId: tableB });
      emitProtocolEvent('table-data-received', tablePayload(tableB, 'token-b', 90, '#000000', 45));
      await vi.waitFor(() => expect(runtime.status.frameTableId).toBe(tableB));
      expect(runtime.getRenderEngine()?.get_active_table_id()).toBe(tableB);
      expect(runtime.getRenderEngine()?.get_sprite_position('token-a')).toBeUndefined();
      expect(runtime.getRenderEngine()?.get_sprite_position('token-b')).toBeDefined();
      const visibilityB = runtime.computeSightVisibilityPolygons(new Float32Array([100, 60, 80]));
      expect(visibilityB).not.toEqual(visibilityA);
      runtime.getRenderEngine()?.render();
      expect(brightness(readPixel(canvas, 100, 60))).toBeGreaterThan(brightness(readPixel(canvas, 190, 110)) + 20);

      const gl = canvas.getContext('webgl2');
      const contextControl = gl?.getExtension('WEBGL_lose_context');
      expect(contextControl).not.toBeNull();
      const contextLost = new Promise<void>(resolve => {
        canvas.addEventListener('webglcontextlost', () => resolve(), { once: true });
      });
      contextControl?.loseContext();
      await contextLost;
      await vi.waitFor(() => expect(runtime.status.isContextLost).toBe(true));
      expect(runtime.getRenderEngine()).toBeNull();
      expect(gl?.isContextLost()).toBe(true);

      const contextRestored = new Promise<void>(resolve => {
        canvas.addEventListener('webglcontextrestored', () => resolve(), { once: true });
      });
      // Chromium requires the loss event to finish and the context to enter
      // its restorable state before WEBGL_lose_context accepts restoration.
      await new Promise(resolve => setTimeout(resolve, 100));
      contextControl?.restoreContext();
      await contextRestored;
      await vi.waitFor(() => {
        expect(runtime.status.isContextLost).toBe(false);
        expect(runtime.status.frameTableId).toBe(tableB);
      }, { timeout: 5_000 });

      expect(runtime.getRenderEngine()?.get_active_table_id()).toBe(tableB);
      expect(runtime.getRenderEngine()?.get_layer_sprite_count('tokens')).toBe(1);
      expect(runtime.getRenderEngine()?.get_sprite_position('token-b')).toBeDefined();
      expect(runtime.computeSightVisibilityPolygons(new Float32Array([100, 60, 80])))
        .toEqual(visibilityB);
      runtime.getRenderEngine()?.render();
      expect(brightness(readPixel(canvas, 100, 60))).toBeGreaterThan(brightness(readPixel(canvas, 190, 110)) + 20);
    } finally {
      runtime.dispose();
      useGameStore.setState({ activeTableId: null, sprites: [] });
      canvas.remove();
    }
  }, 30_000);

  it('blocks player sight and light with read-only geometry without obstacle sprites', () => {
    const canvas = document.createElement('canvas'); canvas.width = 200; canvas.height = 200;
    const engine = new RenderEngine(canvas);
    const tableId = '550e8400-e29b-41d4-a716-446655440090';
    const sources = new Float32Array([60, 100, 90]);
    try {
      hydrateEmptyTable(engine, tableId);
      engine.set_background_color('#000000');
      engine.add_light_for_table('light', 60, 100, tableId);
      engine.set_light_color('light', 1, 1, 1, 1); engine.set_light_intensity('light', 2); engine.set_light_radius('light', 90);
      const open = engine.compute_sight_visibility_polygons(sources);
      expect(engine.replace_occlusion_geometry(tableId, JSON.stringify({
        schema_version: 1, valid: true, segments: [100, 0, 100, 200],
      }))).toBe(true);
      const blocked = engine.compute_sight_visibility_polygons(sources);
      expect(blocked).not.toEqual(open);
      expect(blocked[0].every((point: { x: number }) => point.x <= 100.001)).toBe(true);
      expect(engine.compute_light_visibility_polygons(sources)).toEqual(blocked);
      expect(engine.get_layer_sprite_count('obstacles')).toBe(0);
      expect(engine.selection_hit_test_sprite(100, 100)).toBeUndefined();
      engine.render();
      expect(brightness(readPixel(canvas, 80, 100))).toBeGreaterThan(brightness(readPixel(canvas, 130, 100)) + 20);
      expect(engine.replace_occlusion_geometry('other-table', '{bad')).toBe(false);
      expect(engine.compute_sight_visibility_polygons(sources)).toEqual(blocked);
      expect(engine.replace_occlusion_geometry(tableId, JSON.stringify({ schema_version: 1, valid: true, segments: [] }))).toBe(true);
      expect(engine.compute_sight_visibility_polygons(sources)).toEqual(open);
      engine.set_background_color('#ffffff');
      engine.set_dynamic_lighting_enabled(true);
      engine.add_fog_polygon('vision_player', [{ x: 60, y: 100 }, ...open[0]]);
      engine.render();
      const previousVisibility = brightness(readPixel(canvas, 70, 100));
      expect(previousVisibility).toBeGreaterThan(0);
      expect(engine.replace_occlusion_geometry(tableId, '{bad')).toBe(false);
      // The vision service replaces the footprint even when the query is empty.
      engine.add_fog_polygon('vision_player', [{ x: 60, y: 100 }]);
      engine.render();
      expect(brightness(readPixel(canvas, 70, 100))).toBeLessThan(previousVisibility);
      expect(engine.compute_sight_visibility_polygons(sources)).toEqual([]);
      expect(engine.compute_light_visibility_polygons(sources)).toEqual([]);
      hydrateEmptyTable(engine, '550e8400-e29b-41d4-a716-446655440091');
      expect(engine.compute_sight_visibility_polygons(sources)).toEqual(open);
    } finally { engine.free(); }
  });

  it('queries sight-blocking walls independently from light-blocking walls', () => {
    const engine = new RenderEngine(document.createElement('canvas'));
    const sources = new Float32Array([25, 50, 100]);
    try {
      expect(engine.add_wall(JSON.stringify({
        wall_id: 'sight-only', table_id: 'table-1',
        x1: 50, y1: 0, x2: 50, y2: 100,
        blocks_light: false, blocks_sight: true,
      }))).toBe(true);
      const sightBlocked = engine.compute_sight_visibility_polygons(sources);
      const lightOpen = engine.compute_light_visibility_polygons(sources);
      expect(sightBlocked[0].length).toBeGreaterThan(lightOpen[0].length);
      expect(engine.get_render_diagnostics()).toMatchObject({
        occlusionRevision: 1,
        occlusionRebuilds: 1,
      });

      expect(engine.update_wall('sight-only', JSON.stringify({
        blocks_light: true, blocks_sight: false,
      }))).toBe(true);
      const sightOpen = engine.compute_sight_visibility_polygons(sources);
      const lightBlocked = engine.compute_light_visibility_polygons(sources);
      expect(sightOpen[0]).toEqual(lightOpen[0]);
      expect(lightBlocked[0]).toEqual(sightBlocked[0]);
      expect(engine.get_render_diagnostics()).toMatchObject({
        occlusionRevision: 2,
        occlusionRebuilds: 2,
      });

      expect(engine.update_wall('sight-only', JSON.stringify({ x1: 12 }))).toBe(true);
      expect(engine.update_wall('sight-only', JSON.stringify({ x1: 14 }))).toBe(true);
      expect(engine.compute_light_visibility_polygons(sources)[0]).not.toEqual(lightBlocked[0]);
      expect(engine.get_render_diagnostics()).toMatchObject({
        occlusionRevision: 3,
        occlusionRebuilds: 3,
      });
    } finally {
      engine.free();
    }
  });

  it('updates obstacle-sprite visibility before the next render', () => {
    const engine = new RenderEngine(document.createElement('canvas'));
    const sources = new Float32Array([5, -10, 50]);
    try {
      hydrateEmptyTable(engine, '550e8400-e29b-41d4-a716-446655440001');
      engine.add_sprite_to_layer('obstacles', {
        id: 'line-1', table_id: '550e8400-e29b-41d4-a716-446655440001',
        world_x: 0, world_y: 0, width: 10, height: 4, scale_x: 1, scale_y: 1,
        rotation: 0, layer: 'obstacles', texture_id: '', tint_color: [1, 1, 1, 1],
        obstacle_type: 'line', polygon_vertices: [[0, 0], [10, 0]], shape_filled: false,
      });

      const before = engine.compute_sight_visibility_polygons(sources);
      expect(engine.get_occlusion_revision()).toBe(1);
      expect(engine.update_sprite_position('line-1', 5, 6)).toBe(true);
      expect(engine.rotate_sprite('line-1', 90)).toBe(true);
      const after = engine.compute_sight_visibility_polygons(sources);
      expect(after).not.toEqual(before);
      expect(engine.get_occlusion_revision()).toBe(2);
    } finally {
      engine.free();
    }
  });

  it('queries circular obstacle sprites through both internal indexes', () => {
    const engine = new RenderEngine(document.createElement('canvas'));
    try {
      hydrateEmptyTable(engine, '550e8400-e29b-41d4-a716-446655440002');
      engine.add_sprite_to_layer('obstacles', {
        id: 'circle-1', table_id: '550e8400-e29b-41d4-a716-446655440002',
        world_x: 10, world_y: 20, width: 40, height: 20, scale_x: 1, scale_y: 1,
        rotation: 0, layer: 'obstacles', texture_id: '', tint_color: [1, 1, 1, 1],
        obstacle_type: 'circle', shape_filled: false,
      });

      const sources = new Float32Array([30, 30, 100]);
      const sight = engine.compute_sight_visibility_polygons(sources);
      const light = engine.compute_light_visibility_polygons(sources);
      expect(sight).toEqual(light);
      expect(sight[0].length).toBeGreaterThan(32);
    } finally {
      engine.free();
    }
  });

  it('casts a wall shadow from either side of a point light', () => {
    const canvas = document.createElement('canvas');
    canvas.width = 200;
    canvas.height = 200;
    const engine = new RenderEngine(canvas);
    const tableId = '550e8400-e29b-41d4-a716-446655440003';
    try {
      const snapshot = normalizeTableSnapshot({ table_data: {
        table_id: tableId, table_name: 'Shadow test', width: 200, height: 200,
        scale: 1, grid_enabled: false, layers: {},
      } });
      engine.handle_table_data(snapshot.renderer);
      engine.set_background_color('#000000');
      expect(engine.add_wall(JSON.stringify({
        wall_id: 'wall-shadow', table_id: tableId,
        x1: 100, y1: 50, x2: 100, y2: 150,
        blocks_light: true, blocks_sight: true,
      }))).toBe(true);
      engine.add_light('light-shadow', 60, 100);
      engine.set_light_color('light-shadow', 1, 1, 1, 1);
      engine.set_light_intensity('light-shadow', 2);
      engine.set_light_radius('light-shadow', 90);

      engine.render();
      const litPixelBeforeIndexing = readPixel(canvas, 80, 100);
      const shadowPixelBeforeIndexing = readPixel(canvas, 130, 100);
      const litFromLeft = brightness(litPixelBeforeIndexing);
      const shadowFromLeft = brightness(shadowPixelBeforeIndexing);
      expect(litFromLeft).toBeGreaterThan(shadowFromLeft + 20);

      for (let index = 0; index < 20; index += 1) {
        const x = 1_000 + index * 256;
        expect(engine.add_wall(JSON.stringify({
          wall_id: `wall-remote-${index}`, table_id: tableId,
          x1: x, y1: 1_000, x2: x + 32, y2: 1_032,
          blocks_light: true, blocks_sight: true,
        }))).toBe(true);
      }
      engine.render();
      expect(readPixel(canvas, 80, 100)).toEqual(litPixelBeforeIndexing);
      expect(readPixel(canvas, 130, 100)).toEqual(shadowPixelBeforeIndexing);
      const indexedDiagnostics = engine.get_render_diagnostics();
      expect(indexedDiagnostics.shadowCandidates).toBeLessThan(
        indexedDiagnostics.shadowSegmentsTotal,
      );

      engine.update_light_position('light-shadow', 140, 100);
      engine.render();
      const litFromRight = brightness(readPixel(canvas, 120, 100));
      const shadowFromRight = brightness(readPixel(canvas, 70, 100));
      expect(litFromRight).toBeGreaterThan(shadowFromRight + 20);

      expect(engine.update_wall('wall-shadow', JSON.stringify({ direction: 'right' }))).toBe(true);
      engine.render();
      expect(brightness(readPixel(canvas, 70, 100))).toBeGreaterThan(shadowFromRight + 20);
      const sources = new Float32Array([60, 100, 90, 140, 100, 90]);
      const [blocked, allowed] = engine.compute_sight_visibility_polygons(sources);
      const onAxis = (point: { x: number; y: number }) => Math.abs(point.y - 100) < 0.001;
      expect(Math.max(...blocked.filter(onAxis).map((point: { x: number }) => point.x))).toBeCloseTo(100);
      expect(allowed.filter(onAxis).some((point: { x: number }) => point.x < 70)).toBe(true);
      expect(engine.compute_light_visibility_polygons(sources)).toEqual([blocked, allowed]);
      engine.update_light_position('light-shadow', 60, 100);
      engine.render();
      expect(readPixel(canvas, 130, 100)).toEqual(shadowPixelBeforeIndexing);
    } finally {
      engine.free();
    }
  });

  it('clears the stencil shadow mask between point lights', () => {
    const canvas = document.createElement('canvas');
    canvas.width = 200;
    canvas.height = 200;
    const engine = new RenderEngine(canvas);
    const tableId = '550e8400-e29b-41d4-a716-446655440004';
    try {
      const snapshot = normalizeTableSnapshot({ table_data: {
        table_id: tableId, table_name: 'Multi-light test', width: 200, height: 200,
        scale: 1, grid_enabled: false, layers: {},
      } });
      engine.handle_table_data(snapshot.renderer);
      engine.set_dynamic_lighting_enabled(false);
      engine.set_background_color('#000000');
      engine.render(); // Grow shared dynamic buffers before measuring the light batch.
      for (const [index, x] of [90, 100, 110].entries()) {
        expect(engine.add_wall(JSON.stringify({
          wall_id: `wall-multi-${index}`, table_id: tableId,
          x1: x, y1: 50, x2: x, y2: 150,
          blocks_light: true, blocks_sight: true,
        }))).toBe(true);
      }
      engine.add_light('left-light', 60, 100);
      engine.add_light('right-light', 140, 100);
      for (const lightId of ['left-light', 'right-light']) {
        engine.set_light_color(lightId, 1, 1, 1, 1);
        engine.set_light_intensity(lightId, 2);
        engine.set_light_radius(lightId, 90);
      }

      engine.render();

      expect(brightness(readPixel(canvas, 80, 100))).toBeGreaterThan(20);
      expect(brightness(readPixel(canvas, 120, 100))).toBeGreaterThan(20);
      const rebuilt = engine.get_render_diagnostics();
      expect(rebuilt.activeLights).toBe(2);
      expect(rebuilt.shadowSegmentsAccepted).toBeGreaterThan(rebuilt.shadowDrawCalls);
      expect(rebuilt.shadowDrawCalls).toBeLessThanOrEqual(rebuilt.activeLights);

      engine.render();
      expect(brightness(readPixel(canvas, 80, 100))).toBeGreaterThan(20);
      expect(brightness(readPixel(canvas, 120, 100))).toBeGreaterThan(20);
      const cached = engine.get_render_diagnostics();
      expect(cached).toMatchObject({
        activeLights: 2,
        shadowCandidates: 0,
        shadowSegmentsAccepted: 0,
        shadowDrawCalls: 2,
      });
      expect(cached.bufferUploads).toBeLessThan(rebuilt.bufferUploads);

      engine.update_light_position('left-light', 61, 100);
      engine.render();
      expect(engine.get_render_diagnostics().shadowCandidates).toBeGreaterThan(0);
    } finally {
      engine.free();
    }
  });

  it('hides decorative point lights when the light layer is hidden', () => {
    const canvas = document.createElement('canvas'); canvas.width = 200; canvas.height = 200;
    const engine = new RenderEngine(canvas);
    const tableId = '550e8400-e29b-41d4-a716-446655440092';
    try {
      hydrateEmptyTable(engine, tableId);
      engine.set_background_color('#000000');
      engine.add_light_for_table('layer-light', 100, 100, tableId);
      engine.set_light_color('layer-light', 1, 1, 1, 1);
      engine.set_light_intensity('layer-light', 2); engine.set_light_radius('layer-light', 90);
      engine.render(); const visible = brightness(readPixel(canvas, 110, 100));
      expect(visible).toBeGreaterThan(20);
      engine.set_layer_visibility('light', false); engine.render();
      expect(brightness(readPixel(canvas, 110, 100))).toBeLessThan(visible - 20);
      engine.set_layer_visibility('light', true); engine.render();
      expect(brightness(readPixel(canvas, 110, 100))).toBe(visible);
    } finally { engine.free(); }
  });

  it('clips point-light accumulation to the active table plane', () => {
    const canvas = document.createElement('canvas');
    canvas.width = 200;
    canvas.height = 120;
    const engine = new RenderEngine(canvas);
    const tableId = '550e8400-e29b-41d4-a716-446655440013';
    try {
      const snapshot = normalizeTableSnapshot({ table_data: {
        table_id: tableId, table_name: 'Light clipping', width: 100, height: 100,
        scale: 1, grid_enabled: false, layers: {},
      } });
      engine.handle_table_data(snapshot.renderer);
      engine.set_background_color('#000000');
      engine.add_light_for_table('edge-light', 90, 50, tableId);
      engine.set_light_color('edge-light', 1, 1, 1, 1);
      engine.set_light_intensity('edge-light', 2);
      engine.set_light_radius('edge-light', 80);

      engine.render();

      const inside = brightness(readPixel(canvas, 90, 50));
      const outside = brightness(readPixel(canvas, 130, 50));
      expect(inside).toBeGreaterThan(outside + 100);
      expect(outside).toBeLessThan(50);
    } finally {
      engine.free();
    }
  });

  it('calculate_asset_hash() matches the server xxHash64 contract', () => {
    expect(calculate_asset_hash(new TextEncoder().encode('hello')))
      .toBe('26c7827d889f6da3');
  });
});
