import { useGameStore } from '@/store';
import { isDM } from '@features/session/types/roles';
import { ChevronDown, ChevronUp, Swords } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useCombatSelection } from '../hooks/useCombatSelection';
import { canMoveInCombat, canTakeCombatAction } from '../services/combatEligibility';
import { useCombatStore } from '../stores/combatStore';
import { ActionEconomyBar } from './ActionEconomyBar';
import { ActionPanel } from './ActionPanel';
import { CombatLog } from './CombatLog';
import { CommitButton } from './CommitButton';
import { DMCombatPanel } from './DMCombatPanel';
import { EncounterBuilder } from './EncounterBuilder';
import { GameModeSwitch } from './GameModeSwitch';
import { InitiativePanel } from './InitiativePanel';
import { MovementPlanner } from './MovementPlanner';
import { PlanRecoveryNotice } from './PlanRecoveryNotice';
import { PlanningQueue } from './PlanningQueue';
import styles from './CombatDock.module.css';
import { usePlanningStore } from '../stores/planningStore';
import { getCurrentTurnCombatant } from '../services/combatTurnOrder';

export function CombatDock() {
  const combat = useCombatStore((state) => state.combat);
  const role = useGameStore((state) => state.sessionRole);
  const userId = useGameStore((state) => state.userId);
  const sessionId = useGameStore((state) => state.sessionId);
  const sprites = useGameStore((state) => state.sprites);
  const dmMode = isDM(role);
  const [expanded, setExpanded] = useState(true);
  const [setupOpen, setSetupOpen] = useState(false);
  const { selectedCombatant, selectedCombatantId, selectCombatant } = useCombatSelection();
  const isPlanningMode = usePlanningStore((state) => state.isPlanningMode);
  const selectedSpriteId = usePlanningStore((state) => state.selectedSpriteId);
  const startPlanning = usePlanningStore((state) => state.startPlanning);
  const stopPlanning = usePlanningStore((state) => state.stopPlanning);
  const addAction = usePlanningStore((state) => state.addAction);
  const plannedMoves = usePlanningStore((state) => state.queue);
  const recoveryStatus = usePlanningStore((state) => state.recoveryStatus);

  useEffect(() => {
    setSetupOpen(false);
  }, [sessionId]);

  if (!combat && !dmMode) return recoveryStatus ? <PlanRecoveryNotice /> : null;
  if (!combat && !setupOpen) {
    return (
      <>{recoveryStatus && <PlanRecoveryNotice />}<button type="button" className={styles.setupLauncher} onClick={() => setSetupOpen(true)}>
        <Swords size={15} aria-hidden />
        Set up combat
      </button></>
    );
  }

  const current = getCurrentTurnCombatant(combat);
  const controlsCurrentTurn = combat?.phase === 'active' && !!current && (
    dmMode
    || (userId !== null && current.controlled_by.includes(String(userId)))
  );
  const canPlan = controlsCurrentTurn && (canTakeCombatAction(current) || canMoveInCombat(current));
  const planningCurrentTurn = controlsCurrentTurn && isPlanningMode && selectedSpriteId === current.entity_id;
  const actorMoves = plannedMoves.filter((action) => action.action_type === 'move'
    && action.actor_id === current?.combatant_id && action.table_id === combat?.table_id);
  const lastMove = actorMoves.at(-1);
  const plannedMovement = actorMoves.reduce((total, action) => total + (action.cost_ft ?? 0), 0);
  const planningSprite = planningCurrentTurn && canMoveInCombat(current)
    ? sprites.find((sprite) => sprite.id === selectedSpriteId && sprite.tableId === combat.table_id)
    : undefined;

  return (
    <section className={styles.dock} aria-label="Combat dock">
      {recoveryStatus && <PlanRecoveryNotice />}
      <button
        type="button"
        className={styles.header}
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        <span className={styles.heading}>
          <Swords size={15} aria-hidden />
          {combat ? `Combat · Round ${combat.round_number}` : 'Combat setup'}
        </span>
        <span className={styles.currentName}>
          {current ? `${current.name}'s turn` : 'No active actor'}
        </span>
        {expanded ? <ChevronDown size={16} aria-hidden /> : <ChevronUp size={16} aria-hidden />}
      </button>

      {expanded && (
        <div className={styles.body}>
          {combat && (
            <>
              {current && (
                <div className={styles.actorSummary}>
                  <select
                    aria-label="Inspect combatant"
                    value={selectedCombatantId}
                    onChange={(event) => selectCombatant(event.target.value)}
                  >
                    {combat.combatants.map((combatant) => (
                      <option key={combatant.combatant_id} value={combatant.combatant_id}>
                        {combatant.name}
                      </option>
                    ))}
                  </select>
                  {selectedCombatant?.hp != null && selectedCombatant.max_hp != null && (
                    <span>{selectedCombatant.hp}/{selectedCombatant.max_hp} HP</span>
                  )}
                  {selectedCombatant?.armor_class != null && <span>AC {selectedCombatant.armor_class}</span>}
                  {selectedCombatant && <span>{selectedCombatant.movement_remaining}ft move</span>}
                </div>
              )}
              <ActionEconomyBar />
              {(canPlan || planningCurrentTurn) && (
                <div className={styles.planningControls}>
                  <button
                    type="button"
                    disabled={Boolean(recoveryStatus)}
                    onClick={() => (
                      planningCurrentTurn
                        ? stopPlanning()
                        : startPlanning(current.entity_id)
                    )}
                  >
                    {planningCurrentTurn ? 'Stop planning' : 'Plan turn'}
                  </button>
                </div>
              )}
              <div className={styles.combatGrid}>
                <div className={styles.initiative}>
                  <InitiativePanel />
                </div>
                <div className={styles.actions}>
                  {planningSprite && current && (
                    <MovementPlanner
                      spriteId={planningSprite.id}
                      tableId={combat.table_id}
                      realX={lastMove?.target_x ?? planningSprite.x}
                      realY={lastMove?.target_y ?? planningSprite.y}
                      speedFt={Math.max(0, current.movement_remaining - plannedMovement)}
                      onConfirm={(targetX, targetY, costFt, path) => addAction({
                        actor_id: current.combatant_id,
                        table_id: combat.table_id,
                        path,
                        id: globalThis.crypto?.randomUUID?.() ?? `move-${Date.now()}`,
                        action_type: 'move',
                        label: 'Move',
                        target_x: targetX,
                        target_y: targetY,
                        cost_ft: costFt,
                        cost_type: 'movement',
                      })}
                      onCancel={stopPlanning}
                    />
                  )}
                  <ActionPanel />
                  <PlanningQueue />
                  <CommitButton />
                </div>
              </div>
              <details>
                <summary>Combat log</summary>
                <CombatLog />
              </details>
            </>
          )}

          {dmMode && (
            <details className={styles.dmTools} open={!combat}>
              <summary>DM controls</summary>
              <GameModeSwitch />
              <EncounterBuilder />
              <DMCombatPanel onCancelSetup={() => setSetupOpen(false)} />
            </details>
          )}
        </div>
      )}
    </section>
  );
}
