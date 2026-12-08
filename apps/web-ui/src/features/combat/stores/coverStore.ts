import { create } from 'zustand';

export interface CoverZone {
  zone_id: string;
  shape_type: 'rect' | 'polygon' | 'circle';
  coords: number[] | number[][];
  cover_tier: 'half' | 'three_quarters' | 'full';
  label: string;
}

interface CoverStore {
  tableId?: string;
  zones: CoverZone[];
  setZones(zones: CoverZone[], tableId?: string): void;
  addZone(zone: CoverZone, tableId?: string): void;
  removeZone(zoneId: string, tableId?: string): void;
}

export const useCoverStore = create<CoverStore>((set) => ({
  zones: [],
  setZones: (zones, tableId) => set({ zones, tableId }),
  addZone: (zone, tableId) => set((state) => state.tableId === tableId ? {
    zones: [...state.zones.filter((item) => item.zone_id !== zone.zone_id), zone],
  } : state),
  removeZone: (zoneId, tableId) => set((state) => state.tableId === tableId ? {
    zones: state.zones.filter((item) => item.zone_id !== zoneId),
  } : state),
}));
