import { useGameStore } from '@/store';
import { onWasmEvent, type WasmEventMap } from '@lib/wasm/wasmEvents';
import { useRenderEngine } from '@lib/wasm/runtime';
import { logger } from '@shared/utils/logger';
import clsx from 'clsx';
import { useEffect, useState } from 'react';
import styles from './MeasurementTool.module.css';

type MeasurementResult = WasmEventMap['measurementComplete'];

interface MeasurementToolProps {
  isActive: boolean;
}

export function MeasurementTool({ isActive }: MeasurementToolProps) {
  const [measurement, setMeasurement] = useState<MeasurementResult | null>(null);
  const [currentUnit, setCurrentUnit] = useState<'ft' | 'm' | 'grid' | 'px'>('ft');
  const renderEngine = useRenderEngine();

  const activeTableId = useGameStore(state => state.activeTableId);

  useEffect(() => {
    setMeasurement(null);
    if (!isActive || !activeTableId) return;

    return onWasmEvent('measurementComplete', result => {
      if (result?.tableId !== activeTableId || useGameStore.getState().activeTableId !== activeTableId) return;
      const { distance, gridUnits, feet, meters, angle } = result;
      if ([distance, gridUnits, feet, meters, angle].every(Number.isFinite)) {
        setMeasurement(result);
      }
    });
  }, [activeTableId, isActive]);

  const formatDistance = (measurement: MeasurementResult): string => {
    switch (currentUnit) {
      case 'ft':
        return `${measurement.feet.toFixed(1)} ft`;
      case 'm':
        return `${measurement.meters.toFixed(1)} m`;
      case 'grid':
        return `${measurement.gridUnits.toFixed(1)} squares`;
      case 'px':
        return `${measurement.distance.toFixed(0)} px`;
    }
  };

  const handleClear = () => {
    setMeasurement(null);
    
    // Clear measurement by switching back to select mode
    renderEngine?.set_input_mode_select();
    logger.debug('[MeasurementTool] Measurement cleared');
  };

  if (!isActive || !measurement || measurement.tableId !== activeTableId) return null;

  // NOTE: Label is now rendered directly in Rust/WebGL on the arrow
  // No need for screen coordinate conversion or HTML overlay positioning

  return (
    <aside className={styles.measurementTool} aria-label="Measurement results">
      {/* Label removed - now rendered in WebGL by Rust text_renderer.rs */}
      
      <div className={styles.measurementOverlay}>
        <div className={styles.measurementResults}>
          <div className={styles.measurementHeader}>
            <h4>Measurement Results</h4>
            <div className={styles.unitSelector} role="group" aria-label="Measurement unit">
              {(['ft', 'm', 'grid', 'px'] as const).map(unit => (
                <button
                  key={unit}
                  type="button"
                  className={clsx(styles.unitButton, currentUnit === unit && styles.active)}
                  aria-pressed={currentUnit === unit}
                  onClick={() => setCurrentUnit(unit)}
                >
                  {unit}
                </button>
              ))}
            </div>
          </div>
          
          <div className={clsx(styles.measurementItem, styles.primary)}>
            <span className={styles.label}>Distance:</span>
            <span className={styles.value}>{formatDistance(measurement)}</span>
          </div>
          
          <div className={clsx(styles.measurementItem, styles.secondary)}>
            <span className={styles.label}>Grid Units:</span>
            <span className={styles.value}>{measurement.gridUnits.toFixed(1)} squares</span>
          </div>
          
          <div className={styles.measurementItem}>
            <span className={styles.label}>Angle:</span>
            <span className={styles.value}>{measurement.angle.toFixed(1)}°</span>
          </div>
          
          <div className={styles.measurementItem}>
            <span className={styles.label}>Pixels:</span>
            <span className={styles.value}>{measurement.distance.toFixed(1)}px</span>
          </div>
          
          <div className={styles.measurementActions}>
            <button 
              type="button"
              className={styles.clearMeasurement}
              onClick={handleClear}
            >
              Clear Measurement
            </button>
            {/* Save button disabled - actionsProtocol not available in WASM mode
            <button 
              className="save-measurement"
              onClick={handleSave}
            >
              Save as Arrow
            </button>
            */}
          </div>
        </div>
      </div>
      
    </aside>
  );
}
