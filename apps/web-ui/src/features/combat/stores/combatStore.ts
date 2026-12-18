import { create } from 'zustand';
import type { AvailableCombatActionWire, CombatStateWire } from '@lib/websocket/combat.generated';
import { getCurrentTurnCombatant } from '../services/combatTurnOrder';

export interface ActiveCondition {
  condition_id: string;
  condition_type: string;
  source: string;
  duration_type: string;
  duration_remaining: number | null;
}

export interface AvailableCombatAction {
  action_id: string;
  name: string;
  kind: 'attack' | 'spell';
  action_cost?: 'action' | 'bonus_action';
  effect: AvailableCombatActionWire['effect'];
  damage_formula: string | null;
  damage_type: string | null;
  healing_formula?: string | null;
  range_ft: number;
  attack_type: 'melee' | 'ranged';
  attack_bonus: number;
  spell_level: number;
  save_ability: string | null;
  save_dc: number;
  save_half: boolean;
  is_concentration: boolean;
  max_targets: number;
}

export interface Combatant {
  combatant_id: string;
  entity_id: string;
  character_id: string | null;
  name: string;
  initiative: number | null;
  has_action: boolean;
  has_bonus_action: boolean;
  has_reaction: boolean;
  actions_remaining?: number;
  bonus_actions_remaining?: number;
  reactions_remaining?: number;
  movement_remaining: number;
  movement_speed: number;
  hp: number | null;  // null when server hides it
  max_hp: number | null;
  temp_hp: number;
  armor_class?: number;
  conditions: ActiveCondition[];
  is_npc: boolean;
  reaction_faction?: string;
  is_hidden: boolean;
  is_defeated: boolean;
  controlled_by: string[];
  ai_enabled?: boolean;
  ai_behavior?: string;
  hp_descriptor?: string;  // when hp_visibility='descriptor'
  concentration_spell?: string | null;
  death_save_successes?: number;
  death_save_failures?: number;
  surprised?: boolean;
  damage_resistances?: string[];
  damage_vulnerabilities?: string[];
  damage_immunities?: string[];
  // New fields
  is_dodging?: boolean;
  is_disengaging?: boolean;
  constitution_modifier?: number;
  attacks_per_action?: number;
  attacks_used_this_action?: number;
  spell_slots?: Record<string, number>;
  spell_slots_max?: Record<string, number>;
  spell_save_dc?: number;
  spell_attack_bonus?: number;
  save_modifiers?: Record<string, number>;
  actor_actions?: Array<Record<string, unknown>>;
  available_actions?: AvailableCombatAction[];
}

export interface CombatSettings {
  auto_roll_npc_initiative: boolean;
  auto_sort_initiative: boolean;
  skip_defeated: boolean;
  allow_player_end_turn: boolean;
  show_npc_hp_to_players: string;
  group_initiative: boolean;
  ai_auto_act: boolean;
  death_saves_enabled: boolean;
  critical_hit_rule: string;
  actions_per_turn?: number;
  bonus_actions_per_turn?: number;
  reactions_per_turn?: number;
}

export interface ReactionPrompt {
  trigger_id: string;
  attacker_combatant_id: string;
  target_combatant_id: string;
  target_name: string;
  expires_at: number;
  action_ids: string[];
}

export interface CombatState {
  combat_id: string;
  session_id: string;
  table_id: string;
  phase: string;
  round_number: number;
  current_turn_index: number;
  combatants: Combatant[];
  action_log: NonNullable<CombatStateWire['action_log']>;
  started_at: number | null;
  settings: CombatSettings;
  state_hash: string;
  state_version?: number;
  pending_movement?: { movement_id: string; expires_at: number; actor_id?: string };
  reaction_prompts?: ReactionPrompt[];
}

// Public views omit controller grants and NPC health/private fields. Keep the
// incoming view distinct from the normalized state consumed by components.
export type CombatantView = Omit<Combatant, 'controlled_by' | 'hp' | 'max_hp' | 'temp_hp'> & {
  controlled_by?: string[];
  hp?: number | null;
  max_hp?: number | null;
  temp_hp?: number;
};

export type CombatStateView = Omit<CombatState, 'combatants'> & {
  combatants: CombatantView[];
};

interface CombatStore {
  combat: CombatState | null;
  isMyTurn: boolean;

  setCombat: (combat: CombatStateView | null) => void;
  updateCombatant: (combatant_id: string, patch: Partial<Combatant>) => void;
  setConditions: (combatant_id: string, conditions: ActiveCondition[]) => void;
  getCurrentCombatant: () => Combatant | null;
}

export const useCombatStore = create<CombatStore>((set, get) => ({
  combat: null,
  isMyTurn: false,

  setCombat: (combat) => set({
    combat: combat === null ? null : {
      ...combat,
      combatants: combat.combatants.map((combatant) => ({
        ...combatant,
        controlled_by: Array.isArray(combatant.controlled_by)
          ? combatant.controlled_by.filter((id): id is string => typeof id === 'string')
          : [],
        hp: combatant.hp ?? null,
        max_hp: combatant.max_hp ?? null,
        temp_hp: combatant.temp_hp ?? 0,
      })),
    },
  }),

  updateCombatant: (combatant_id, patch) =>
    set((s) => ({
      combat: s.combat
        ? {
            ...s.combat,
            combatants: s.combat.combatants.map((c) =>
              c.combatant_id === combatant_id ? { ...c, ...patch } : c
            ),
          }
        : null,
    })),

  setConditions: (combatant_id, conditions) =>
    set((s) => ({
      combat: s.combat
        ? {
            ...s.combat,
            combatants: s.combat.combatants.map((c) =>
              c.combatant_id === combatant_id ? { ...c, conditions } : c
            ),
          }
        : null,
    })),

  getCurrentCombatant: () => {
    const { combat } = get();
    return getCurrentTurnCombatant(combat);
  },
}));
