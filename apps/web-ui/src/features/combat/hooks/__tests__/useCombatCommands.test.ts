import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useCombatCommands } from '../useCombatCommands';

const mockSendMessage = vi.fn();

vi.mock('@lib/api', () => ({
  useOptionalProtocol: vi.fn(() => ({ protocol: { sendMessage: mockSendMessage } })),
}));

vi.mock('@lib/websocket', () => ({
  createMessage: vi.fn((type, data) => ({ type, data })),
  MessageType: {
    COMBAT_COMMAND: 'combat_command',
  },
}));

describe('useCombatCommands', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends utility actions as combat_command batches', () => {
    const { result } = renderHook(() => useCombatCommands());

    expect(result.current.sendUtilityAction('cmb-1', 'dash')).toBe(true);

    expect(mockSendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'combat_command',
      data: expect.objectContaining({
        commands: [expect.objectContaining({
          type: 'dash',
          actor_id: 'cmb-1',
        })],
      }),
    }));
  });

  it('sends end turn through the same command envelope', () => {
    const { result } = renderHook(() => useCombatCommands());

    result.current.endTurn('cmb-2');

    expect(mockSendMessage).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        commands: [expect.objectContaining({
          type: 'end_turn',
          actor_id: 'cmb-2',
        })],
      }),
    }));
  });

  it('sends attacks with target and resolution fields', () => {
    const { result } = renderHook(() => useCombatCommands());

    result.current.sendAttack({
      actorId: 'attacker-1',
      targetId: 'target-1',
      tableId: 'table-1',
      manual: true,
      attackBonus: 5,
      damageFormula: '1d8+3',
      damageType: 'slashing',
      attackType: 'melee',
      rangeFt: 5,
    });

    expect(mockSendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'combat_command',
      data: expect.objectContaining({
        commands: [expect.objectContaining({
          type: 'attack',
          actor_id: 'attacker-1',
          target_id: 'target-1',
          table_id: 'table-1',
          attack_bonus: 5,
          damage_formula: '1d8+3',
          damage_type: 'slashing',
          attack_type: 'melee',
          range_ft: 5,
        })],
      }),
    }));
  });

  it('sends spells with slot and target data', () => {
    const { result } = renderHook(() => useCombatCommands());

    result.current.sendSpell({
      actorId: 'caster-1',
      manual: true,
      effect: 'saving_throw',
      spellName: 'Burning Hands',
      spellLevel: 1,
      targetIds: ['target-1'],
      damageFormula: '3d6',
      saveAbility: 'dex',
      saveDc: 13,
      damageType: 'fire',
    });

    expect(mockSendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'combat_command',
      data: expect.objectContaining({
        commands: [expect.objectContaining({
          type: 'cast_spell',
          actor_id: 'caster-1',
          spell_name: 'Burning Hands',
          spell_level: 1,
          target_ids: ['target-1'],
          damage_formula: '3d6',
          save_ability: 'dex',
          save_dc: 13,
          damage_type: 'fire',
        })],
      }),
    }));
  });

  it('sends only references for structured actions even if preview fields are present', () => {
    const { result } = renderHook(() => useCombatCommands());
    result.current.sendAttack({ actorId: 'actor', targetId: 'target', actionId: 'sword', attackBonus: 999 });
    result.current.sendSpell({ actorId: 'actor', targetIds: ['target'], actionId: 'bolt', damageFormula: '999' });
    expect(mockSendMessage.mock.calls.map(([message]) => message.data.commands[0])).toEqual([
      { type: 'attack', actor_id: 'actor', target_id: 'target', action_id: 'sword', table_id: undefined },
      { type: 'cast_spell', actor_id: 'actor', target_ids: ['target'], action_id: 'bolt', table_id: undefined },
    ]);
  });

  it('does not silently fall back to client mechanics without explicit manual resolution', () => {
    const { result } = renderHook(() => useCombatCommands());
    expect(result.current.sendAttack({ actorId: 'actor', targetId: 'target' })).toBeFalsy();
    expect(mockSendMessage).not.toHaveBeenCalled();
  });

  it('sends typed DM overrides through combat_command', () => {
    const { result } = renderHook(() => useCombatCommands());

    result.current.sendDMOverride({
      actorId: 'target-1',
      overrideType: 'apply_damage',
      value: 8,
      damageType: 'force',
    });

    expect(mockSendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'combat_command',
      data: expect.objectContaining({
        commands: [expect.objectContaining({
          type: 'dm_override',
          actor_id: 'target-1',
          override_type: 'apply_damage',
          value: 8,
          damage_type: 'force',
        })],
      }),
    }));
  });

  it('sends multiple DM status overrides as one atomic command batch', () => {
    const { result } = renderHook(() => useCombatCommands());

    result.current.sendDMOverrides([
      {
        actorId: 'target-1',
        overrideType: 'set_surprised',
        surprised: true,
      },
      {
        actorId: 'target-2',
        overrideType: 'set_surprised',
        surprised: true,
      },
    ]);

    expect(mockSendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'combat_command',
      data: expect.objectContaining({
        commands: [
          expect.objectContaining({
            actor_id: 'target-1',
            override_type: 'set_surprised',
            surprised: true,
          }),
          expect.objectContaining({
            actor_id: 'target-2',
            override_type: 'set_surprised',
            surprised: true,
          }),
        ],
      }),
    }));
  });

  it('sends initiative rolls and death saves as canonical commands', () => {
    const { result } = renderHook(() => useCombatCommands());

    result.current.rollInitiative('cmb-1');
    result.current.rollDeathSave('cmb-1');

    expect(mockSendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'combat_command',
      data: expect.objectContaining({
        commands: [expect.objectContaining({
          type: 'roll_initiative',
          actor_id: 'cmb-1',
        })],
      }),
    }));
    expect(mockSendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'combat_command',
      data: expect.objectContaining({
        commands: [expect.objectContaining({
          type: 'roll_death_save',
          actor_id: 'cmb-1',
        })],
      }),
    }));
  });

  it('sends DM initiative controls through canonical commands', () => {
    const { result } = renderHook(() => useCombatCommands());

    result.current.skipTurn('cmb-2');
    result.current.removeCombatant('cmb-2');
    result.current.setInitiative('cmb-2', 17);

    expect(mockSendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'combat_command',
      data: expect.objectContaining({
        commands: [expect.objectContaining({
          type: 'skip_turn',
          actor_id: 'cmb-2',
        })],
      }),
    }));
    expect(mockSendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'combat_command',
      data: expect.objectContaining({
        commands: [expect.objectContaining({
          type: 'remove_combatant',
          actor_id: 'cmb-2',
        })],
      }),
    }));
    expect(mockSendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'combat_command',
      data: expect.objectContaining({
        commands: [expect.objectContaining({
          type: 'set_initiative',
          actor_id: 'cmb-2',
          initiative: 17,
        })],
      }),
    }));
  });

  it('binds a Revert command to the displayed encounter and version', () => {
    const { result } = renderHook(() => useCombatCommands());

    result.current.revertLastAction('combat-1', 12);

    expect(mockSendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'combat_command',
      data: expect.objectContaining({
        combat_id: 'combat-1',
        expected_state_version: 12,
        commands: [expect.objectContaining({
          type: 'revert_action',
          actor_id: '__dm__',
        })],
      }),
    }));
  });

  it('sends combat lifecycle controls as canonical DM commands', () => {
    const { result } = renderHook(() => useCombatCommands());

    result.current.startCombat({
      tableId: 'table-1',
      entityIds: ['sprite-1'],
      names: { 'sprite-1': 'Ada' },
      combatants: [{ entity_id: 'sprite-1', character_id: 'char-1', name: 'Ada' }],
    });
    result.current.addCombatant({ entity_id: 'sprite-2', character_id: 'char-2', name: 'Borin' });
    result.current.endCombat();

    expect(mockSendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'combat_command',
      data: expect.objectContaining({
        commands: [expect.objectContaining({
          type: 'start_combat',
          actor_id: '__dm__',
          table_id: 'table-1',
          entity_ids: ['sprite-1'],
          names: { 'sprite-1': 'Ada' },
          combatants: [{ entity_id: 'sprite-1', character_id: 'char-1', name: 'Ada' }],
        })],
      }),
    }));
    expect(mockSendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'combat_command',
      data: expect.objectContaining({
        commands: [expect.objectContaining({
          type: 'add_combatant',
          actor_id: '__dm__',
          entity_id: 'sprite-2',
          character_id: 'char-2',
          name: 'Borin',
        })],
      }),
    }));
    expect(mockSendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'combat_command',
      data: expect.objectContaining({
        commands: [expect.objectContaining({
          type: 'end_combat',
          actor_id: '__dm__',
        })],
      }),
    }));
  });

  it('sends table terrain edits as canonical DM commands', () => {
    const { result } = renderHook(() => useCombatCommands());

    result.current.setTerrain({
      tableId: 'table-1',
      mode: 'clear',
    });

    expect(mockSendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'combat_command',
      data: expect.objectContaining({
        commands: [expect.objectContaining({
          type: 'set_terrain',
          actor_id: '__dm__',
          table_id: 'table-1',
          mode: 'clear',
          cells: [],
        })],
      }),
    }));
  });
});
