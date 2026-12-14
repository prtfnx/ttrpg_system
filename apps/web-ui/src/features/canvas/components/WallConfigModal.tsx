import { useGameStore, type WallData } from '@/store';
import { useProtocol } from '@lib/api';
import { onWasmEvent } from '@lib/wasm/wasmEvents';
import React, { useCallback, useEffect, useId, useState } from 'react';
import { WALL_DIRECTION_LABELS } from '../utils/wallVisuals';
import styles from './CanvasConfigModal.module.css';

interface WallDraft extends Omit<WallData, 'wall_id' | 'table_id'> {
  x1: number; y1: number; x2: number; y2: number;
}

const WALL_BLOCKS = ['blocks_movement', 'blocks_light', 'blocks_sight', 'blocks_sound'] as const;
type BlockingFlags = Pick<WallDraft, typeof WALL_BLOCKS[number]>;
// Keep editor presets aligned with core_table.entities.WALL_TYPE_DEFAULTS.
const SOLID: BlockingFlags = { blocks_movement: true, blocks_light: true, blocks_sight: true, blocks_sound: true };
const MOVEMENT_ONLY: BlockingFlags = { blocks_movement: true, blocks_light: false, blocks_sight: false, blocks_sound: false };
const WALL_PRESETS: Record<WallDraft['wall_type'], BlockingFlags> = {
  normal: SOLID,
  terrain: MOVEMENT_ONLY,
  invisible: MOVEMENT_ONLY,
  ethereal: { ...SOLID, blocks_movement: false, blocks_sound: false },
  window: MOVEMENT_ONLY,
};

const DEFAULTS: WallDraft = {
  x1: 0, y1: 0, x2: 0, y2: 0,
  wall_type: 'normal',
  ...WALL_PRESETS.normal,
  is_door: false,
  door_state: 'closed',
  is_secret: false,
  direction: 'both',
};

export const WallConfigModal: React.FC = () => {
  const titleId = useId();
  const { protocol } = useProtocol();
  const tableId = useGameStore(s => s.activeTableId);

  const [placement, setPlacement] = useState<{ tableId: string; wall: WallDraft } | null>(null);
  const draft = placement?.tableId === tableId ? placement.wall : null;

  useEffect(() => {
    const stopDrawing = onWasmEvent('wallDrawn', ({ tableId, x1, y1, x2, y2 }) => {
      if (tableId !== useGameStore.getState().activeTableId) return;
      setPlacement({ tableId, wall: { ...DEFAULTS, x1, y1, x2, y2 } });
    });
    const stopWatchingTable = useGameStore.subscribe((current, previous) => {
      if (current.activeTableId !== previous.activeTableId) setPlacement(null);
    });
    return () => { stopDrawing(); stopWatchingTable(); };
  }, []);

  const close = useCallback(() => setPlacement(null), []);

  useEffect(() => {
    if (!draft) return;
    const handler = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        close();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [draft, close]);

  const set = useCallback(<K extends keyof WallDraft>(key: K, value: WallDraft[K]) => {
    setPlacement(prev => prev ? { ...prev, wall: { ...prev.wall, [key]: value } } : prev);
  }, []);

  const setWallType = (wall_type: WallDraft['wall_type']) => {
    setPlacement(prev => prev ? { ...prev, wall: { ...prev.wall, wall_type, ...WALL_PRESETS[wall_type] } } : prev);
  };

  const submit = () => {
    if (!draft || !protocol || placement?.tableId !== useGameStore.getState().activeTableId) return;

    protocol.createWall(draft);
    close();
  };

  if (!draft) return null;

  return (
    <div className={styles.overlay}>
      <div className={styles.modal} role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <h3 className={styles.title} id={titleId}>New Wall Segment</h3>

        <label className={styles.row}>
          Type
          <select value={draft.wall_type} onChange={e => setWallType(e.target.value as WallDraft['wall_type'])}>
            <option value="normal">Normal</option>
            <option value="terrain">Terrain</option>
            <option value="invisible">Invisible</option>
            <option value="ethereal">Ethereal</option>
            <option value="window">Window</option>
          </select>
        </label>

        <fieldset className={styles.fieldset}>
          <legend>Blocks</legend>
          {WALL_BLOCKS.map(k => (
            <label key={k} className={styles.row}>
              <input type="checkbox" checked={draft[k]} onChange={e => set(k, e.target.checked)} />
              {k.replace('blocks_', '').replace('_', ' ')}
            </label>
          ))}
        </fieldset>

        <label className={styles.row} title="Left and right follow the first point toward the second">
          Blocking side
          <select value={draft.direction} onChange={e => set('direction', e.target.value as WallDraft['direction'])}>
            {Object.entries(WALL_DIRECTION_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>

        <label className={styles.row}>
          <input type="checkbox" checked={draft.is_door} onChange={e => set('is_door', e.target.checked)} />
          Is door
        </label>

        {draft.is_door && (
          <label className={styles.row}>
            Door state
            <select value={draft.door_state} onChange={e => set('door_state', e.target.value as WallDraft['door_state'])}>
              <option value="closed">Closed</option>
              <option value="open">Open</option>
              <option value="locked">Locked</option>
            </select>
          </label>
        )}

        <label className={styles.row}>
          <input type="checkbox" checked={draft.is_secret} onChange={e => set('is_secret', e.target.checked)} />
          Secret
        </label>

        <div className={styles.actions}>
          <button onClick={close} className={styles.btnSecondary}>Cancel</button>
          <button onClick={submit} className={styles.btnPrimary}>Place Wall</button>
        </div>
      </div>
    </div>
  );
};

