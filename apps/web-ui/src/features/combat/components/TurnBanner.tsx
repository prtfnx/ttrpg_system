import { useGameStore } from '@/store';
import { isDM } from '@features/session/types/roles';
import { useCallback, useEffect } from 'react';
import { useCombatCommands } from '../hooks/useCombatCommands';
import { useCombatStore } from '../stores/combatStore';
import { useSessionRulesStore } from '../stores/sessionRulesStore';
import styles from './TurnBanner.module.css';

export function TurnBanner() {
  const combat = useCombatStore((s) => s.combat);
  const getCurrentCombatant = useCombatStore((s) => s.getCurrentCombatant);
  const userId = useGameStore((s) => s.userId);
  const role = useGameStore((s) => s.sessionRole);
  const sessionEndTurn = useSessionRulesStore((s) => s.rules?.allow_player_end_turn);
  const { endTurn: sendEndTurn } = useCombatCommands();

  const current = combat?.phase === 'active' ? getCurrentCombatant() : null;
  const isMyTurn = !!current && userId !== null && current.controlled_by.includes(String(userId));
  const canEndTurn = isMyTurn && (isDM(role) || (sessionEndTurn !== false && combat?.settings?.allow_player_end_turn !== false));

  const endTurn = useCallback(() => {
    if (!current || !canEndTurn) return;
    sendEndTurn(current.combatant_id);
  }, [canEndTurn, current, sendEndTurn]);

  useEffect(() => {
    if (!canEndTurn) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'e' && !e.ctrlKey && !e.altKey && !e.metaKey) endTurn();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [canEndTurn, endTurn]);

  if (!current) return null;

  return (
    <div className={[styles.banner, isMyTurn ? styles.myTurn : styles.otherTurn].join(' ')}>
      {isMyTurn ? (
        <>
          <span>Your Turn!</span>
          {canEndTurn && <button className={styles.endBtn} onClick={endTurn}>End Turn <kbd className={styles.kbd}>[E]</kbd></button>}
        </>
      ) : (
        <span>{current.name}&apos;s Turn</span>
      )}
    </div>
  );
}
