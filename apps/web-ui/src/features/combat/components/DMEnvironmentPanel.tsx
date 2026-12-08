import { useGameStore } from '@/store';
import { useState } from 'react';
import { useCombatCommands, type CombatCommandPayload } from '../hooks/useCombatCommands';
import { nextCombatSequenceId } from '../services/combatSequence';
import type { CombatState } from '../stores/combatStore';
import { useCoverStore, type CoverZone } from '../stores/coverStore';
import styles from './DMCombatPanel.module.css';

type CoverShape = CoverZone['shape_type'];
const noZones: CoverZone[] = [];
const coordinateExample: Record<CoverShape, string> = {
  rect: 'x, y, width, height',
  circle: 'x, y, radius',
  polygon: 'x,y x,y x,y',
};

function parseCoverCoordinates(shape: CoverShape, text: string): CoverZone['coords'] | null {
  const parse = (part: string) => part.split(',').map(value => value.trim() ? Number(value) : NaN);
  const valid = (coords: number[]) => coords.every(value => Number.isFinite(value) && Math.abs(value) <= 1_000_000);
  if (shape === 'polygon') {
    const points = text.trim().split(/\s+/).map(parse);
    return points.length >= 3 && points.length <= 1000
      && points.every(point => point.length === 2 && valid(point)) ? points : null;
  }
  const coords = parse(text);
  return coords.length === (shape === 'rect' ? 4 : 3) && valid(coords)
    && coords.slice(2).every(value => value > 0) ? coords : null;
}

function gridIndex(text: string): number | null {
  const number = Number(text);
  return text.trim() && Number.isInteger(number) && number >= -(2 ** 31) && number < 2 ** 31
    ? number : null;
}

export function DMEnvironmentPanel({ combat }: { combat: CombatState }) {
  const activeTableId = useGameStore(state => state.activeTableId);
  const zones = useCoverStore(state => state.tableId === combat.table_id ? state.zones : noZones);
  const { sendCommandBatch } = useCombatCommands();
  const [column, setColumn] = useState('');
  const [row, setRow] = useState('');
  const [label, setLabel] = useState('');
  const [shape, setShape] = useState<CoverShape>('rect');
  const [tier, setTier] = useState<CoverZone['cover_tier']>('half');
  const [coordinates, setCoordinates] = useState('');
  const [status, setStatus] = useState('');

  const blocked = activeTableId !== combat.table_id ? 'Open the encounter table to edit terrain and cover.'
    : combat.pending_movement ? 'Resolve or cancel the pending reaction to edit terrain and cover.' : '';
  const colIndex = gridIndex(column);
  const rowIndex = gridIndex(row);
  const coords = parseCoverCoordinates(shape, coordinates);

  function send(edit: Omit<CombatCommandPayload, 'actor_id' | 'table_id'>) {
    if (blocked) return;
    const sent = sendCommandBatch({
      sequence_id: nextCombatSequenceId(),
      combat_id: combat.combat_id,
      commands: [{ ...edit, actor_id: '__dm__', table_id: combat.table_id }],
    });
    setStatus(sent ? '' : 'Reconnect before editing terrain or cover.');
  }

  function changeTerrain(mode: 'add' | 'remove') {
    if (colIndex !== null && rowIndex !== null) {
      send({ type: 'set_terrain', mode, cells: [[colIndex, rowIndex]] });
    }
  }

  return (
    <section className={styles.section} aria-label="Encounter terrain and cover">
      {(blocked || status) && <p className={styles.hint} role="status">{blocked || status}</p>}
      <fieldset className={styles.environmentFields} disabled={Boolean(blocked)}>
        <legend className={styles.sectionTitle}>Difficult Terrain</legend>
        <div className={styles.row}>
          <input className={styles.input} type="number" step="1" aria-label="Grid column" placeholder="Column"
            value={column} onChange={event => setColumn(event.target.value)} />
          <input className={styles.input} type="number" step="1" aria-label="Grid row" placeholder="Row"
            value={row} onChange={event => setRow(event.target.value)} />
        </div>
        <div className={styles.row}>
          <button type="button" className={styles.btn} disabled={colIndex === null || rowIndex === null}
            onClick={() => changeTerrain('add')}>Mark Cell</button>
          <button type="button" className={styles.btn} disabled={colIndex === null || rowIndex === null}
            onClick={() => changeTerrain('remove')}>Unmark Cell</button>
          <button type="button" className={styles.btn}
            onClick={() => send({ type: 'set_terrain', mode: 'clear', cells: [] })}>Clear All</button>
        </div>
      </fieldset>

      <fieldset className={styles.environmentFields} disabled={Boolean(blocked)}>
        <legend className={styles.sectionTitle}>Cover Zones</legend>
        {zones.map(zone => (
          <div className={styles.environmentZone} key={zone.zone_id}>
            <span>{zone.label || `${zone.shape_type} (${zone.coords[0]}, ${zone.coords[1]})`}</span>
            <button type="button" className={styles.btn}
              onClick={() => send({ type: 'remove_cover_zone', zone_id: zone.zone_id })}
              aria-label={`Remove cover ${zone.label || zone.zone_id}`}>Remove</button>
          </div>
        ))}
        <form className={styles.section} onSubmit={event => {
          event.preventDefault();
          if (coords) send({ type: 'add_cover_zone', zone: {
            zone_id: crypto.randomUUID(), shape_type: shape, coords, cover_tier: tier, label: label.trim(),
          } });
        }}>
          <div className={styles.row}>
            <select className={styles.select} aria-label="Cover shape" value={shape} onChange={event => {
              setShape(event.target.value as CoverShape);
              setCoordinates('');
            }}>
              <option value="rect">Rectangle</option>
              <option value="circle">Circle</option>
              <option value="polygon">Polygon</option>
            </select>
            <select className={styles.select} aria-label="Cover tier" value={tier}
              onChange={event => setTier(event.target.value as CoverZone['cover_tier'])}>
              <option value="half">Half cover</option>
              <option value="three_quarters">Three-quarters cover</option>
              <option value="full">Full cover</option>
            </select>
          </div>
          <div className={styles.row}>
            <input className={styles.input} aria-label="Cover label" placeholder="Label (optional)"
              value={label} onChange={event => setLabel(event.target.value)} />
            <input className={styles.input} aria-label={`Cover coordinates in pixels (${coordinateExample[shape]})`}
              placeholder={coordinateExample[shape]} value={coordinates} onChange={event => setCoordinates(event.target.value)} />
          </div>
          <div className={styles.row}>
            <button type="submit" className={styles.btn} disabled={!coords}>Add Cover</button>
          </div>
        </form>
      </fieldset>
    </section>
  );
}
