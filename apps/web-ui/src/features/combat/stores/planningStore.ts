import { create } from 'zustand';
import type { CombatCommandBatch, CombatCommandPayload } from '../hooks/useCombatCommands';
import { nextCombatSequenceId } from '../services/combatSequence';

export type ActionType = 'move' | 'attack' | 'cast_spell' | 'use_item' | 'dodge' | 'dash' |
  'disengage' | 'hide' | 'help' | 'ready' | 'bonus_action' | 'reaction';

export interface PlannedAction {
  id: string;  // client-side uuid for list key
  action_type: ActionType;
  label: string;          // display name
  actor_id?: string;
  table_id?: string;
  target_x?: number;
  target_y?: number;
  target_id?: string;
  target_ids?: string[];
  action_id?: string;
  manual?: boolean;
  effect?: NonNullable<CombatCommandPayload['effect']>;
  save_half?: boolean;
  spell_id?: string;
  spell_name?: string;
  spell_level?: number;
  item_id?: string;
  cost_ft?: number;       // movement cost if move action
  cost_type?: 'action' | 'bonus_action' | 'reaction' | 'movement' | 'free';
  path?: [number, number][];  // computed waypoints in pixel space
  attack_bonus?: number;
  damage_formula?: string;
  healing_formula?: string;
  damage_type?: string;
  attack_type?: string;
  range_ft?: number;
  save_ability?: string;
  save_dc?: number;
  requires_attack_roll?: boolean;
  is_concentration?: boolean;
  sequence_index: number;
}

export type PlanRecoveryStatus = 'checking' | 'review' | 'retry' | 'stale' | 'blocked' | null;

interface PlanningStore {
  recoveryOwner: string | null;
  recoveryStatus: PlanRecoveryStatus;
  recoveryError: string | null;
  queue: PlannedAction[];
  isPlanningMode: boolean;
  selectedSpriteId: string | null;
  sequenceId: number;   // last submitted protocol identity
  pendingSubmission: { sequenceId: number; actionIds: string[]; payload?: CombatCommandBatch } | null;
  submissionOutcome: { sequenceId: number; accepted: boolean } | null;
  markSubmitted: (sequenceId: number, actionIds?: string[], payload?: CombatCommandBatch) => boolean;
  finishSubmission: (sequenceId: number, accepted: boolean) => boolean;

  startPlanning: (spriteId: string) => void;
  stopPlanning: () => void;
  addAction: (action: Omit<PlannedAction, 'sequence_index'>) => void;
  removeAction: (id: string) => void;
  clearQueue: () => void;
  nextSequenceId: () => number;
}

export const usePlanningStore = create<PlanningStore>((set, get) => ({
  recoveryOwner: null, recoveryStatus: null, recoveryError: null,
  queue: [],
  isPlanningMode: false,
  selectedSpriteId: null,
  sequenceId: 0,
  pendingSubmission: null,
  submissionOutcome: null,
  markSubmitted: (sequenceId, actionIds, payload) => {
    if (get().recoveryStatus) return false;
    set((state) => ({ submissionOutcome: null,
      pendingSubmission: { sequenceId, actionIds: actionIds ?? state.queue.map((action) => action.id), ...(payload ? { payload } : {}) },
    }));
    return get().recoveryStatus === null;
  },
  finishSubmission: (sequenceId, accepted) => {
    const state = get();
    if (state.pendingSubmission?.sequenceId !== sequenceId) return false;
    const submittedIds = new Set(state.pendingSubmission.actionIds);
    const queue = accepted ? state.queue.filter((action) => !submittedIds.has(action.id)) : state.queue;
    set({ submissionOutcome: { sequenceId, accepted }, pendingSubmission: null, queue: queue.map((action, index) => ({ ...action, sequence_index: index })),
      ...(accepted && queue.length === 0 ? { isPlanningMode: false, selectedSpriteId: null } : {}),
    });
    return true;
  },

  startPlanning: (spriteId) => { if (!get().recoveryStatus) set({ isPlanningMode: true, selectedSpriteId: spriteId }); },

  stopPlanning: () => set({ isPlanningMode: false, selectedSpriteId: null }),

  addAction: (action) => set((s) => ({
    queue: [...s.queue, { ...action, sequence_index: s.queue.length }],
  })),

  removeAction: (id) => set((s) => ({
    queue: s.queue
      .filter((a) => a.id !== id)
      .map((a, i) => ({ ...a, sequence_index: i })),
  })),

  clearQueue: () => set({ queue: [] }),

  nextSequenceId: () => {
    const id = nextCombatSequenceId();
    set({ sequenceId: id });
    return id;
  },
}));
