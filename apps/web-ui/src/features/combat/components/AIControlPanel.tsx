import styles from './AIControlPanel.module.css';
import { useEffect, useRef, useState } from 'react';
import { useOptionalProtocol } from '@lib/api';
import type { AiSuggestionData } from '@lib/websocket/combat.generated';
import { createCombatMessage, parseCombatMessage } from '@lib/websocket/combatMessages';
import { MessageType, type Message } from '@lib/websocket/message';
import { useCombatCommands } from '../hooks/useCombatCommands';
import { canTakeCombatAction } from '../services/combatEligibility';
import { useCombatStore } from '../stores/combatStore';

const BEHAVIORS = ['aggressive', 'defensive', 'support', 'cowardly', 'berserker', 'tactical'];

export function AIControlPanel() {
  const combat = useCombatStore((s) => s.combat);
  const protocol = useOptionalProtocol()?.protocol;
  const { sendDMOverride } = useCombatCommands();
  const combatId = combat?.combat_id;
  const version = combat?.state_version;
  const pending = useRef<{ requestId: string; combatantId: string } | null>(null);
  const [suggestion, setSuggestion] = useState<{
    data: AiSuggestionData;
    version: number | undefined;
    protocol: typeof protocol;
  }>();
  useEffect(() => {
    if (!protocol || !combatId) return;
    const handleSuggestion = (message: Message) => {
      const request = pending.current;
      if (!request || message.causation_id !== request.requestId) return;
      const { data } = parseCombatMessage(message, MessageType.AI_SUGGESTION);
      if (data.combatant_id !== request.combatantId) return;
      pending.current = null;
      setSuggestion({ data, version, protocol });
    };
    protocol.registerHandler(MessageType.AI_SUGGESTION, handleSuggestion);
    return () => {
      pending.current = null;
      protocol.unregisterHandler(MessageType.AI_SUGGESTION, handleSuggestion);
    };
  }, [protocol, combatId, version]);

  if (!combat) return null;

  const npcs = combat.combatants.filter((c) => c.is_npc && canTakeCombatAction(c));
  if (!npcs.length) return null;
  const suggestedActor = suggestion?.version === version && suggestion?.protocol === protocol
    ? npcs.find((npc) => npc.combatant_id === suggestion?.data.combatant_id)
    : undefined;

  const setBehavior = (combatant_id: string, behavior: string) =>
    sendDMOverride({
      actorId: combatant_id,
      overrideType: 'configure_ai',
      aiBehavior: behavior,
    });

  const requestSuggestion = (combatantId: string) => {
    if (!protocol) return;
    const message = createCombatMessage(MessageType.AI_ACTION, { combatant_id: combatantId });
    if (!message.message_id) return;
    pending.current = { requestId: message.message_id, combatantId };
    setSuggestion(undefined);
    if (protocol.sendMessage(message) === false) pending.current = null;
  };

  return (
    <div className={styles.panel}>
      <div className={styles.title}>NPC Suggestions</div>
      {npcs.map((npc) => (
        <div key={npc.combatant_id} className={styles.row}>
          <span className={styles.name}>{npc.name}</span>
          <select
            aria-label={`Behavior for ${npc.name}`}
            className={styles.select}
            value={npc.ai_behavior}
            onChange={(e) => setBehavior(npc.combatant_id, e.target.value)}
          >
            {BEHAVIORS.map((b) => (
              <option key={b} value={b}>{b}</option>
            ))}
          </select>
          <button
            className={styles.actBtn}
            disabled={!protocol}
            onClick={() => requestSuggestion(npc.combatant_id)}
            aria-label={`Suggest action for ${npc.name}`}
          >
            Suggest
          </button>
        </div>
      ))}
      {suggestedActor && suggestion && (
        <p className={styles.suggestion} role="status">
          {suggestedActor.name} — {suggestion.data.decision.reasoning || suggestion.data.decision.action_type}
        </p>
      )}
    </div>
  );
}
