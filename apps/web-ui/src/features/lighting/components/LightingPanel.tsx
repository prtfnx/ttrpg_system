import { useGameStore } from '@/store';
import type { Color, Sprite } from '@/types';
import { useRenderEngine } from '@features/canvas';
import { useProtocol } from '@lib/api';
import { invalidateTablePreview } from '@lib/wasm/invalidateTablePreview';
import {
    Flame,
    Lightbulb,
    Moon,
    MoveHorizontal,
    Sparkles,
    Sun,
    Trash2,
    X,
} from 'lucide-react';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import styles from './LightingPanel.module.css';

type LightSpritePayload = { id: string; x: number; y: number; scale_x: number; scale_y: number; rotation: number; texture_path: string; layer: string; table_id: string; metadata: string };
function lightToSprite(light: Light, tableId: string): LightSpritePayload {
  const converter = useGameStore.getState().getUnitConverter();
  const radiusUnits = converter.toUnits(light.radius);
  return {
    id: light.id,
    x: light.x,
    y: light.y,
    scale_x: light.radius * 2,
    scale_y: light.radius * 2,
    rotation: 0,
    texture_path: '__LIGHT__',
    layer: 'light',
    table_id: tableId,
    metadata: JSON.stringify({
      isLight: true,
      presetName: light.presetName,
      color: light.color,
      intensity: light.intensity,
      radius: light.radius,
      radius_units: radiusUnits,
      isOn: light.isOn,
    }),
  };
}

type LightSprite = { id?: string; sprite_id?: string; layer: string; texture_path?: string; texture?: string; x?: number; y?: number; metadata?: string | Record<string, unknown> };
const DEFAULT_LIGHT_COLOR: Color = { r: 1, g: 1, b: 1, a: 1 };

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function lightColor(value: unknown): Color {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return DEFAULT_LIGHT_COLOR;
  }
  const color = value as Partial<Color>;
  return [color.r, color.g, color.b, color.a].every(channel => (
    typeof channel === 'number' && Number.isFinite(channel)
  )) ? color as Color : DEFAULT_LIGHT_COLOR;
}

function spriteToLight(sprite: LightSprite): Light | null {
  const texturePath = sprite.texture_path || sprite.texture;
  if (sprite.layer !== 'light' || texturePath !== '__LIGHT__') return null;

  const id = sprite.id ?? sprite.sprite_id;
  if (!id) return null;

  let meta: Record<string, unknown> = {};
  try {
    const parsed: unknown = typeof sprite.metadata === 'string'
      ? JSON.parse(sprite.metadata)
      : sprite.metadata;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      meta = parsed as Record<string, unknown>;
    }
  } catch {
    // keep defaults
  }

  if (meta.isLight === false) return null;

  // Prefer radius_units (game units) → convert to px; fall back to legacy radius (px)
  let radius: number;
  if (typeof meta.radius_units === 'number' && Number.isFinite(meta.radius_units)
      && meta.radius_units > 0) {
    const converter = useGameStore.getState().getUnitConverter();
    radius = converter.toPixels(meta.radius_units);
  } else {
    radius = finiteNumber(meta.radius, 100);
    if (radius <= 0) radius = 100;
  }

  return {
    id,
    x: finiteNumber(sprite.x, 0),
    y: finiteNumber(sprite.y, 0),
    presetName: typeof meta.presetName === 'string' ? meta.presetName : undefined,
    color: lightColor(meta.color),
    intensity: Math.max(0, finiteNumber(meta.intensity, 1)),
    radius,
    isOn: meta.isOn !== false,
  };
}

interface Light {
  id: string;
  x: number;
  y: number;
  presetName?: string;
  color: Color;
  intensity: number;
  radius: number;
  isOn: boolean;
}

// Preset radii in game units (feet) — D&D PHB values
const LIGHT_PRESETS = [
  { name: 'Torch',     radiusFt: 20, intensity: 1.0, color: { r: 1.0, g: 0.6, b: 0.2, a: 1.0 }, Icon: Flame },
  { name: 'Candle',   radiusFt: 5,  intensity: 0.7, color: { r: 1.0, g: 0.7, b: 0.3, a: 1.0 }, Icon: Lightbulb },
  { name: 'Daylight', radiusFt: 60, intensity: 1.0, color: { r: 1.0, g: 1.0, b: 0.9, a: 1.0 }, Icon: Sun },
  { name: 'Moonlight',radiusFt: 40, intensity: 0.4, color: { r: 0.6, g: 0.7, b: 1.0, a: 1.0 }, Icon: Moon },
  { name: 'Fire',     radiusFt: 20, intensity: 0.9, color: { r: 1.0, g: 0.4, b: 0.1, a: 1.0 }, Icon: Flame },
  { name: 'Magic',    radiusFt: 30, intensity: 0.8, color: { r: 0.5, g: 0.2, b: 1.0, a: 1.0 }, Icon: Sparkles },
];

type LightPreset = typeof LIGHT_PRESETS[number];
type PendingPlacement = { tableId: string; preset: LightPreset; existingLightId?: string };

export const LightingPanel: React.FC = () => {
  const engine = useRenderEngine();
  const { protocol } = useProtocol();
  const sprites = useGameStore(s => s.sprites);
  const activeTableId = useGameStore(s => s.activeTableId);
  const ambientLight = useGameStore(s => s.ambientLight);
  const setAmbientLight = useGameStore(s => s.setAmbientLight);
  const getUnitConverter = useGameStore(s => s.getUnitConverter);
  const distanceUnit = useGameStore(s => s.distanceUnit);

  const [selectedLightId, setSelectedLightId] = useState<string | null>(null);
  const [placementName, setPlacementName] = useState<string | null>(null);
  const pendingPlacement = useRef<PendingPlacement | null>(null);

  useEffect(() => {
    const unsubscribe = useGameStore.subscribe((state, previous) => {
      if (state.activeTableId === previous.activeTableId) return;
      pendingPlacement.current = null;
      setPlacementName(null);
      setSelectedLightId(null);
    });
    return () => {
      unsubscribe();
      if (pendingPlacement.current) window.dispatchEvent(new CustomEvent('cancelLightPlacement'));
    };
  }, []);

  // Derive lights directly from store  single source of truth
  const lights = useMemo(() => {
    return sprites
      .filter(s => s.layer === 'light' && (!activeTableId || s.tableId === activeTableId))
      .map(spriteToLight as (s: typeof sprites[number]) => Light | null)
      .filter((l): l is Light => l !== null);
  }, [sprites, activeTableId]);

  // Handle light placed on canvas
  useEffect(() => {
    const handler = (e: Event) => {
      const placement = pendingPlacement.current;
      const { tableId, x, y } = (e as CustomEvent).detail ?? {};
      if (!engine || !placement || !activeTableId || placement.tableId !== activeTableId
        || tableId !== activeTableId || tableId !== useGameStore.getState().activeTableId
        || !Number.isFinite(x) || !Number.isFinite(y)) return;

      pendingPlacement.current = null;
      setPlacementName(null);
      const { preset, existingLightId } = placement;
      if (existingLightId) {
        if (!useGameStore.getState().sprites.some(sprite =>
          sprite.id === existingLightId && sprite.tableId === tableId && sprite.layer === 'light')) return;
        try { engine.update_light_position(existingLightId, x, y); } catch {}
        invalidateTablePreview(activeTableId);
        protocol?.moveSprite(existingLightId, x, y, activeTableId);
        return;
      }

      const lightId = crypto.randomUUID();
      const converter = useGameStore.getState().getUnitConverter();
      const radiusPx = converter.toPixels(converter.fromFeet(preset.radiusFt));
      const newLight: Light = { id: lightId, x, y, presetName: preset.name, color: preset.color, intensity: preset.intensity, radius: radiusPx, isOn: true };

      // Add to WASM immediately
      try {
        if (engine.add_light_for_table) {
          engine.add_light_for_table(lightId, x, y, activeTableId);
        } else {
          engine.add_light(lightId, x, y);
        }
        engine.set_light_color(lightId, newLight.color.r, newLight.color.g, newLight.color.b, newLight.color.a);
        engine.set_light_intensity(lightId, newLight.intensity);
        engine.set_light_radius(lightId, newLight.radius);
      } catch {}
      invalidateTablePreview(activeTableId);

      // Add to Zustand immediately so the panel reflects the optimistic entity.
      // Snapshot/event services remain the sole reconcilers for server-owned lights.
      const spritePayload = lightToSprite(newLight, activeTableId);
      const addSpriteArg: Sprite = {
        ...spritePayload, texture: '__LIGHT__', name: spritePayload.id,
        tableId: activeTableId, scale: { x: 1, y: 1 },
      };
      useGameStore.getState().addSprite(addSpriteArg);
      setSelectedLightId(lightId);
      protocol?.createSprite({ ...spritePayload, sprite_id: lightId });
    };

    window.addEventListener('lightPlaced', handler);
    return () => window.removeEventListener('lightPlaced', handler);
  }, [engine, protocol, activeTableId]);

  const removeLight = (lightId: string) => {
    if (!engine) return;
    try { engine.remove_light(lightId); } catch {}
    invalidateTablePreview(activeTableId);
    if (selectedLightId === lightId) setSelectedLightId(null);
    // Optimistically remove from store so the panel updates immediately
    useGameStore.getState().removeSprite(lightId);
    protocol?.removeSprite(lightId);
  };

  const updateLightProperty = (lightId: string, property: keyof Light, value: Light[keyof Light]) => {
    if (!engine || !activeTableId) return;
    const light = lights.find(l => l.id === lightId);
    if (!light) return;

    try {
      switch (property) {
        case 'color': { const c = value as Color; engine.set_light_color(lightId, c.r, c.g, c.b, c.a); break; }
        case 'intensity': engine.set_light_intensity(lightId, value as number); break;
        case 'radius': engine.set_light_radius(lightId, value as number); break;
        case 'isOn': engine.set_light_enabled(lightId, value as boolean); break;
        case 'x': case 'y': engine.update_light_position(lightId, property === 'x' ? value as number : light.x, property === 'y' ? value as number : light.y); break;
      }
    } catch {}
    invalidateTablePreview(activeTableId);

    const updated = { ...light, [property]: value };
    const spriteData = lightToSprite(updated, activeTableId);
    if (protocol) protocol.updateSprite(lightId, spriteData);
    useGameStore.getState().updateSprite(lightId, { x: updated.x, y: updated.y, metadata: spriteData.metadata });
  };

  const startPlacingLight = (preset: LightPreset, existingLightId?: string) => {
    if (!activeTableId || activeTableId !== useGameStore.getState().activeTableId) return;
    pendingPlacement.current = { tableId: activeTableId, preset, existingLightId };
    setPlacementName(preset.name);
    window.dispatchEvent(new CustomEvent('startLightPlacement', { detail: { preset } }));
  };

  const startMovingLight = (light: Light) => {
    const preset = { ...LIGHT_PRESETS[0], name: light.id, radius: light.radius, intensity: light.intensity, color: light.color };
    startPlacingLight(preset, light.id);
  };

  const cancelPlacement = () => {
    pendingPlacement.current = null;
    setPlacementName(null);
    window.dispatchEvent(new CustomEvent('cancelLightPlacement'));
  };

  const toggleAllLights = () => {
    if (!engine || !activeTableId) return;
    const allOn = lights.every(l => l.isOn);
    for (const l of lights) {
      if (l.isOn === allOn) try { engine.set_light_enabled(l.id, !allOn); } catch {}
    }
    invalidateTablePreview(activeTableId);
    for (const l of lights) {
      const updated = { ...l, isOn: !allOn };
      protocol?.updateSprite(l.id, lightToSprite(updated, activeTableId));
      useGameStore.getState().updateSprite(l.id, { metadata: lightToSprite(updated, activeTableId).metadata });
    }
  };

  const clearAllLights = () => {
    if (!engine) return;
    for (const l of lights) {
      try { engine.remove_light(l.id); } catch {}
      protocol?.removeSprite(l.id);
      useGameStore.getState().removeSprite(l.id);
    }
    invalidateTablePreview(activeTableId);
    setSelectedLightId(null);
  };

  const selectedLight = lights.find(l => l.id === selectedLightId);

  return (
    <div className={styles['lighting-panel']}>
      <div className={styles.panelHeader}>
        <h3>Lighting System</h3>
      </div>

      {placementName && (
        <div className={styles['placement-indicator']}>
          <span>Placing: {placementName}</span>
          <button className={styles['cancel-button']} aria-label="Cancel" onClick={cancelPlacement}>
            <X size={14} />
          </button>
        </div>
      )}

      <div className={styles['light-presets']}>
        <h4>Quick Place Lights</h4>
        <div className={styles['preset-buttons']}>
          {LIGHT_PRESETS.map((preset) => (
            <button
              key={preset.name}
              className={styles['preset-button']}
              onClick={() => startPlacingLight(preset)}
              style={{
                background: `radial-gradient(circle, rgba(${preset.color.r * 255}, ${preset.color.g * 255}, ${preset.color.b * 255}, 0.3), rgba(${preset.color.r * 255}, ${preset.color.g * 255}, ${preset.color.b * 255}, 0))`,
                border: `2px solid rgba(${preset.color.r * 255}, ${preset.color.g * 255}, ${preset.color.b * 255}, 0.8)`,
              }}
              title={`${preset.name} — ${preset.radiusFt} ft • I:${preset.intensity}`}
            >
              <preset.Icon size={16} />
              <span>{preset.name}</span>
            </button>
          ))}
        </div>
      </div>

      <div className={styles['ambient-controls']}>
        <h4>Ambient Lighting</h4>
        <label htmlFor="ambient-light">Ambient Light: {(ambientLight * 100).toFixed(0)}%</label>
        <input
          id="ambient-light"
          type="range"
          min="0"
          max="1"
          step="0.05"
          value={ambientLight}
          onChange={(e) => {
            const v = parseFloat(e.target.value);
            setAmbientLight(v);
            try { engine?.set_ambient_light?.(v); } catch {}
          }}
        />
      </div>

      <div className={styles['light-controls']}>
        <button type="button" className={styles.lightControlButton} onClick={toggleAllLights} disabled={lights.length === 0}>
          {lights.every(l => l.isOn) ? 'Turn Off All' : 'Turn On All'}
        </button>
        <button type="button" className={styles.clearLightsButton} onClick={clearAllLights} disabled={lights.length === 0}>
          <Trash2 size={14} /> Clear All
        </button>
      </div>

      <div className={styles['light-list']} role="list">
        <h4>Lights ({lights.length})</h4>
        {lights.length === 0 ? (
          <p className={styles['empty-message']}>No lights placed</p>
        ) : (
          lights.map(light => {
            const Preset = LIGHT_PRESETS.find(p => p.name === light.presetName);
            const Icon = Preset?.Icon ?? Lightbulb;
            return (
              <div
                key={light.id}
                role="listitem"
                className={`${styles['light-item']} ${selectedLightId === light.id ? styles.selected : ''}`}
              >
                <div className={styles['light-header']}>
                  <button
                    type="button"
                    className={styles.lightSelectionButton}
                    aria-label={`Select ${light.presetName ?? light.id} light`}
                    aria-pressed={selectedLightId === light.id}
                    onClick={() => setSelectedLightId(light.id)}
                  >
                    <span className={styles['light-name']}>
                      <Icon size={14} aria-hidden="true" /> {light.presetName ?? light.id}
                    </span>
                  </button>
                  <div className={styles['light-actions']}>
                    <button type="button" className={styles['move-button']} title="Move" aria-label={`Move ${light.presetName ?? light.id} light`} onClick={() => startMovingLight(light)}>
                      <MoveHorizontal size={14} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      title="Toggle"
                      aria-label={`${light.isOn ? 'Turn off' : 'Turn on'} ${light.presetName ?? light.id} light`}
                      className={`${styles['toggle-button']} ${styles[light.isOn ? 'on' : 'off']}`}
                      onClick={() => updateLightProperty(light.id, 'isOn', !light.isOn)}
                    >
                      <Sun size={14} aria-hidden="true" />
                    </button>
                    <button type="button" className={styles['remove-button']} title="Remove" aria-label={`Remove ${light.presetName ?? light.id} light`} onClick={() => removeLight(light.id)}>
                      <X size={14} aria-hidden="true" />
                    </button>
                  </div>
                </div>
                <div className={styles['light-preview']}>
                  <div
                    className={styles['color-indicator']}
                    style={{
                      backgroundColor: `rgba(${Math.round(light.color.r * 255)}, ${Math.round(light.color.g * 255)}, ${Math.round(light.color.b * 255)}, ${light.color.a})`,
                      opacity: light.intensity,
                    }}
                  />
                  <span className={styles['light-stats']}>{getUnitConverter().toUnits(light.radius).toFixed(0)} {distanceUnit} • I:{light.intensity.toFixed(2)}</span>
                </div>
              </div>
            );
          })
        )}
      </div>

      {selectedLight && (
        <div className={styles['light-properties']}>
          <h4>Properties: {selectedLight.id}</h4>

          <div className={styles['property-group']}>
            <span>Position</span>
            <div className={styles['position-controls']} role="group" aria-label="Light position">
              <input aria-label="X position" className={styles.positionInput} type="number" placeholder="X" value={selectedLight.x} onChange={(e) => updateLightProperty(selectedLight.id, 'x', parseFloat(e.target.value) || 0)} />
              <input aria-label="Y position" className={styles.positionInput} type="number" placeholder="Y" value={selectedLight.y} onChange={(e) => updateLightProperty(selectedLight.id, 'y', parseFloat(e.target.value) || 0)} />
            </div>
          </div>

          <div className={styles['property-group']}>
            <label htmlFor="selected-light-color">Color</label>
            <div className={styles['color-controls']}>
              <input
                id="selected-light-color"
                type="color"
                value={`#${Math.round(selectedLight.color.r * 255).toString(16).padStart(2, '0')}${Math.round(selectedLight.color.g * 255).toString(16).padStart(2, '0')}${Math.round(selectedLight.color.b * 255).toString(16).padStart(2, '0')}`}
                onChange={(e) => {
                  const h = e.target.value;
                  updateLightProperty(selectedLight.id, 'color', {
                    r: parseInt(h.slice(1, 3), 16) / 255,
                    g: parseInt(h.slice(3, 5), 16) / 255,
                    b: parseInt(h.slice(5, 7), 16) / 255,
                    a: selectedLight.color.a,
                  });
                }}
              />
            </div>
          </div>

          <div className={styles['property-group']}>
            <label>Intensity: {selectedLight.intensity.toFixed(2)}</label>
            <input type="range" min="0" max="2" step="0.01" value={selectedLight.intensity} onChange={(e) => updateLightProperty(selectedLight.id, 'intensity', parseFloat(e.target.value))} />
          </div>

          <div className={styles['property-group']}>
            {(() => {
              const conv = getUnitConverter();
              const radiusUnits = conv.toUnits(selectedLight.radius);
              return (
                <>
                  <label>Radius: {radiusUnits.toFixed(0)} {distanceUnit}</label>
                  <input
                    type="range"
                    min="5"
                    max="300"
                    step="5"
                    value={radiusUnits}
                    onChange={(e) => {
                      const px = conv.toPixels(parseFloat(e.target.value));
                      updateLightProperty(selectedLight.id, 'radius', px);
                    }}
                  />
                </>
              );
            })()}
          </div>
        </div>
      )}
    </div>
  );
};
