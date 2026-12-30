import type { CombatCommandBatch } from '@features/combat/hooks/useCombatCommands';
import { PlanRecoveryController } from '@features/combat/services/planRecoveryController';
import { usePlanningStore } from '@features/combat/stores/planningStore';
import { nextCombatSequenceId } from '@features/combat/services/combatSequence';
import { decodeCombatState } from '@features/combat/services/combatStateAdapter';
import { createCombatMessage, parseCombatMessage } from './combatMessages';

// All member variables and methods are now inside the WebClientProtocol class body below.
/**
 * Protocol-compliant WebSocket client that integrates with existing server architecture
 * Handles all message types defined in protocol.py with proper authentication
 */

import { useGameStore } from '@/store';
import { terminalConnectionError } from './connectionErrors';
import type { WallData } from '@/store';
import type { Character } from '@/types';
import { useAssetCharacterCache } from '@features/assets/services/assetCache';
import { sendSpriteMovement } from '@features/combat/services/movementCommand.service';
import { useCombatStore } from '@features/combat/stores/combatStore';
import { useOAStore } from '@features/combat/stores/oaStore';
import {
  assertPaintObject,
  assertPaintObjectInput,
  type PaintObjectInput,
} from '@features/painting/model/paintObject';
import {
  parsePaintObjectEvent,
  parsePaintPreview,
  parsePaintPreviewCancel,
  parsePaintSnapshotChunk,
} from '@features/painting/model/paintProtocol';
import { getCurrentWasmRuntime } from '@lib/wasm/runtime';
import { logger, protocolLogger } from '@shared/utils/logger';
import { applyJsonMergePatch } from '@shared/utils/jsonMergePatch';
import { demoQuery } from '@shared/utils/demoSession';
import { showToast } from '@shared/utils/toast';
import type { Message, MessageHandler } from './message';
import { MessageType, createMessage, parseMessage } from './message';
import { emitProtocolEvent, onProtocolEvent, type ProtocolEventMap } from './protocolEvents';
import { validateTableId } from './tableProtocolAdapter';
import { TableSettingsBuffer } from './tableSettingsBuffer';
import { CommandTracking, MUTATION_MESSAGES, PREVIEW_MESSAGES } from './commandTracking';
import { WallCommandSync } from './wallCommandSync';
import { isRecoveryType } from './operationRecovery';
import { OperationRecoveryController, type OperationRecoveryStatus } from './operationRecoveryController';

type WallCreateInput = Pick<WallData, 'x1' | 'y1' | 'x2' | 'y2'>
  & Partial<Omit<WallData, 'wall_id' | 'table_id' | 'x1' | 'y1' | 'x2' | 'y2'>>;
type WallUpdateInput = Partial<WallCreateInput>;

function parseCharacterVersion(value: unknown, fallback = 1): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

export type ProtocolConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'reconnecting'
  | 'connected'
  | 'timeout';

export interface ProtocolConnectionDiagnostics {
  instanceId: string;
  sessionCode: string;
  state: ProtocolConnectionState;
  transportReadyState: number | null;
  connectionAlive: boolean;
  lastPongAt: number;
  reconnectAttempt: number;
  lastCloseCode: number | null;
  lastCloseReason: string | null;
}

let protocolInstanceSequence = 0;

const SPRITE_PREVIEW_FOR_COMMIT: Partial<Record<MessageType, MessageType>> = {
  [MessageType.SPRITE_MOVE]: MessageType.SPRITE_DRAG_PREVIEW,
  [MessageType.SPRITE_SCALE]: MessageType.SPRITE_RESIZE_PREVIEW,
  [MessageType.SPRITE_ROTATE]: MessageType.SPRITE_ROTATE_PREVIEW,
};
const SPRITE_PREVIEW_TYPES = new Set(Object.values(SPRITE_PREVIEW_FOR_COMMIT));


export class WebClientProtocol {
  private static readonly PAINT_PREVIEW_BUFFER_LIMIT_BYTES = 64 * 1024;
  private handlers = new Map<MessageType, Set<MessageHandler>>();
  private websocket: WebSocket | null = null;
  private connecting: boolean = false;
  private messageQueue: Message[] = [];
  private pingInterval: number | null = null;
  private pingEnabled: boolean = false;
  private sessionCode: string;
  private userId: number | null = null;
  private canvasPipelining = false;
  private readonly retiredTableIds = new Set<string>();
  private readonly operationRecovery: OperationRecoveryController;
  private readonly planRecovery: PlanRecoveryController;
  private readonly recoveredTableResponses = new WeakSet<Message>();
  private awaitingWelcome = false;

  // Reconnection with exponential backoff
  private reconnectAttempts = 0;
  private readonly MAX_RECONNECT_ATTEMPTS = 10;
  private readonly BASE_RECONNECT_DELAY = 1000;
  private readonly MAX_RECONNECT_DELAY = 30000;
  private reconnectTimer: number | null = null;
  private reconnectEnabled = false;
  private rejectPendingConnection: ((error: Error) => void) | null = null;

  // Heartbeat mechanism to detect dead connections
  private lastPongReceived: number = Date.now();
  private lastMessageReceived: number = Date.now();
  private pongTimeout: number | null = null;
  private readonly PONG_TIMEOUT_MS = 5000; // 5 seconds to receive pong
  private connectionAlive: boolean = false;
  private connectionState: ProtocolConnectionState = 'disconnected';
  private connectionStateListeners: Set<(state: ProtocolConnectionState) => void> = new Set();
  private readonly instanceId = `protocol-${++protocolInstanceSequence}`;
  private lastCloseCode: number | null = null;
  private lastCloseReason: string | null = null;

  // Message batching
  private batchQueue: Message[] = [];
  private batchTimer: number | null = null;
  private cleanupProtocolMessageSender: (() => void) | null = null;
  private pendingCharacterUpdates = new Map<string, {
    characterId: string;
    updates: Record<string, unknown>;
    userId: number;
    retryCount: number;
    message: Message;
    sent: boolean;
    outcomeUnknown?: boolean;
    recoveryProbeSent?: boolean;
    journaled?: boolean;
  }>();
  private characterRecoveryInstance: string | null = null;
  private characterResyncNeeded = new Set<string>();
  private choiceRecoveryProbes = new Set<string>();
  private unknownTableProbes = new Set<string>();
  private sessionSettingsProbeId?: string;
  private multiclassRecoveryProbes = new Set<string>();
  private pendingCharacterCreates = new Map<string, string>();
  private readonly BATCH_DELAY_MS = 30;
  private readonly MAX_BATCH_SIZE = 15;
  private readonly MAX_OUTBOUND_FRAME_BYTES = 64 * 1024;
  private incomingChain: Promise<void> = Promise.resolve();
  private readonly resyncs = new Map<string, { requestId: string; watermark: string[]; received?: boolean;
    startedAt: number; timer?: ReturnType<typeof setTimeout> }>();
  private readonly commandTracking = new CommandTracking();
  private readonly optimisticSpriteRequests = new Set<string>();
  private readonly spritePreviewScopes = new Map<string, { id: string; sequence: number }>();
  private readonly pendingWallCreates = new Map<string, { tableId: string; commands: Message[] }>();
  private pendingCoverQuery?: { tableId: string; messageId: string };
  private readonly wallSync = new WallCommandSync({
    read: () => useGameStore.getState().walls ?? [], active: () => useGameStore.getState().activeTableId,
    render: (id, wall) => {
      const store = useGameStore.getState();
      if (!wall) store.removeWall(id);
      else if (store.walls?.some(item => item.wall_id === id)) store.updateWall(id, wall);
      else store.addWall(wall);
    },
  });
  private readonly settingsBuffer = new TableSettingsBuffer({
    read: () => {
      const state = useGameStore.getState();
      return { grid_cell_px: state.gridCellPx, cell_distance: state.cellDistance, distance_unit: state.distanceUnit,
        grid_enabled: state.gridEnabled, snap_to_grid: state.gridSnapping, grid_color_hex: state.gridColorHex,
        background_color_hex: state.backgroundColorHex };
    },
    apply: (tableId, settings) => this.applyTableSettings({ ...settings, table_id: tableId }),
    send: message => this.sendMessage(message),
    connected: () => this.websocket?.readyState === WebSocket.OPEN && !this.awaitingWelcome && this.operationRecovery.ready(),
  });

  /** Queue message for batching, flush after short delay or if batch is large */
  queueMessage(msg: Message) {
    // Skip batching if connection is not stable
    if (this.websocket?.readyState !== WebSocket.OPEN) {
      return;
    }

    if (PREVIEW_MESSAGES.has(msg.type)) {
      if (this.websocket.bufferedAmount > 64 * 1024) return;
      const spritePreview = SPRITE_PREVIEW_TYPES.has(msg.type);
      const id = msg.data?.id ?? (spritePreview ? msg.data?.sprite_id : undefined);
      this.batchQueue = this.batchQueue.filter(item => item.type !== msg.type || item.data?.table_id !== msg.data?.table_id
        || (item.data?.id ?? (spritePreview ? item.data?.sprite_id : undefined)) !== id);
    }

    this.batchQueue.push(msg);
    
    // Start timer if not already running
    if (!this.batchTimer) {
      this.batchTimer = window.setTimeout(() => this.sendBatch(), this.BATCH_DELAY_MS);
    }
    
    // Send immediately if batch is getting large
    if (this.batchQueue.length >= this.MAX_BATCH_SIZE) {
      this.sendBatch();
    }
  }

  /** Send all batched messages as a single batch */
  sendBatch(): boolean {
    // Clear timer first
    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
      this.batchTimer = null;
    }
    
    const now = Date.now();
    this.batchQueue = this.batchQueue.filter(message => !SPRITE_PREVIEW_TYPES.has(message.type)
      || typeof message.data?.expires_at !== 'number' || message.data.expires_at > now);
    if (this.batchQueue.length === 0) {
      return true;
    }
    if (this.awaitingWelcome) return false;
    
    // Check connection state before attempting to send
    if (this.websocket?.readyState !== WebSocket.OPEN) {
      // Keep messages in queue for retry when connection is restored
      return false;
    }

    try {
      while (this.batchQueue.length) {
        const messages: Message[] = [];
        const batchMessage = createMessage(MessageType.BATCH_REQUEST, { messages }, 1);
        let bytes = new TextEncoder().encode(JSON.stringify(batchMessage)).length;
        for (const queued of this.batchQueue.slice(0, this.MAX_BATCH_SIZE)) {
          const message = this.operationRecovery.admit(queued);
          const memberBytes = new TextEncoder().encode(JSON.stringify(message)).length + (messages.length ? 1 : 0);
          if (bytes + memberBytes > this.MAX_OUTBOUND_FRAME_BYTES) break;
          messages.push(message);
          bytes += memberBytes;
        }
        // A valid single message can fit the frame budget while its additional
        // batch envelope does not. Send it directly, retaining causal order.
        const sent = messages.length ? messages : [this.operationRecovery.admit(this.batchQueue[0]!)];
        this.websocket.send(JSON.stringify(messages.length ? batchMessage : sent[0]));
        for (const message of sent) {
          this.commandTracking.markSent(message.message_id);
          if (!message.message_id) continue;
          const pendingUpdate = this.pendingCharacterUpdates.get(message.message_id);
          if (pendingUpdate) pendingUpdate.sent = true;
        }
        this.batchQueue.splice(0, sent.length);
      }
      logger.debug('Protocol: Batch sent successfully');
      return true;
    } catch (error) {
      logger.error('Protocol: Failed to send batch:', error);
      // Retain exact identities and causal order for the replacement socket.
      this.closeForReconnect('Batch transmission failed');
      return false;
    }
  }

  /** Flush any pending batched messages when connection is restored */
  flushPendingBatches() {
    if (this.batchQueue.length > 0) {
      this.sendBatch();
    }
  }

  /** Send only changed fields (delta) for updates */
  sendDelta(type: MessageType, id: string, changes: Record<string, unknown>) {
    const msg: Message = {
      type,
      data: { id, changes },
      priority: 1,
      version: "1"
    };
    this.queueMessage(msg);
  }

  /** Override sendMessage to use batching for non-critical messages */
  sendMessage(message: Message): boolean {
    if (isRecoveryType(message.type) && this.awaitingWelcome) return false;
    if (message.type !== MessageType.TABLE_DELETE && typeof message.data?.table_id === 'string'
      && this.retiredTableIds.has(message.data.table_id)
      && !(message.type === MessageType.TABLE_SETTINGS_UPDATE && this.operationRecovery.owns(message.message_id))) return false;
    if (message.type === MessageType.COMBAT_COMMAND
      && usePlanningStore.getState().pendingSubmission?.sequenceId === message.data?.sequence_id
      && !this.planRecovery.admit(message.data as CombatCommandBatch)) return false;
    this.prepareSpritePreviewScope(message);
    if (new TextEncoder().encode(JSON.stringify(message)).length > this.MAX_OUTBOUND_FRAME_BYTES) {
      logger.error('Protocol message exceeds the 64 KiB frame limit', message.type);
      return false;
    }
    if (message.type !== MessageType.TABLE_SETTINGS_UPDATE) this.settingsBuffer.flush();
    // Critical messages (table, actions, player, assets) sent immediately
    const critical = [
      'table_data', 'table_update_request', 'table_list_request', 'table_request', 'new_table_request', 'table_delete',
      'batch_request',
      'player_kick_request', 'player_ban_request', 'player_list_request',
      'character_save', 'character_load', 'character_roll', 'xp_award', 'multiclass_request',
      'character_draft_create_request', 'character_draft_update_request',
      'character_draft_finalize_request', 'character_draft_abandon_request',
      'asset_upload_request', 'asset_download_request', 'asset_list_request', 'asset_delete_request', 'asset_hash_check',
      'measurement_upsert', 'measurement_delete', 'measurement_clear', 'measurement_sync',
    ];

    const durableDuringReconnect = [
      'character_save_request', 'character_load_request', 'character_list_request',
      'character_delete_request', 'character_update', 'character_log_request',
    ];

    if (this.websocket?.readyState !== WebSocket.OPEN) {
      if ((critical.includes(message.type) && !MUTATION_MESSAGES.has(message.type)) || durableDuringReconnect.includes(message.type)) {
        this.messageQueue.push(message);
      }
      return false;
    }

    if (critical.includes(message.type) && !this.sendBatch()) return false;

    const nestedTableId = message.type === MessageType.TABLE_UPDATE_REQUEST
      ? (message.data?.data as Record<string, unknown> | undefined)?.table_id : undefined;
    if (!this.commandTracking.track(message,
      typeof message.data?.table_id === 'string' ? message.data.table_id
        : typeof nestedTableId === 'string' ? nestedTableId : null,
      tableId => this.resynchronizeTable(tableId), () => this.reconcileSessionSettings())) return false;
    try { message = this.operationRecovery.admit(message); }
    catch {
      this.commandTracking.forgetUnsent(message.message_id);
      showToast.error('The change could not be queued safely. Review saved changes before retrying.');
      return false;
    }
    const characterUpdate = message.message_id ? this.pendingCharacterUpdates.get(message.message_id) : undefined;
    if (characterUpdate && this.operationRecovery.owns(message.message_id)) characterUpdate.journaled = true;
    this.previewSpriteCommand(message);
    if (new Set<MessageType>([MessageType.WALL_CREATE, MessageType.WALL_UPDATE, MessageType.WALL_REMOVE, MessageType.DOOR_TOGGLE]).has(message.type)) {
      queueMicrotask(() => { if (message.message_id && this.commandTracking.has(message.message_id)) this.wallSync.stage(message); });
      if (message.type === MessageType.WALL_CREATE && message.message_id && !this.pendingWallCreates.has(message.message_id)) {
        this.pendingWallCreates.set(message.message_id, { tableId: String(message.data?.table_id), commands: [] });
      } else if (typeof message.data?.wall_id === 'string') {
        const creation = this.pendingWallCreates.get(message.data.wall_id);
        if (creation) { creation.commands.push(message); return true; }
      }
    }
    const previewType = SPRITE_PREVIEW_FOR_COMMIT[message.type];
    if (previewType) {
      this.batchQueue = this.batchQueue.filter(item => item.type !== previewType
        || item.data?.table_id !== message.data?.table_id
        || (item.data?.id ?? item.data?.sprite_id) !== message.data?.sprite_id
        || (message.data?.preview_id !== undefined && item.data?.preview_id !== message.data.preview_id));
    }

    if (critical.includes(message.type)) {
      logger.debug('Protocol: Sending critical message:', message.type);
      try { this.websocket.send(JSON.stringify(message)); this.commandTracking.markSent(message.message_id); }
      catch {
        this.commandTracking.forgetUnsent(message.message_id);
        this.closeForReconnect('Command transmission failed');
        return false;
      }
    } else {
      this.queueMessage(message);
    }
    return true;
  }

  constructor(sessionCode: string, userId?: number) {
    this.sessionCode = sessionCode;
    this.userId = userId ?? null;
    this.operationRecovery = new OperationRecoveryController(sessionCode, {
      isOpen: () => this.websocket?.readyState === WebSocket.OPEN,
      send: message => this.sendMessage(message),
      restore: message => {
        if (message.type === MessageType.TABLE_SETTINGS_UPDATE) this.settingsBuffer.restore(message);
        if (message.type === MessageType.CHARACTER_UPDATE && message.message_id) {
          const characterId = String(message.data?.character_id ?? '');
          this.pendingCharacterUpdates.set(message.message_id, {
            characterId, updates: (message.data?.updates ?? message.data?.character_data ?? {}) as Record<string, unknown>,
            userId: this.userId!, retryCount: 1, message, sent: true, outcomeUnknown: true, journaled: true,
          });
          this.characterResyncNeeded.add(characterId);
        }
      },
      changed: status => emitProtocolEvent('operation-recovery-changed', status),
    });
    this.planRecovery = new PlanRecoveryController(sessionCode, message => this.sendMessage(message));
    this.registerBuiltInHandlers();
    this.setupProtocolMessageSender();
  }

  /**
   * Set the user ID for this protocol instance
   * Should be called after authentication
   */
  setUserId(userId: number): void {
    if (this.userId !== null && this.userId !== userId) {
      this.operationRecovery.clearContext();
      this.planRecovery.clearContext();
      useCombatStore.getState().setCombat(null);
      this.batchQueue = [];
      this.messageQueue = [];
      this.settingsBuffer.dispose();
      this.pendingCharacterUpdates.clear();
      this.characterResyncNeeded.clear();
      this.multiclassRecoveryProbes.clear();
      this.choiceRecoveryProbes.clear();
      this.unknownTableProbes.clear();
      this.characterRecoveryInstance = null;
    }
    this.userId = userId;
  }

  reviewSavedCombatPlan(): void { this.planRecovery.review(); }
  checkSavedCombatPlan(): void { this.planRecovery.retry(); }
  retrySavedCombatStep(): void { this.planRecovery.retrySubmission(); }
  discardSavedCombatPlan(): void { this.planRecovery.discard(); }

  getOperationRecoveryStatus(): OperationRecoveryStatus { return this.operationRecovery.status(); }
  retrySavedOperations(): void { this.operationRecovery.replay(true); }
  discardSavedOperations(): void {
    const characters = [...this.pendingCharacterUpdates].filter(([id]) => this.operationRecovery.owns(id));
    if (this.operationRecovery.discard()) {
      for (const [id, pending] of characters) {
        this.pendingCharacterUpdates.delete(id);
        this.commandTracking.resolveSnapshot([id]);
        this.characterResyncNeeded.add(pending.characterId);
        this.resyncCharacterWhenSettled(pending.characterId);
      }
      this.batchQueue = this.batchQueue.filter(message => {
        if (!isRecoveryType(message.type)) return true;
        this.commandTracking.forgetUnsent(message.message_id);
        return false;
      });
      this.messageQueue = this.messageQueue.filter(message => !isRecoveryType(message.type));
      this.settingsBuffer.dispose();
      const tableId = useGameStore.getState().activeTableId;
      if (tableId) this.resynchronizeTable(tableId);
    }
  }

  /**
   * Get the current user ID
   */
  getUserId(): number | null {
    return this.userId;
  }

  getSessionCode(): string {
    return this.sessionCode;
  }

  // Compendium helpers
  addCompendiumSprite(tableId: string, spriteData: Record<string, unknown>): void {
    validateTableId(tableId);
    this.sendMessage(createMessage(MessageType.COMPENDIUM_SPRITE_ADD, {
      table_id: tableId,
      sprite_data: spriteData,
      session_code: this.sessionCode
    }, 2));
  }

  private setupProtocolMessageSender(): void {
    if (this.cleanupProtocolMessageSender) return;

    // Listen for requests to send protocol messages
    const handleProtocolSendMessage = (detail: { type: string; data: unknown }) => {
      logger.debug('Protocol: Received protocol-send-message event', detail);
      if (detail?.type && detail.data) {
        logger.debug('Protocol: Sending message via WebSocket:', {
          type: detail.type,
          websocketState: this.websocket?.readyState,
          isConnected: this.websocket?.readyState === WebSocket.OPEN
        });
        this.sendMessage(createMessage(
          detail.type as MessageType,
          detail.data as Record<string, unknown>,
          5
        ));
      } else {
        logger.warn('Protocol: Invalid protocol-send-message event detail', detail);
      }
    };
    
    const removeSender = onProtocolEvent('protocol-send-message', handleProtocolSendMessage);
    const removeHydrated = onProtocolEvent('table-sprites-loaded', ({ table_id }) => {
      emitProtocolEvent('table-canonical-snapshot', { tableId: table_id });
      const request = this.resyncs.get(table_id);
      for (const [id, creation] of this.pendingWallCreates) {
        if (creation.tableId !== table_id || request?.received && request.watermark.includes(id)) this.discardWallDependents(id);
      }
      this.wallSync.resolveSnapshot(request?.received ? request.watermark : []);
      if (request?.received) {
        clearTimeout(request.timer);
        this.commandTracking.resolveSnapshot(request.watermark);
        this.settingsBuffer.resolveSnapshot(request.watermark);
        for (const id of request.watermark) this.optimisticSpriteRequests.delete(id);
        emitProtocolEvent('optimistic-sprite-snapshot', { tableId: table_id, requestIds: request.watermark });
        this.resyncs.delete(table_id);
        emitProtocolEvent('table-resync-completed', { tableId: table_id });
      }
      this.settingsBuffer.reapply(table_id);
      this.settingsBuffer.retryUnknown(table_id);
    });
    const removeUncertain = onProtocolEvent('sprite-confirmation-uncertain', ({ tableId }) => this.resynchronizeTable(tableId));
    const removeProgress = onProtocolEvent('table-command-progress', ({ tableId }) => this.advanceTableRecovery(tableId));
    const removeRecoveryProgress = onProtocolEvent('table-recovery-progress', ({ tableId }) => this.advanceTableRecovery(tableId));
    this.cleanupProtocolMessageSender = () => {
      removeSender(); removeHydrated(); removeUncertain(); removeProgress(); removeRecoveryProgress();
    };
    logger.debug('Protocol: Registered protocol-send-message event listener');
  }

  private registerBuiltInHandlers(): void {
    // Core message handlers
    this.registerHandler(MessageType.WELCOME, this.handleWelcome.bind(this));
    this.registerHandler(MessageType.PONG, this.handlePong.bind(this));
    this.registerHandler(MessageType.ERROR, this.handleError.bind(this));
    this.registerHandler(MessageType.SUCCESS, this.handleSuccess.bind(this));
    this.registerHandler(MessageType.BATCH_RESPONSE, this.handleBatch.bind(this));

    // Player management
    this.registerHandler(MessageType.PLAYER_JOINED, this.handlePlayerJoined.bind(this));
    this.registerHandler(MessageType.PLAYER_LEFT, this.handlePlayerLeft.bind(this));
    this.registerHandler(MessageType.PLAYER_LIST_RESPONSE, this.handlePlayerListResponse.bind(this));
    this.registerHandler(MessageType.PLAYER_STATUS_RESPONSE, this.handlePlayerStatus.bind(this));
    this.registerHandler(MessageType.PLAYER_STATUS_CHANGED, this.handlePlayerStatus.bind(this));
    this.registerHandler(MessageType.PLAYER_KICK_RESPONSE, this.handlePlayerKickResponse.bind(this));
    this.registerHandler(MessageType.PLAYER_BAN_RESPONSE, this.handlePlayerBanResponse.bind(this));
    this.registerHandler(MessageType.PLAYER_ROLE_CHANGED, this.handlePlayerRoleChanged.bind(this));

    // Table management
    this.registerHandler(MessageType.TABLE_DATA, this.handleTableData.bind(this));
    this.registerHandler(MessageType.TABLE_UPDATE, this.handleTableUpdate.bind(this));
    this.registerHandler(MessageType.TABLE_RESPONSE, this.handleTableResponse.bind(this));
    this.registerHandler(MessageType.TABLE_LIST_RESPONSE, this.handleTableListResponse.bind(this));
    this.registerHandler(MessageType.NEW_TABLE_RESPONSE, this.handleNewTableResponse.bind(this));
    this.registerHandler(MessageType.TABLE_ACTIVE_RESPONSE, this.handleTableActiveResponse.bind(this));
    this.registerHandler(MessageType.TABLE_ACTIVE_SET_ALL_RESPONSE, this.handleTableActiveSetAllResponse.bind(this));

    // Sprite management
    this.registerHandler(MessageType.SPRITE_CREATE, this.handleSpriteCreate.bind(this));
    this.registerHandler(MessageType.SPRITE_UPDATE, this.handleSpriteUpdate.bind(this));
    this.registerHandler(MessageType.SPRITE_REMOVE, this.handleSpriteRemove.bind(this));
    this.registerHandler(MessageType.SPRITE_MOVE, this.handleSpriteMove.bind(this));
    this.registerHandler(MessageType.SPRITE_SCALE, this.handleSpriteScale.bind(this));
    this.registerHandler(MessageType.SPRITE_ROTATE, this.handleSpriteRotate.bind(this));
    this.registerHandler(MessageType.SPRITE_RESPONSE, this.handleSpriteResponse.bind(this));
    this.registerHandler(MessageType.SPRITE_DATA, this.handleSpriteData.bind(this));
    // Live drag previews from other clients
    this.registerHandler(MessageType.SPRITE_DRAG_PREVIEW, this.handleSpriteDragPreview.bind(this));
    this.registerHandler(MessageType.SPRITE_RESIZE_PREVIEW, this.handleSpriteResizePreview.bind(this));
    this.registerHandler(MessageType.SPRITE_ROTATE_PREVIEW, this.handleSpriteRotatePreview.bind(this));

    // Asset management
    this.registerHandler(MessageType.ASSET_DOWNLOAD_RESPONSE, this.handleAssetDownloadResponse.bind(this));
    this.registerHandler(MessageType.ASSET_LIST_RESPONSE, this.handleAssetListResponse.bind(this));
    this.registerHandler(MessageType.ASSET_UPLOAD_RESPONSE, this.handleAssetUploadResponse.bind(this));
    this.registerHandler(MessageType.ASSET_DELETE_RESPONSE, this.handleAssetDeleteResponse.bind(this));
    this.registerHandler(MessageType.ASSET_HASH_CHECK, this.handleAssetHashCheck.bind(this));

    // Compendium handlers
    this.registerHandler(MessageType.COMPENDIUM_SPRITE_ADD, async (m) => { emitProtocolEvent('compendium-sprite-added', m.data); });
    this.registerHandler(MessageType.COMPENDIUM_SPRITE_UPDATE, async (m) => { emitProtocolEvent('compendium-sprite-updated', m.data); });
    this.registerHandler(MessageType.COMPENDIUM_SPRITE_REMOVE, async (m) => { emitProtocolEvent('compendium-sprite-removed', m.data); });

    // Character management
    this.registerHandler(MessageType.CHARACTER_LOAD_RESPONSE, this.handleCharacterLoadResponse.bind(this));
    this.registerHandler(MessageType.CHARACTER_SAVE_RESPONSE, this.handleCharacterSaveResponse.bind(this));
    this.registerHandler(MessageType.CHARACTER_LIST_RESPONSE, this.handleCharacterListResponse.bind(this));
    this.registerHandler(MessageType.CHARACTER_DELETE_RESPONSE, this.handleCharacterDeleteResponse.bind(this));
    // Character update handlers (delta)
    this.registerHandler(MessageType.CHARACTER_UPDATE, this.handleCharacterUpdate.bind(this));
    this.registerHandler(MessageType.CHARACTER_UPDATE_RESPONSE, this.handleCharacterUpdateResponse.bind(this));
    // Character log and roll results
    this.registerHandler(MessageType.CHARACTER_LOG_RESPONSE, this.handleCharacterLogResponse.bind(this));
    this.registerHandler(MessageType.CHARACTER_ROLL_RESULT, this.handleCharacterRollResult.bind(this));
    this.registerHandler(MessageType.XP_AWARD_RESPONSE, (message) => {
      this.handleCharacterAdvancementResponse(message, 'xp-award-response');
    });
    this.registerHandler(MessageType.MULTICLASS_RESPONSE, (message) => {
      this.handleCharacterAdvancementResponse(message, 'multiclass-response');
    });
    this.registerHandler(MessageType.CHARACTER_DRAFT_CREATE_RESPONSE, async (m) => {
      emitProtocolEvent('character-draft-created', m.data as never);
    });
    this.registerHandler(MessageType.CHARACTER_DRAFT_LIST_RESPONSE, async (m) => {
      emitProtocolEvent('character-draft-list-updated', m.data as never);
    });
    this.registerHandler(MessageType.CHARACTER_DRAFT_LOAD_RESPONSE, async (m) => {
      emitProtocolEvent('character-draft-loaded', m.data as never);
    });
    this.registerHandler(MessageType.CHARACTER_DRAFT_UPDATE_RESPONSE, async (m) => {
      emitProtocolEvent('character-draft-saved', m.data as never);
    });
    this.registerHandler(MessageType.CHARACTER_DRAFT_FINALIZE_RESPONSE, this.handleCharacterDraftFinalized.bind(this));
    this.registerHandler(MessageType.CHARACTER_DRAFT_ABANDON_RESPONSE, async (m) => {
      emitProtocolEvent('character-draft-abandoned', m.data);
    });
    this.registerHandler(MessageType.CHARACTER_DRAFT_UPDATED, async (m) => {
      emitProtocolEvent('character-draft-updated', m.data);
    });
    // Dynamic lighting settings broadcast
    this.registerHandler(MessageType.TABLE_SETTINGS_CHANGED, this.handleTableSettingsChanged.bind(this));
    // Wall segment sync
    this.registerHandler(MessageType.WALL_DATA, this.handleWallData.bind(this));
    // Layer settings persistence
    this.registerHandler(MessageType.LAYER_SETTINGS_UPDATE, this.handleLayerSettingsUpdate.bind(this));

    // Game mode + session rules broadcasts
    this.registerHandler(MessageType.GAME_MODE_STATE, async (m) => {
      const data = m.data as Record<string, unknown>;
      const { useGameModeStore } = await import('@features/combat/stores/gameModeStore');
      if (data.game_mode) useGameModeStore.getState().setMode(data.game_mode as import('@features/combat/stores/gameModeStore').GameMode);
      if (typeof data.round_number === 'number') useGameModeStore.getState().setRoundNumber(data.round_number);
    });
    this.registerHandler(MessageType.SESSION_RULES_CHANGED, async (m) => {
      if ((m.causation_id ?? m.correlation_id) === this.sessionSettingsProbeId) this.sessionSettingsProbeId = undefined;
      const { useSessionRulesStore, DEFAULT_RULES } = await import('@features/combat/stores/sessionRulesStore');
      const rules = m.data?.rules;
      if (rules && typeof rules === 'object' && !Array.isArray(rules)) {
        useSessionRulesStore.getState().setRules({ ...DEFAULT_RULES, session_id: this.sessionCode ?? '', ...rules });
      }
      if (typeof m.data?.mode === 'string') {
        const { useGameModeStore } = await import('@features/combat/stores/gameModeStore');
        useGameModeStore.getState().setMode(m.data.mode as import('@features/combat/stores/gameModeStore').GameMode);
      }
    });

    // Combat.
    const setCombat = async (data: unknown) => {
      const maybeCombat = data && typeof data === 'object' && 'combat' in data ? data.combat : data;
      try {
        const combat = decodeCombatState(maybeCombat);
        if (this.planRecovery.observe(combat)) useCombatStore.getState().setCombat(combat);
      } catch (error) {
        logger.warn('Invalid combat state was ignored', error);
      }
    };
    this.registerHandler(MessageType.COMBAT_STATE, async (m) => {
      const message = parseCombatMessage(m, MessageType.COMBAT_STATE);
      await setCombat(message.data);
      this.planRecovery.receipt(message);
    });
    this.registerHandler(MessageType.TURN_START, async (m) => setCombat(m.data));
    this.registerHandler(MessageType.INITIATIVE_ORDER, async (m) => setCombat(m.data));
    this.registerHandler(MessageType.CONDITIONS_SYNC, async (m) => {
      const d = m.data as { combatant_id: string; conditions: never[] };
      if (d?.combatant_id) useCombatStore.getState().setConditions(d.combatant_id, d.conditions);
    });

    // Concentration.
    this.registerHandler(MessageType.CONCENTRATION_BROKEN, async (m) => {
      const d = m.data as { combatant_id: string; spell: string };
      logger.warn(`[Combat] Concentration broken for ${d?.combatant_id} (${d?.spell})`);
    });

    // Cover zones.
    this.registerHandler(MessageType.COVER_ZONES_SYNC, async (m) => {
      const { data } = parseCombatMessage(m, MessageType.COVER_ZONES_SYNC);
      const pending = this.pendingCoverQuery;
      if (!('zones' in data) || !pending || m.causation_id !== pending.messageId) return;
      this.pendingCoverQuery = undefined;
      if (!this.targetsActiveTable({ table_id: pending.tableId })) return;
      const { useCoverStore } = await import('@features/combat/stores/coverStore');
      useCoverStore.getState().setZones(data.zones, pending.tableId);
    });
    // Opportunity attacks.
    this.registerHandler(MessageType.OPPORTUNITY_ATTACK_WARNING, async (m) => {
      const d = m.data as { entity_id: string; triggers: Array<{ combatant_id: string; name: string }> };
      useOAStore.getState().setWarning(d?.entity_id ?? '', d?.triggers ?? []);
    });
    this.registerHandler(MessageType.OPPORTUNITY_ATTACK_PROMPT, async (m) => {
      const d = m.data as { target_combatant_id: string; target_name: string; attacker_combatant_id: string };
      useOAStore.getState().setPrompt(d);
    });
    // Encounters.
    this.registerHandler(MessageType.ENCOUNTER_STATE, async (m) => {
      if (typeof m.data?.operation_id === 'string') this.choiceRecoveryProbes.delete(m.data.operation_id);
      const { useEncounterStore } = await import('@features/combat/stores/encounterStore');
      useEncounterStore.getState().applyEncounterMessage(m.data);
    });
    this.registerHandler(MessageType.ENCOUNTER_RESULT, async (m) => {
      if (typeof m.data?.operation_id === 'string') this.choiceRecoveryProbes.delete(m.data.operation_id);
      const { useEncounterStore } = await import('@features/combat/stores/encounterStore');
      useEncounterStore.getState().applyEncounterMessage(m.data);
    });
    // Planning commit.
    this.registerHandler(MessageType.ACTION_RESULT, async (m) => {
      const { usePlanningStore } = await import('@features/combat/stores/planningStore');
      const data = parseCombatMessage(m, MessageType.ACTION_RESULT).data;
      const environmentEdit = data.applied?.some(item => typeof item === 'object' && item !== null
        && ['set_terrain', 'add_cover_zone', 'remove_cover_zone'].includes((item as { action_type: string }).action_type));
      const endsCombat = data?.applied?.some((item) => typeof item === 'object' && item !== null
        && (item as { action_type?: string }).action_type === 'end_combat');
      if (data?.combat && !endsCombat) await setCombat(data);

      if (data?.applied?.length) {
        if (data.sequence_id != null && !environmentEdit) {
          usePlanningStore.getState().finishSubmission(data.sequence_id, true);
          if (useOAStore.getState().pendingCombatCommand?.sequence_id === data.sequence_id) {
            useOAStore.getState().clearPendingCombatCommand();
          }
        }
        const resolvedOpportunityAttack = data.applied.some((item) => (
          typeof item === 'object'
          && item !== null
          && (item as { action_type?: string }).action_type === 'resolve_opportunity_attack'
        ));
        if (resolvedOpportunityAttack) {
          useOAStore.getState().clearAll();
        }
        const endedCombat = data.applied.some((item) => (
          typeof item === 'object'
          && item !== null
          && (item as { action_type?: string }).action_type === 'end_combat'
        ));
        if (endedCombat) {
          await setCombat({ combat: null });
        }
        const terrainChange = data.applied.find((item) => typeof item === 'object' && item !== null
          && (item as { action_type?: string }).action_type === 'set_terrain') as
          { result?: { table_id?: string; difficult_terrain?: unknown; occlusion_geometry?: unknown } } | undefined;
        if (terrainChange?.result?.table_id && Array.isArray(terrainChange.result.difficult_terrain)) {
          emitProtocolEvent('table-updated', terrainChange.result.occlusion_geometry
            ? { table_id: terrainChange.result.table_id, type: 'occlusion_geometry', occlusion_geometry: terrainChange.result.occlusion_geometry }
            : { table_id: terrainChange.result.table_id, type: 'terrain_update', difficult_terrain_cells: terrainChange.result.difficult_terrain });
        }
        const coverZoneAdded = data.applied.find((item) => (
          typeof item === 'object'
          && item !== null
          && (item as { action_type?: string }).action_type === 'add_cover_zone'
        )) as { result?: { table_id?: string; zone?: import('@features/combat/stores/coverStore').CoverZone } } | undefined;
        const coverZoneRemoved = data.applied.find((item) => (
          typeof item === 'object'
          && item !== null
          && (item as { action_type?: string }).action_type === 'remove_cover_zone'
        )) as { result?: { table_id?: string; zone_id?: string } } | undefined;
        const added = coverZoneAdded?.result;
        const removed = coverZoneRemoved?.result;
        const tableId = added?.table_id ?? removed?.table_id;
        if (!data.duplicate && tableId && this.targetsActiveTable({ table_id: tableId })) {
          const { useCoverStore } = await import('@features/combat/stores/coverStore');
          if (added?.zone) {
            useCoverStore.getState().addZone(added.zone, tableId);
          }
          if (removed?.zone_id) {
            useCoverStore.getState().removeZone(removed.zone_id, tableId);
          }
        }
      }
      if (data?.sequence_id != null && !environmentEdit) {
        emitProtocolEvent('sprite-action-confirmed', { actionId: String(data.sequence_id) });
      }
      if (data.resync_required && data.combat?.table_id) {
        this.resynchronizeTable(data.combat.table_id);
      }
    });
    this.registerHandler(MessageType.ACTION_REJECTED, async (m) => {
      const data = parseCombatMessage(m, MessageType.ACTION_REJECTED).data;
      if (data && Object.hasOwn(data, 'combat')) await setCombat(data);
      if (data?.details?.code === 'opportunity_attack_warning') {
        const entityId = typeof data.details.entity_id === 'string' ? data.details.entity_id : '';
        const triggers = Array.isArray(data.details.triggers) ? data.details.triggers.filter(
          (item: unknown): item is { combatant_id: string; name: string } => typeof item === 'object' && item !== null
            && 'combatant_id' in item && typeof item.combatant_id === 'string' && 'name' in item && typeof item.name === 'string',
        ) : [];
        useOAStore.getState().setWarning(entityId, triggers);
        showToast.warning(data?.reason ?? 'Opportunity attack warning');
        return;
      }
      if (data?.sequence_id != null) {
        const { usePlanningStore } = await import('@features/combat/stores/planningStore');
        if (!this.planRecovery.retainRejection(data)) usePlanningStore.getState().finishSubmission(data.sequence_id, false);
        if (useOAStore.getState().pendingCombatCommand?.sequence_id === data.sequence_id) {
          useOAStore.getState().clearPendingCombatCommand();
        }
        emitProtocolEvent('sprite-action-rejected', {
          actionId: String(data.sequence_id),
          reason: data.reason ?? 'Action rejected',
        });
      }
      showToast.error(data?.reason ?? 'Action rejected');
    });

    // Authoritative paint objects and ephemeral previews.
    this.registerHandler(MessageType.CANVAS_COMMAND_RESULT, message => {
      emitProtocolEvent('canvas-command-result', message.data);
    });
    this.registerHandler(MessageType.CANVAS_HISTORY_STATE, message => {
      emitProtocolEvent('canvas-history-state', message.data);
    });
    this.registerHandler(MessageType.PAINT_OBJECT_EVENT, (message) => {
      const event = parsePaintObjectEvent(message.data);
      emitProtocolEvent('paint-object-event', event);
      emitProtocolEvent('canvas-canonical-object', { operationId: message.correlation_id, tableId: event.table_id,
        kind: 'paint', id: event.action === 'delete' ? event.deleted_id : event.object.id,
        object: event.action === 'delete' ? null : event.object });
    });
    this.registerHandler(MessageType.PAINT_SNAPSHOT_CHUNK, (message) => {
      emitProtocolEvent('paint-snapshot-chunk', parsePaintSnapshotChunk(message.data, message.correlation_id));
    });
    this.registerHandler(MessageType.PAINT_PREVIEW, (message) => {
      emitProtocolEvent('paint-preview', parsePaintPreview(message.data));
    });
    this.registerHandler(MessageType.PAINT_PREVIEW_CANCEL, (message) => {
      emitProtocolEvent('paint-preview-cancel', parsePaintPreviewCancel(message.data));
    });
    // Completed measurements and geometric shapes.
    this.registerHandler(MessageType.MEASUREMENT_UPSERT, (message) => {
      emitProtocolEvent('measurement-upserted', message.data);
    });
    this.registerHandler(MessageType.MEASUREMENT_DELETE, (message) => {
      emitProtocolEvent('measurement-deleted', message.data);
    });
    this.registerHandler(MessageType.MEASUREMENT_CLEAR, (message) => {
      emitProtocolEvent('measurements-cleared', message.data);
    });
    this.registerHandler(MessageType.MEASUREMENT_SYNC, (message) => {
      emitProtocolEvent('measurements-synced', message.data);
    });
  }

  registerHandler(type: MessageType, handler: MessageHandler): void {
    const handlers = this.handlers.get(type) ?? new Set<MessageHandler>();
    handlers.add(handler);
    this.handlers.set(type, handlers);
  }

  // Supplying a handler removes only that subscriber. Omitting it preserves
  // the legacy "remove all" behavior for protocol-owned teardown.
  unregisterHandler(type: MessageType, handler?: MessageHandler): void {
    if (!handler) {
      this.handlers.delete(type);
      return;
    }
    const handlers = this.handlers.get(type);
    handlers?.delete(handler);
    if (handlers?.size === 0) this.handlers.delete(type);
  }

  async connect(): Promise<void> {
    this.setupProtocolMessageSender();
    this.reconnectEnabled = true;
    this.cancelReconnectTimer();
    this.notifyConnectionState('connecting');
    return this.openSocket();
  }

  private async openSocket(): Promise<void> {
    // Use dynamic WebSocket URL based on current location
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const host = window.location.host;
    protocolLogger.connection('WebSocket URL', `${protocol}//${host}/ws/game/${this.sessionCode}`);
    const demo = demoQuery(this.sessionCode);
    const wsUrl = `${protocol}//${host}/ws/game/${this.sessionCode}${demo}${demo ? '&' : '?'}operation_recovery=session-operations-v1&operation_recovery_extended=session-operations-v2`;
    // Debug: report the exact session code the browser will use for the WS connect
    protocolLogger.connection('Connecting to session code', this.sessionCode);

    return new Promise((resolve, reject) => {
      try {
        if (this.connecting) {
          logger.debug('connect() called but already connecting for', this.sessionCode);
          return reject(new Error('Already connecting'));
        }
        this.connecting = true;
        if (this.websocket?.readyState === WebSocket.OPEN && this.connectionAlive) {
          this.connecting = false;
          return resolve();
        }

        this.canvasPipelining = false;
        const socket = new WebSocket(wsUrl);
        this.websocket = socket;
        let settled = false;
        const resolveConnection = () => {
          if (settled) return;
          settled = true;
          if (this.rejectPendingConnection === rejectConnection) {
            this.rejectPendingConnection = null;
          }
          resolve();
        };
        const rejectConnection = (error: Error) => {
          if (settled) return;
          settled = true;
          if (this.rejectPendingConnection === rejectConnection) {
            this.rejectPendingConnection = null;
          }
          reject(error);
        };
        this.rejectPendingConnection = rejectConnection;

        this.awaitingWelcome = true;
        socket.onopen = () => {
          if (this.websocket !== socket) return;
          protocolLogger.connection('WebSocket connected to authenticated session', this.sessionCode);
          this.connectionAlive = true;
          this.reconnectAttempts = 0;
          this.lastPongReceived = Date.now();
          this.lastMessageReceived = Date.now();
          this.lastCloseCode = null;
          this.lastCloseReason = null;
          this.notifyConnectionState('connected');
          // Welcome supplies the actor/session scope for every retained retry.
          const activeTableId = useGameStore.getState().activeTableId;
          if (activeTableId && (this.commandTracking.watermark(activeTableId).length
            || this.settingsBuffer.hasUncertain(activeTableId))) this.resynchronizeTable(activeTableId);
          // Auto-start heartbeat for connection monitoring
          this.startPing();
          this.connecting = false;
          resolveConnection();
        };

        socket.onmessage = (event) => {
          if (this.websocket !== socket) return;
          this.incomingChain = this.incomingChain.then(async () => {
            if (this.websocket === socket) await this.handleIncomingMessage(event.data);
          });
        };

        socket.onclose = (event) => {
          if (this.websocket !== socket) return;
          for (const request of this.resyncs.values()) clearTimeout(request.timer);
          this.resyncs.clear();
          logger.debug(`[Protocol] WebSocket CLOSED - code: ${event.code}, reason: '${event.reason}', wasClean: ${event.wasClean}`);
          protocolLogger.connection('WebSocket connection closed', { code: event.code, reason: event.reason });
          this.websocket = null;
          this.connectionAlive = false;
          this.markCharacterUpdatesUncertain();
          this.choiceRecoveryProbes.clear();
          this.unknownTableProbes.clear();
          this.sessionSettingsProbeId = undefined;
          this.multiclassRecoveryProbes.clear();
          this.settingsBuffer.connectionLost();
          this.operationRecovery.connectionLost();
          this.planRecovery.connectionLost();
          this.discardSocketScopedMessages();
          this.awaitingWelcome = true;
          if (this.operationRecovery.usesJournal()) {
            this.batchQueue = this.batchQueue.filter(message => !this.operationRecovery.owns(message.message_id));
            this.messageQueue = this.messageQueue.filter(message => !this.operationRecovery.owns(message.message_id));
          }
          this.lastCloseCode = event.code;
          this.lastCloseReason = this.sanitizeCloseReason(event.reason);
          this.notifyConnectionState('disconnected');
          this.stopPingInterval();
          this.connecting = false;
          
          if (event.code === 1008 || event.code === 4003) {
            this.reconnectEnabled = false;
            logger.debug(`[Protocol]  Code 1008 detected. Reason: '${event.reason}'`);
            if (event.reason === 'Demo expired') {
              showToast.info('Your demo has expired. Start a new demo or leave to continue with your account.');
              rejectConnection(new Error('Demo expired'));
              return;
            } else if (event.reason === 'Kicked from session') {
              logger.warn('KICKED FROM SESSION - NOT RECONNECTING');
              showToast.error('You have been kicked from the session');
              rejectConnection(new Error('Kicked from session'));
              return; // Prevent reconnection
            } else {
              logger.warn(`Code 1008 but different reason: '${event.reason}'`);
              rejectConnection(new Error(terminalConnectionError(this.getConnectionDiagnostics())!));
              return; // Prevent reconnection
            }
          } else if (this.isRetryableCloseCode(event.code)) {
            logger.debug(`[Protocol] Retryable closure (code ${event.code}) - scheduling reconnection...`);
            rejectConnection(new Error(`WebSocket closed before connecting (code ${event.code})`));
            this.scheduleReconnect();
          } else {
            this.reconnectEnabled = false;
            logger.debug(`[Protocol] Terminal closure (code ${event.code}) - no reconnection`);
            rejectConnection(new Error(`WebSocket closed (code ${event.code})`));
          }
        };

        socket.onerror = (error) => {
          if (this.websocket !== socket) return;
          logger.error('WebSocket error:', error);
          rejectConnection(new Error('WebSocket connection failed'));
          this.notifyConnectionState('disconnected');
          this.closeForReconnect('Transport error');
        };

      } catch (error) {
        this.connecting = false;
        reject(error);
        this.scheduleReconnect();
      }
    });
  }

  private async handleIncomingMessage(data: string): Promise<void> {
    try {
      const message = parseMessage(data);
      this.lastMessageReceived = Date.now();
      this.observeOutcome(message);
      
      // Log all incoming messages for debugging
      if (message.type === 'pong') {
        logger.debug('[Protocol]  Received PONG message from server');
      }
      
      const handlers = this.handlers.get(message.type);
      
      if (handlers?.size) {
        for (const handler of Array.from(handlers)) {
          await handler(message);
        }
      } else {
        logger.warn('No handler for message type:', message.type);
      }
    } catch (error) {
      logger.error('Error handling incoming message:', error);
      const tableId = useGameStore.getState().activeTableId;
      if (tableId) this.resynchronizeTable(tableId);
    }
  }

  private observeOutcome(message: Message): void {
    if (this.operationRecovery.wasRestored(message.causation_id ?? message.correlation_id)
      && message.type === MessageType.NEW_TABLE_RESPONSE) {
      this.recoveredTableResponses.add(message);
    }
    this.operationRecovery.outcome(message);
    if (message.type === MessageType.CANVAS_COMMAND_RESULT && (message.data?.code === 'outcome_unknown'
      || message.data?.code === 'forbidden' && message.data?.resync_required === true)) return;
    if (message.data?.outcome === 'unknown') return;
    if (message.data?.code === 'choice_outcome_unknown') return;
    const multiclassId = message.data?.operation_id ?? message.causation_id ?? message.correlation_id;
    if (message.type === MessageType.MULTICLASS_RESPONSE && (message.data?.outcome === 'unknown'
      || (message.data?.success === false && message.data?.not_accepted !== true
        && typeof multiclassId === 'string' && this.multiclassRecoveryProbes.has(multiclassId)))) return;
    if (message.data?.code === 'character_outcome_unknown'
      && typeof multiclassId === 'string' && this.multiclassRecoveryProbes.has(multiclassId)) return;
    const request = this.commandTracking.settle(message);
    if (!request) return;
    if (request.message_id) this.unknownTableProbes.delete(request.message_id);
    if (typeof request.data?.table_id === 'string') {
      emitProtocolEvent('table-command-progress', { tableId: request.data.table_id });
    }
    const rejected = message.type === MessageType.ERROR || message.type === MessageType.ACTION_REJECTED
      || message.data?.success === false;
    const optimistic = request.message_id && this.optimisticSpriteRequests.delete(request.message_id);
    if (optimistic) emitProtocolEvent('optimistic-sprite-settled', { requestId: request.message_id!, accepted: !rejected });
    if (!rejected) return;
    const wallReverted = request.message_id ? this.wallSync.reject(request.message_id) : false;
    if (request.type === MessageType.WALL_CREATE && request.message_id) this.discardWallDependents(request.message_id);
    message.data ??= {};
    const payload = request.data ?? {};
    if (request.type === MessageType.SPRITE_CREATE) {
      const sprite = payload.sprite_data as { sprite_id?: string } | undefined;
      if (sprite?.sprite_id) message.data.client_temp_id = sprite.sprite_id;
    }
    // Older handlers may omit the action echo. The envelope still identifies it.
    if (payload.action_id && !message.data.action_id) message.data.action_id = payload.action_id;
    if (payload.operation_id && !message.data.operation_id) message.data.operation_id = payload.operation_id;
    if (typeof payload.table_id === 'string' && !message.data.table_id) message.data.table_id = payload.table_id;
    if (request.type === MessageType.CANVAS_COMMAND && message.type !== MessageType.CANVAS_COMMAND_RESULT) {
      emitProtocolEvent('canvas-command-result', { ...message.data, success: false });
    }
    const owned = new Set<MessageType>([MessageType.SPRITE_MOVE, MessageType.SPRITE_SCALE, MessageType.SPRITE_ROTATE,
      MessageType.TABLE_SETTINGS_UPDATE, MessageType.CANVAS_COMMAND, MessageType.PAINT_OBJECT_CREATE,
      MessageType.PAINT_OBJECT_UPDATE, MessageType.PAINT_OBJECT_DELETE]);
    if (!optimistic && !wallReverted && !owned.has(request.type) && typeof payload.table_id === 'string') {
      this.resynchronizeTable(payload.table_id);
    }
  }

  private prepareSpritePreviewScope(message: Message): void {
    const preview = SPRITE_PREVIEW_TYPES.has(message.type);
    const kind = preview ? message.type : SPRITE_PREVIEW_FOR_COMMIT[message.type];
    const data = message.data;
    if (!kind || !data || typeof data.table_id !== 'string') return;
    const id = preview ? data.id ?? data.sprite_id : data.sprite_id;
    if (typeof id !== 'string') return;
    const key = JSON.stringify([data.table_id, id, kind]);
    const existing = this.spritePreviewScopes.get(key);
    if (preview) {
      const sequence = typeof data.sequence === 'number' ? data.sequence : 0;
      const scope = existing && sequence > existing.sequence ? existing : { id: crypto.randomUUID(), sequence };
      scope.sequence = sequence;
      this.spritePreviewScopes.set(key, scope);
      if (this.spritePreviewScopes.size > 512) this.spritePreviewScopes.delete(this.spritePreviewScopes.keys().next().value!);
      data.preview_id = scope.id;
      data.ttl_ms = 1500;
      data.expires_at ??= Date.now() + 1500;
      data.sequence ??= sequence;
    } else if (existing) {
      data.preview_id ??= existing.id;
      if (data.preview_id === existing.id) this.spritePreviewScopes.delete(key);
    }
  }

  private previewSpriteCommand(message: Message): void {
    if (message.type === MessageType.SPRITE_CREATE && message.message_id) {
      const sprite = message.data?.sprite_data as Record<string, unknown> | undefined;
      if (sprite && typeof sprite === 'object') {
        sprite.sprite_id ??= crypto.randomUUID();
        const id = sprite.sprite_id, tableId = message.data?.table_id, requestId = message.message_id;
        queueMicrotask(() => {
          if (this.commandTracking.has(requestId) && tableId === useGameStore.getState().activeTableId
            && !useGameStore.getState().sprites?.some(item => item.id === id)) {
            emitProtocolEvent('optimistic-sprite-create', { ...sprite, table_id: tableId });
          }
        });
      }
      return;
    }
    if (message.type !== MessageType.SPRITE_REMOVE && message.type !== MessageType.SPRITE_UPDATE) return;
    const data = message.data, requestId = message.message_id;
    if (!requestId || typeof data?.table_id !== 'string' || typeof data.sprite_id !== 'string') return;
    const patch: Partial<import('@/types').Sprite> = {};
    for (const field of ['x', 'y', 'width', 'height', 'rotation', 'hp', 'ac'] as const) {
      if (typeof data[field] === 'number' && Number.isFinite(data[field])) patch[field] = data[field];
    }
    for (const field of ['name', 'layer', 'texture', 'metadata'] as const) {
      if (typeof data[field] === 'string') patch[field] = data[field];
    }
    if (typeof data.max_hp === 'number') patch.maxHp = data.max_hp;
    if (Array.isArray(data.controlled_by)) patch.controlledBy = data.controlled_by.map(String);
    if (typeof data.character_id === 'string') patch.characterId = data.character_id;
    const detail: ProtocolEventMap['optimistic-sprite-command'] = { requestId, tableId: data.table_id,
      spriteId: data.sprite_id, kind: message.type === MessageType.SPRITE_REMOVE ? 'remove' : 'update', patch };
    // A Rust callback may still hold its renderer borrow until the stack unwinds.
    queueMicrotask(() => {
      if (!this.commandTracking.has(requestId)) return;
      emitProtocolEvent('optimistic-sprite-command', detail);
      if (detail.handled) this.optimisticSpriteRequests.add(requestId);
    });
  }

  // ...existing code...

  private flushMessageQueue(): void {
    if (this.awaitingWelcome) return;
    while (this.messageQueue.length > 0 && this.websocket?.readyState === WebSocket.OPEN) {
      const message = this.messageQueue[0]!;
      if (this.operationRecovery.owns(message.message_id)) { this.messageQueue.shift(); continue; }
      let admitted: Message;
      try { admitted = this.operationRecovery.admit(message); }
      catch { return; }
      try { this.websocket.send(JSON.stringify(admitted)); }
      catch { this.closeForReconnect('Queued transmission failed'); return; }
      this.messageQueue.shift();
      if (message.message_id) {
        const pendingUpdate = this.pendingCharacterUpdates.get(message.message_id);
        if (pendingUpdate) {
          pendingUpdate.sent = true;
          pendingUpdate.journaled = this.operationRecovery.owns(message.message_id);
        }
      }
    }
  }

  private resendUnacknowledgedCharacterUpdates(): void {
    if (this.websocket?.readyState !== WebSocket.OPEN) return;
    for (const pending of this.pendingCharacterUpdates.values()) {
      if (pending.journaled) continue;
      if (pending.sent) {
        try {
          const original = this.operationRecovery.admit(pending.message);
          pending.journaled = this.operationRecovery.owns(original.message_id);
          this.websocket.send(JSON.stringify(original));
        }
        catch { this.closeForReconnect('Retry transmission failed'); return; }
      }
    }
  }

  private markCharacterUpdatesUncertain(): void {
    for (const pending of this.pendingCharacterUpdates.values()) {
      if (!pending.sent) continue;
      pending.outcomeUnknown = true;
      pending.recoveryProbeSent = false;
      this.characterResyncNeeded.add(pending.characterId);
    }
  }

  /** Start sending keep-alive pings to server (30s interval) */
  public startPing(): void {
    if (this.pingInterval) {
      logger.debug('[Protocol] Ping already running');
      return;
    }
    
    this.pingEnabled = true;
    this.lastPongReceived = Date.now();
    this.connectionAlive = true;
    
    this.pingInterval = window.setInterval(() => {
      if (this.websocket?.readyState === WebSocket.OPEN) {
        // Send ping
        logger.debug('[Protocol]  Sending PING message...');
        const pingTime = Date.now();
        // Heartbeats may bypass durable commands: they carry no state dependency.
        try { this.websocket.send(JSON.stringify(createMessage(MessageType.PING))); }
        catch { this.closeForReconnect('Heartbeat transmission failed'); return; }
        protocolLogger.connection('Ping sent', { lastPong: new Date(this.lastPongReceived).toISOString() });
        logger.debug(`[Protocol] Ping sent. Time since last pong: ${pingTime - this.lastPongReceived}ms`);
        
        // Set timeout for pong response (5 seconds after sending ping)
        if (this.pongTimeout) {
          clearTimeout(this.pongTimeout);
        }
        this.pongTimeout = window.setTimeout(() => {
          // Check if pong was received AFTER we sent this ping
          const timeSincePing = Date.now() - pingTime;
          if (Math.max(this.lastPongReceived, this.lastMessageReceived) < pingTime) {
            logger.error(`[Protocol] PONG TIMEOUT! No pong received for ${timeSincePing}ms after ping (timeout: ${this.PONG_TIMEOUT_MS}ms)`);
            logger.error('[Protocol] Connection appears dead - disconnecting and reconnecting...');
            this.connectionAlive = false;
            this.notifyConnectionState('timeout');
            this.closeForReconnect('Heartbeat timeout');
          } else {
            logger.debug('[Protocol]  Pong received within timeout window');
          }
        }, this.PONG_TIMEOUT_MS);
      } else {
        logger.warn('[Protocol] WebSocket not open, cannot send ping');
        this.connectionAlive = false;
        this.notifyConnectionState('disconnected');
      }
    }, 30000); // Ping every 30 seconds
    
    protocolLogger.connection('Ping started', { interval: '30s', timeout: `${this.PONG_TIMEOUT_MS}ms` });
  }

  /** Stop sending keep-alive pings */
  public stopPing(): void {
    this.pingEnabled = false;
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
    if (this.pongTimeout) {
      clearTimeout(this.pongTimeout);
      this.pongTimeout = null;
    }
    protocolLogger.connection('Ping stopped');
  }

  /** Check if ping is currently enabled */
  public isPingEnabled(): boolean {
    return this.pingEnabled;
  }

  private stopPingInterval(): void {
    this.stopPing();
  }

  private isRetryableCloseCode(code: number): boolean {
    return ![1000, 1002, 1003, 1007, 1008, 1009, 1010, 4003].includes(code);
  }

  private cancelReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private discardSocketScopedMessages(): void {
    const canRetain = ({ type }: Message) => type !== MessageType.COMBAT_COMMAND && !PREVIEW_MESSAGES.has(type);
    this.batchQueue = this.batchQueue.filter(canRetain);
    this.messageQueue = this.messageQueue.filter(canRetain);
    this.spritePreviewScopes.clear();
  }

  private closeForReconnect(reason: string): void {
    this.sessionSettingsProbeId = undefined;
    this.unknownTableProbes.clear();
    this.markCharacterUpdatesUncertain();
    this.operationRecovery.connectionLost();
    this.planRecovery.connectionLost();
    this.discardSocketScopedMessages();
    this.awaitingWelcome = true;
    this.settingsBuffer.connectionLost();
    if (this.operationRecovery.usesJournal()) {
      this.batchQueue = this.batchQueue.filter(message => !this.operationRecovery.owns(message.message_id));
      this.messageQueue = this.messageQueue.filter(message => !this.operationRecovery.owns(message.message_id));
    }
    for (const request of this.resyncs.values()) clearTimeout(request.timer);
    this.resyncs.clear();
    const socket = this.websocket;
    this.websocket = null;
    this.connectionAlive = false;
    this.lastCloseCode = 4000;
    this.lastCloseReason = this.sanitizeCloseReason(reason);
    this.connecting = false;
    this.stopPingInterval();
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      socket.close(4000, reason);
    }
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (!this.reconnectEnabled || this.reconnectTimer !== null || this.connecting) {
      return;
    }
    if (this.reconnectAttempts >= this.MAX_RECONNECT_ATTEMPTS) {
      logger.error('[Protocol] Max reconnection attempts reached');
      return;
    }

    this.reconnectAttempts++;
    const backoffCap = Math.min(
      this.BASE_RECONNECT_DELAY * Math.pow(2, this.reconnectAttempts - 1),
      this.MAX_RECONNECT_DELAY
    );
    const delay = Math.floor(Math.random() * backoffCap);

    logger.debug(`[Protocol] Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts}/${this.MAX_RECONNECT_ATTEMPTS})`);
    this.notifyConnectionState('reconnecting');

    this.reconnectTimer = window.setTimeout(async () => {
      this.reconnectTimer = null;
      if (!this.reconnectEnabled) return;
      try {
        await this.openSocket();
        logger.debug('[Protocol] Reconnection successful');
      } catch (error) {
        logger.error('[Protocol] Reconnection failed:', error);
        this.scheduleReconnect();
      }
    }, delay);
  }

  // Message handler implementations
  private async handleWelcome(message: Message): Promise<void> {
    protocolLogger.message('received', { type: 'welcome', data: message.data });

    const data = message.data as Record<string, unknown>;
    this.canvasPipelining = message.version === '0.2';
    if (data.user_id) {
      this.setUserId(data.user_id as number);
      useGameStore.getState().setUserId(data.user_id as number);
    }
    if (data.role) {
      useGameStore.getState().setSessionRole(
        data.role as import('@features/session/types/roles').SessionRole,
        Array.isArray(data.permissions) ? data.permissions as string[] : [],
        Array.isArray(data.visible_layers) ? data.visible_layers as string[] : []
      );
    }

    // Seed game mode and session rules from the welcome payload
    if (data.game_mode) {
      const { useGameModeStore } = await import('@features/combat/stores/gameModeStore');
      useGameModeStore.getState().setMode(data.game_mode as import('@features/combat/stores/gameModeStore').GameMode);
    }
    if (data.session_rules && typeof data.session_rules === 'object') {
      const { useSessionRulesStore, DEFAULT_RULES } = await import('@features/combat/stores/sessionRulesStore');
      type R = import('@features/combat/stores/sessionRulesStore').SessionRules;
      const merged = { session_id: '', ...DEFAULT_RULES, ...(data.session_rules as Partial<R>) } as R;
      useSessionRulesStore.getState().setRules(merged);
    }
    if ('choice_encounter' in data) {
      const { useEncounterStore } = await import('@features/combat/stores/encounterStore');
      if (data.choice_encounter && typeof data.choice_encounter === 'object') {
        useEncounterStore.getState().applyEncounterMessage({ encounter: data.choice_encounter });
      } else {
        useEncounterStore.getState().setEncounter(null);
      }
    }

    this.awaitingWelcome = false;
    const capability = data.operation_recovery as { session_instance?: string } | null | undefined;
    const instance = capability?.session_instance;
    if (instance && this.characterRecoveryInstance && instance !== this.characterRecoveryInstance) {
      this.pendingCharacterUpdates.clear();
      this.characterResyncNeeded.clear();
      this.settingsBuffer.dispose();
      this.batchQueue = this.batchQueue.filter(message => !isRecoveryType(message.type));
      this.messageQueue = this.messageQueue.filter(message => !isRecoveryType(message.type));
    }
    if (instance) this.characterRecoveryInstance = instance;
    this.operationRecovery.welcome(data);
    this.batchQueue = this.batchQueue.filter(message => message.type !== MessageType.COMBAT_COMMAND);
    this.messageQueue = this.messageQueue.filter(message => message.type !== MessageType.COMBAT_COMMAND);
    this.planRecovery.welcome(data);
    this.requestTableList();
    this.requestPlayerList();
    if (this.userId) this.requestActiveTable();
    this.operationRecovery.replay();
    this.resendUnacknowledgedCharacterUpdates();
    this.flushMessageQueue();
    this.flushPendingBatches();
    // Signal to all listeners that protocol is connected and ready
    emitProtocolEvent('protocol-connected');
  }

  private async handlePong(_message: Message): Promise<void> {
    // Handle pong response - connection alive
    logger.debug('[Protocol]  PONG received - connection alive!');
    this.lastPongReceived = Date.now();
    this.connectionAlive = true;
    if (this.pongTimeout) {
      clearTimeout(this.pongTimeout);
      this.pongTimeout = null;
    }
    protocolLogger.connection('Pong received - connection alive', { timestamp: new Date(this.lastPongReceived).toISOString() });
    this.notifyConnectionState('connected');
  }

  private async handleError(message: Message): Promise<void> {
    if ((message.causation_id ?? message.correlation_id) === this.sessionSettingsProbeId
      && message.data?.outcome !== 'unknown') this.sessionSettingsProbeId = undefined;
    if (message.data?.domain === 'session_settings' && message.data?.resync_required === true
      && message.data.outcome !== 'unknown') this.reconcileSessionSettings();
    logger.error('Server error', message.data);
    const characterRequestId = message.causation_id ?? message.correlation_id;
    const characterPending = characterRequestId ? this.pendingCharacterUpdates.get(characterRequestId) : undefined;
    if (characterPending && message.data?.code !== 'character_outcome_unknown') {
      await this.handleCharacterUpdateResponse({ ...message, type: MessageType.CHARACTER_UPDATE_RESPONSE,
        data: { ...message.data, success: false, character_id: characterPending.characterId } });
      emitProtocolEvent('protocol-error', message.data);
      return;
    }
    if (message.data?.code === 'choice_outcome_unknown') {
      const original = message.data.operation_id ?? message.causation_id ?? message.correlation_id;
      if (typeof original === 'string' && !this.choiceRecoveryProbes.has(original) && this.choiceRecoveryProbes.size < 64) {
        this.choiceRecoveryProbes.add(original);
        this.requestActiveTable();
        showToast.warning('Checking whether the encounter action was saved.');
      }
      emitProtocolEvent('protocol-error', message.data);
      return;
    }
    if (message.data?.code === 'character_outcome_unknown') {
      const requestId = message.causation_id ?? message.correlation_id;
      const pending = requestId ? this.pendingCharacterUpdates.get(requestId) : undefined;
      if (pending) {
        if (requestId && pending.message.data?.combat_hp_encounter_id) {
          emitProtocolEvent('character-combat-hp-response', { requestId, data: { outcome: 'unknown' } });
        }
        pending.outcomeUnknown = true;
        this.characterResyncNeeded.add(pending.characterId);
        useGameStore.getState().updateCharacter(pending.characterId, { syncStatus: 'syncing' });
        if (!pending.recoveryProbeSent) {
          pending.recoveryProbeSent = true;
          // A serialized read asks the server to settle the existing intent.
          // Never invent a replacement mutation after an uncertain outcome.
          this.requestActiveTable();
          showToast.warning('Checking whether the character update was saved.');
        }
      } else if (requestId && this.operationRecovery.owns(requestId)
        && !this.multiclassRecoveryProbes.has(requestId) && this.multiclassRecoveryProbes.size < 64) {
        this.multiclassRecoveryProbes.add(requestId);
        this.requestActiveTable();
        showToast.warning('Checking whether your class change was saved.');
      }
      emitProtocolEvent('protocol-error', message.data);
      return;
    }
    this.settingsBuffer.reject(message);
    if (message.data?.outcome === 'unknown') {
      if (message.data.domain === 'session_moderation') {
        this.requestPlayerList();
        showToast.warning('The moderation result is uncertain. Check session membership before trying again.');
        emitProtocolEvent('protocol-error', message.data);
        return;
      }
      if (message.data.domain === 'session_settings') {
        if ((message.causation_id ?? message.correlation_id) !== this.sessionSettingsProbeId) this.reconcileSessionSettings();
        emitProtocolEvent('protocol-error', message.data);
        return;
      }
      const original = message.data.operation_id ?? message.causation_id ?? message.correlation_id;
      const tableId = message.data.table_id;
      if (typeof original === 'string' && typeof tableId === 'string'
        && !this.unknownTableProbes.has(original) && this.unknownTableProbes.size < 64) {
        this.unknownTableProbes.add(original);
        if (tableId === useGameStore.getState().activeTableId) this.resynchronizeTable(tableId);
        else this.requestTableList();
      }
      emitProtocolEvent('protocol-error', message.data);
      return;
    }
    if (message.data?.resync_required === true && typeof message.data.table_id === 'string') {
      this.resynchronizeTable(message.data.table_id);
    }
    // If this error is a rejection of a pending sprite action, notify the bridge
    if (message.data?.action_id) {
      emitProtocolEvent('sprite-action-rejected', {
        actionId: message.data.action_id,
        reason: 'server_rejected',
      });
    }
    if (typeof message.data?.operation_id === 'string') {
      const currentObject = message.data.current_object;
      if (currentObject !== undefined) assertPaintObject(currentObject);
      emitProtocolEvent('paint-operation-rejected', {
        operation_id: message.data.operation_id,
        code: typeof message.data.code === 'string' ? message.data.code : 'invalid_payload',
        error: typeof message.data.error === 'string' ? message.data.error : 'Paint operation rejected',
        ...(currentObject === undefined ? {} : { current_object: currentObject }),
        ...(typeof message.data.current_version === 'number'
          ? { current_version: message.data.current_version }
          : {}),
      });
    }
    emitProtocolEvent('protocol-error', message.data);
  }

  private async handleSuccess(message: Message): Promise<void> {
    protocolLogger.message('received', { type: 'success', data: message.data });
    
    const data = message.data;
    if (data?.domain === 'session_settings' && data.success === true) {
      this.sessionSettingsProbeId = undefined;
      this.reconcileSessionSettings();
      return;
    }
    if ((data?.domain === 'table_edit' || data?.domain === 'fog_edit' || data?.domain === 'layer_edit') && data.success === true) {
      if (data.table_deleted === true) this.acceptTableDeletion(data);
      else {
        this.requestTableList();
        if (typeof data.table_id === 'string') this.resynchronizeTable(data.table_id);
      }
    }
    if (data?.domain === 'wall_command' && data.success === true) {
      const key = message.causation_id ?? message.correlation_id ?? data.operation_id;
      if (typeof key === 'string') {
        this.wallSync.acceptReceipt(key);
        const creation = this.pendingWallCreates.get(key);
        if (creation?.commands.length) showToast.warning('The wall was saved. Review it before applying edits queued during recovery.');
        this.discardWallDependents(key);
      }
      if (data.table_deleted === true) this.acceptTableDeletion(data);
      else if (typeof data.table_id === 'string') this.resynchronizeTable(data.table_id);
    }
    if (data?.table_id && !data.sprite_id && (data.operation === 'delete'
      || (typeof data.message === 'string' && data.message.toLowerCase().includes('table deleted')))) {
      this.acceptTableDeletion(data);
    }
    
    if (message.data?.sprite_id && message.data.updates && message.data.table_id && this.targetsActiveTable(message.data)) {
      this.applyTokenProjection(message.data);
      emitProtocolEvent('sprite-updated', { ...message.data, operation: 'update' });
    }
    emitProtocolEvent('protocol-success', message.data);
  }

  private async handleBatch(message: Message): Promise<void> {
    if (message.data && Array.isArray(message.data.messages)) {
      // Process each message in the batch response
      for (const msgData of message.data.messages) {
        try {
          this.observeOutcome(msgData);
          // Handle each message individually
          const handlers = this.handlers.get(msgData.type);
          if (handlers?.size) {
            for (const handler of Array.from(handlers)) {
              await handler(msgData);
            }
          } else {
            logger.warn('No handler for batched message type:', msgData.type);
          }
        } catch (error) {
          logger.error('Error processing batched message:', error);
        }
      }
    }
  }

  private async handlePlayerJoined(message: Message): Promise<void> {
    logger.debug('Player joined:', message.data);
    emitProtocolEvent('player-joined', message.data);
  }

  private async handlePlayerLeft(message: Message): Promise<void> {
    logger.debug('Player left:', message.data);
    emitProtocolEvent('player-left', message.data);
  }

  private async handlePlayerListResponse(message: Message): Promise<void> {
    logger.debug('Player list received:', message.data);
    emitProtocolEvent('player-list-updated', message.data);
  }

  private async handleTableData(message: Message): Promise<void> {
    logger.debug('Table data received:', message.data);
    if (!this.targetsActiveTable(message.data)) return;
    if (typeof message.data?.table_id === 'string') this.settingsBuffer.seed(message.data.table_id, message.data);
    await this.hydrateCoverZones(message.data);
    this.completeTableResync(message);
    emitProtocolEvent('table-data-received', message.data);
  }

  private async hydrateCoverZones(table?: { table_id?: string; cover_zones?: unknown }): Promise<void> {
    if (!table?.table_id || table.cover_zones === undefined) return;
    const { table_id: tableId, cover_zones: zones } = table;
    try {
      const { data } = parseCombatMessage(createMessage(MessageType.COVER_ZONES_SYNC, { zones }), MessageType.COVER_ZONES_SYNC);
      const { useCoverStore } = await import('@features/combat/stores/coverStore');
      if ('zones' in data && this.targetsActiveTable({ table_id: tableId })) {
        useCoverStore.getState().setZones(data.zones, tableId);
      }
    } catch (error) {
      logger.warn('[Protocol] Invalid cover geometry in table snapshot', error);
    }
  }

  private async handleTableUpdate(message: Message): Promise<void> {
    logger.debug('Table update:', message.data);
    const data = message.data as Record<string, unknown>;
    if (data?.operation === 'delete') {
      this.acceptTableDeletion(data);
      return;
    }
    if (data?.resync_required === true) {
      this.requestTableList();
      if (typeof data.table_id === 'string') this.resynchronizeTable(data.table_id);
      return;
    }
    if (typeof data?.table_id === 'string' && this.retiredTableIds.has(data.table_id)) return;
    if (data?.operation === 'create' && data.table_data && typeof data.table_data === 'object') {
      const tableData = data.table_data as Record<string, unknown>;
      const tableId = String(tableData.table_id ?? data.table_id ?? '');
      if (tableId) {
        const store = useGameStore.getState();
        const currentTables = store.tables ?? [];
        if (!currentTables.some(table => table.table_id === tableId)) {
          store.setTables([
            ...currentTables,
            {
              ...tableData,
              table_id: tableId,
              table_name: String(tableData.table_name ?? data.table_name ?? 'Untitled'),
              width: Number(tableData.width ?? 2000),
              height: Number(tableData.height ?? 2000),
              syncStatus: 'synced' as const,
              lastSyncTime: Date.now(),
            },
          ]);
        }
      }
    }
    if (data?.operation === 'create' || this.targetsActiveTable(data)) {
      emitProtocolEvent('table-updated', message.data);
    }
  }

  private async handleTableListResponse(message: Message): Promise<void> {
    logger.debug('Table list received:', message.data);
    // Update store directly so panels that mount after this response still see the data
    const data = message.data as Record<string, unknown>;
    if (data?.tables) {
      const serverTables = Object.entries(data.tables as Record<string, Record<string, unknown>>).map(([id, d]) => ({
        ...d,
        table_id: id,
        syncStatus: 'synced' as const,
        lastSyncTime: Date.now()
      })) as import('@/store').TableInfo[];
      useGameStore.getState().setTables(serverTables.filter(table => !this.retiredTableIds.has(table.table_id)));
      useGameStore.getState().setTablesLoading(false);
    }
    emitProtocolEvent('table-list-updated', message.data);
  }

  private async handleNewTableResponse(message: Message): Promise<void> {
    logger.debug('New table created:', message.data);
    const data = message.data as Record<string, unknown>;
    if (typeof data.table_id === 'string' && this.retiredTableIds.has(data.table_id)) return;
    if (data.replayed || data.table_deleted || this.recoveredTableResponses.has(message)) {
      const state = useGameStore.getState();
      const tableId = typeof data.table_id === 'string' ? data.table_id : '';
      const localId = typeof data.local_table_id === 'string' ? data.local_table_id : '';
      const current = data.table_data as Record<string, unknown> | undefined;
      if (data.table_deleted) {
        this.acceptTableDeletion({ ...data, table_id: tableId });
        if (localId) this.acceptTableDeletion({ table_id: localId });
      } else if (localId && state.tables.some(table => table.table_id === localId)
        && tableId && typeof current?.table_name === 'string'
        && typeof current.width === 'number' && typeof current.height === 'number') {
        state.reconcileTableIdentity?.(localId, {
          table_id: tableId, table_name: current.table_name, width: current.width, height: current.height,
        });
      }
      this.requestTableList();
      if (!data.table_deleted && tableId === useGameStore.getState().activeTableId) this.requestTableData(tableId);
      // Receipt replay reconciles identity and asks for canonical state. It must
      // not enter the creation/hydration event stream or reset a newer form.
      return;
    }
    emitProtocolEvent('new-table-response', message.data);
  }

  private async handleTableResponse(message: Message): Promise<void> {
    logger.debug('Table response received:', message.data);
    const data = message.data as {
      table_data?: {
        table_id?: string;
        cover_zones?: unknown;
        dynamic_lighting_enabled?: boolean;
        fog_exploration_mode?: string;
        ambient_light_level?: number;
        grid_cell_px?: number;
        cell_distance?: number;
        distance_unit?: string;
        grid_enabled?: boolean;
        snap_to_grid?: boolean;
        grid_color_hex?: string;
        background_color_hex?: string;
      };
      walls?: WallData[];
      layer_settings?: Record<string, Record<string, unknown>>;
    };
    if (data?.table_data && !this.targetsActiveTable(data)) {
      logger.debug('[Protocol] Ignoring stale table response', {
        responseTableId: data.table_data.table_id,
        activeTableId: useGameStore.getState().activeTableId,
      });
      return;
    }
    // Complete table payloads are applied only by TableSyncService after
    // validation. This protocol owner only admits the scoped event.
    if (data.table_data?.table_id) this.settingsBuffer.seed(data.table_data.table_id, data.table_data);
    await this.hydrateCoverZones(data.table_data);
    this.completeTableResync(message);
    emitProtocolEvent('table-response', message.data);
  }

  private async handleTableActiveResponse(message: Message): Promise<void> {
    logger.debug('[Protocol] Active table response received:', message.data);
    
    if (!message.data || typeof message.data !== 'object') {
      logger.warn('[Protocol] Invalid active table response data');
      return;
    }
    
    const data = message.data as { table_id?: string; success?: boolean; error?: string };
    const table_id = data.table_id;
    const success = data.success;
    const error = data.error;
    
    if (success && table_id && !this.retiredTableIds.has(table_id)) {
      // Set the active table in the store
      const gameStore = useGameStore.getState();
      gameStore.setActiveTableId(table_id);
      
      // Request table data for the active table
      this.requestTableData(table_id);
      
      logger.debug(`[Protocol] Active table set to: ${table_id}`);
    } else if (error) {
      logger.warn('[Protocol] No active table found:', error);
    }
    
    emitProtocolEvent('active-table-response', message.data);
  }

  // Sprite handlers - integrate with existing store/WASM
  private async handleSpriteCreate(message: Message): Promise<void> {
    logger.debug('Sprite created:', message.data);
    if (!this.targetsActiveTable(message.data)) return;
    emitProtocolEvent('sprite-created', message.data);
  }

  private async handleSpriteUpdate(message: Message): Promise<void> {
    logger.debug('Sprite updated:', message.data);
    if (!this.targetsActiveTable(message.data)) return;
    this.applyTokenProjection(message.data);
    emitProtocolEvent('sprite-updated', message.data);
    if (message.data?.sprite_data && typeof message.data.table_id === 'string' && typeof message.data.sprite_id === 'string') {
      emitProtocolEvent('canvas-canonical-object', { operationId: message.correlation_id, tableId: message.data.table_id,
        kind: 'sprite', id: message.data.sprite_id, object: message.data.sprite_data });
    }
  }

  private applyTokenProjection(data: Record<string, unknown> | undefined): void {
    const updates = data?.updates;
    if (!data || typeof data.sprite_id !== 'string' || !updates || typeof updates !== 'object' || Array.isArray(updates)) return;
    const fields = updates as Record<string, unknown>;
    const patch: Partial<import('@/types').Sprite> = {};
    for (const [wire, local, maximum] of [['hp', 'hp', 1_000_000], ['max_hp', 'maxHp', 1_000_000], ['ac', 'ac', 100]] as const) {
      if (!Object.hasOwn(fields, wire)) continue;
      const value = fields[wire];
      if (value === null) patch[local] = undefined;
      else if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= maximum) patch[local] = value;
    }
    if (fields.character_id === null) patch.characterId = undefined;
    else if (typeof fields.character_id === 'string' && fields.character_id.length > 0 && fields.character_id.length <= 64) {
      patch.characterId = fields.character_id;
    }
    if (Object.keys(patch).length === 0) return;
    // Accept projections even while the renderer is detached. The store's
    // updateSprite command would send a second mutation back to the server.
    useGameStore.setState(state => ({ sprites: state.sprites.map(sprite =>
      sprite.id === data.sprite_id && sprite.tableId === data.table_id ? { ...sprite, ...patch } : sprite) }));
  }

  private async handleSpriteRemove(message: Message): Promise<void> {
    logger.debug('Sprite removed:', message.data);
    if (!this.targetsActiveTable(message.data)) return;
    emitProtocolEvent('sprite-removed', message.data);
    if (typeof message.data?.table_id === 'string' && typeof message.data.sprite_id === 'string') {
      emitProtocolEvent('canvas-canonical-object', { operationId: message.correlation_id, tableId: message.data.table_id,
        kind: 'sprite', id: message.data.sprite_id, object: null });
    }
  }

  private async handleSpriteMove(message: Message): Promise<void> {
    if (message.data?.action_id) {
      emitProtocolEvent('sprite-action-confirmed', { actionId: message.data.action_id });
    }
    if (!this.targetsActiveTable(message.data)) return;
    emitProtocolEvent('sprite-moved', message.data);
    this.publishCanonicalSprite(message.data);
  }

  private async handleSpriteScale(message: Message): Promise<void> {
    if (message.data?.action_id) {
      emitProtocolEvent('sprite-action-confirmed', { actionId: message.data.action_id });
    }
    if (!this.targetsActiveTable(message.data)) return;
    emitProtocolEvent('sprite-scaled', message.data);
    this.publishCanonicalSprite(message.data);
  }

  private async handleSpriteRotate(message: Message): Promise<void> {
    if (message.data?.action_id) {
      emitProtocolEvent('sprite-action-confirmed', { actionId: message.data.action_id });
    }
    if (!this.targetsActiveTable(message.data)) return;
    emitProtocolEvent('sprite-rotated', message.data);
    this.publishCanonicalSprite(message.data);
  }

  private async handleSpriteDragPreview(message: Message): Promise<void> {
    if (!this.targetsActiveTable(message.data)) return;
    emitProtocolEvent('sprite-drag-preview-remote', message.data);
  }

  private async handleSpriteResizePreview(message: Message): Promise<void> {
    if (!this.targetsActiveTable(message.data)) return;
    emitProtocolEvent('sprite-resize-preview-remote', message.data);
  }

  private async handleSpriteRotatePreview(message: Message): Promise<void> {
    if (!this.targetsActiveTable(message.data)) return;
    emitProtocolEvent('sprite-rotate-preview-remote', message.data);
  }

  // Asset management handlers

  private async handleAssetDownloadResponse(message: Message): Promise<void> {
    logger.debug('Asset download response:', message.data);
    // Upsert asset into cache
    if (message.data && typeof message.data.id === 'string') {
      useAssetCharacterCache.getState().upsertAsset({
        id: String(message.data.id),
        name: typeof message.data.name === 'string' ? message.data.name : '',
        url: typeof message.data.url === 'string' ? message.data.url : '',
        hash: typeof message.data.hash === 'string' ? message.data.hash : undefined,
        type: typeof message.data.type === 'string' ? message.data.type : undefined,
      });
    }
    emitProtocolEvent('asset-downloaded', message.data);
  }


  private async handleAssetListResponse(message: Message): Promise<void> {
    logger.debug('Asset list response:', message.data);
    // Bulk load assets into cache
    if (Array.isArray(message.data?.assets)) {
      const validAssets = message.data.assets.filter(
        (a: unknown): a is Record<string, unknown> => !!a && typeof (a as Record<string, unknown>).id === 'string'
      ).map((a) => ({
        id: String(a.id),
        name: typeof a.name === 'string' ? a.name : '',
        url: typeof a.url === 'string' ? a.url : '',
        hash: typeof a.hash === 'string' ? a.hash : undefined,
        type: typeof a.type === 'string' ? a.type : undefined,
      }));
      useAssetCharacterCache.getState().bulkLoadAssets(validAssets);
    }
    emitProtocolEvent('asset-list-updated', message.data);
  }

  private async handleAssetUploadResponse(message: Message): Promise<void> {
    logger.debug('Asset upload response:', message.data);
    emitProtocolEvent('asset-uploaded', message.data);
  }

  // Character management handlers

  private async handleCharacterLoadResponse(message: Message): Promise<void> {
    logger.debug('Character loaded:', message.data);
    const response = (message.data ?? {}) as Record<string, unknown>;
    if ('combat_hp_review' in response) {
      const requestId = message.causation_id ?? message.correlation_id;
      if (requestId) emitProtocolEvent('character-combat-hp-response', { requestId, data: response });
      return;
    }
    const document = response.character_data && typeof response.character_data === 'object'
      ? response.character_data as Record<string, unknown>
      : null;
    const characterId = document && typeof document.character_id === 'string'
      ? document.character_id
      : null;

    if (response.success !== false && document && characterId) {
      const characterData = document.data && typeof document.data === 'object'
        ? document.data as Record<string, unknown>
        : {};
      const store = useGameStore.getState();
      const existing = store.characters.find(character => character.id === characterId);
      const loadedCharacter: Character = {
        id: characterId,
        sessionId: existing?.sessionId ?? this.sessionCode,
        name: String(document.name ?? existing?.name ?? 'Unnamed'),
        ownerId: existing?.ownerId ?? 0,
        controlledBy: Array.isArray(document.controlledBy)
          ? document.controlledBy as number[]
          : Array.isArray(document.controlled_by)
            ? document.controlled_by as number[]
            : existing?.controlledBy ?? [],
        data: characterData,
        version: parseCharacterVersion(response.version, existing?.version ?? 1),
        createdAt: existing?.createdAt ?? new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        syncStatus: 'synced',
      };
      if (existing) store.updateCharacter(characterId, loadedCharacter);
      else store.addCharacter(loadedCharacter);

      useAssetCharacterCache.getState().upsertCharacter({
        id: characterId,
        name: loadedCharacter.name,
        data: characterData,
      });
    }
    emitProtocolEvent('character-loaded', message.data);
  }

  private async handleCharacterSaveResponse(message: Message): Promise<void> {
    logger.debug('Character saved:', message.data);
    
    // Map temp ID to real ID from server
    if (message.data?.success && message.data?.character_id) {
      const realId = String(message.data.character_id);
      const version = parseCharacterVersion(message.data.version);
      
      const store = useGameStore.getState();
      const correlatedTempId = message.correlation_id
        ? this.pendingCharacterCreates.get(message.correlation_id)
        : undefined;
      const tempChar = correlatedTempId
        ? store.characters.find(c => c.id === correlatedTempId)
        : !message.correlation_id
          ? store.characters.find(c => c.syncStatus === 'syncing' && c.id.startsWith('temp-'))
          : undefined;
      
      if (tempChar) {
        // Update character with real ID and synced status
        store.removeCharacter(tempChar.id);
        store.addCharacter({
          ...tempChar,
          id: realId,
          version: version,
          syncStatus: 'synced'
        });
        logger.debug(`Character synced: temp ID ${tempChar.id} -> real ID ${realId}`);
      }
      if (message.correlation_id) this.pendingCharacterCreates.delete(message.correlation_id);
    } else if (message.data?.success === false) {
      // Handle save failure
      logger.error('Character save failed:', message.data?.error);
      
      // Find and mark character as error
      const store = useGameStore.getState();
      const correlatedTempId = message.correlation_id
        ? this.pendingCharacterCreates.get(message.correlation_id)
        : undefined;
      const failedChar = correlatedTempId
        ? store.characters.find(c => c.id === correlatedTempId)
        : !message.correlation_id
          ? store.characters.find(c => c.syncStatus === 'syncing')
          : undefined;
      if (failedChar) {
        store.updateCharacter(failedChar.id, { syncStatus: 'error' });
      }
      if (message.correlation_id) this.pendingCharacterCreates.delete(message.correlation_id);
    }
    
    emitProtocolEvent('character-saved', message.data);
  }


  private async handleCharacterListResponse(message: Message): Promise<void> {
    logger.debug('Character list received:', message.data);
    
    // Load characters into game store
    if (Array.isArray(message.data?.characters)) {
      const store = useGameStore.getState();
      
      // Map server characters to client format
      const characters = message.data.characters
        .filter((c: unknown): c is Record<string, unknown> => {
          if (!c || typeof c !== 'object') return false;
          return 'character_id' in c || 'id' in c;
        })
        .map((c) => ({
          id: String(c.character_id ?? c.id ?? ''),
          sessionId: String(c.session_id ?? ''),
          name: String(c.character_name ?? c.name ?? 'Unnamed'),
          ownerId: Number(c.owner_user_id ?? c.ownerId ?? 0),
          controlledBy: Array.isArray(c.controlledBy) ? c.controlledBy as number[] : [],
          data: (c.character_data ?? c.data ?? {}) as Record<string, unknown>,
          version: parseCharacterVersion(c.version),
          createdAt: String(c.created_at ?? new Date().toISOString()),
          updatedAt: String(c.updated_at ?? new Date().toISOString()),
          syncStatus: 'synced' as const
        }));
      
      // A list response may race a queued local edit during reconnect. Replace
      // acknowledged state, but never overwrite work that has not been acked.
      store.reconcileServerCharacters(characters);
      
      logger.debug(`Loaded ${characters.length} characters from server`);
      
      // Also sync to asset cache (used by asset resolution pipeline)
      const cacheChars = useGameStore.getState().characters.map(c => ({
        id: c.id,
        name: c.name,
        data: c.data as Record<string, unknown>,
      }));
      useAssetCharacterCache.getState().bulkLoadCharacters(cacheChars);
    }
    
    emitProtocolEvent('character-list-updated', message.data);
  }

  private async handleCharacterDraftFinalized(message: Message): Promise<void> {
    const data = (message.data ?? {}) as Record<string, unknown>;
    if (data.success && data.character_id && data.character_data) {
      const document = data.character_data as Record<string, unknown>;
      const characterData = (document.data ?? {}) as Record<string, unknown>;
      const store = useGameStore.getState();
      const character = {
        id: String(data.character_id),
        sessionId: this.sessionCode,
        name: String(document.name ?? characterData.name ?? 'Unnamed'),
        ownerId: Number(this.userId ?? 0),
        controlledBy: Array.isArray(document.controlledBy) ? document.controlledBy as number[] : [],
        data: characterData,
        version: parseCharacterVersion(data.version),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        syncStatus: 'synced' as const,
      };
      if (store.characters.some(existing => existing.id === character.id)) {
        store.updateCharacter(character.id, character);
      } else {
        store.addCharacter(character);
      }
    }
    emitProtocolEvent('character-draft-finalized', message.data);
  }

  // Handle incoming character delta updates broadcast from server
  private async handleCharacterUpdate(message: Message): Promise<void> {
    logger.debug('Character update received:', message.data);
    const data = (message.data ?? {}) as Record<string, unknown>;
    const store = useGameStore.getState();
    
    // Check for operation type
    const operation = data.operation as string | undefined;
    const characterId = data.character_id as string | undefined;
    
    if (operation === 'delete' && characterId) {
      // Handle character deletion broadcast
      store.removeCharacter(characterId);
      logger.debug(`Character deleted (broadcast): ${characterId}`);
      emitProtocolEvent('character-deleted', { character_id: characterId });
      return;
    }
    
    if (operation === 'save' || operation === 'create') {
      // Full character update (new character or complete save)
      const characterData = data.character_data as Record<string, unknown> | undefined;
      if (characterData) {
        const character = {
          id: String(characterData.character_id ?? characterData.id ?? characterId ?? ''),
          sessionId: String(characterData.session_id ?? characterData.sessionId ?? ''),
          name: String(characterData.name ?? 'Unnamed'),
          ownerId: Number(characterData.owner_user_id ?? characterData.ownerId ?? 0),
          controlledBy: Array.isArray(characterData.controlledBy) ? characterData.controlledBy as number[] : [],
          data: (characterData.data ?? characterData) as Record<string, unknown>,
          version: parseCharacterVersion(data.version ?? characterData.version),
          createdAt: String(characterData.created_at ?? characterData.createdAt ?? new Date().toISOString()),
          updatedAt: String(characterData.updated_at ?? characterData.updatedAt ?? new Date().toISOString()),
          syncStatus: 'synced' as const
        };
        
        // Check if character exists (update) or is new (add)
        const existing = store.characters.find(c => c.id === character.id);
        if (existing) {
          store.updateCharacter(character.id, character);
          logger.debug(`Character updated (broadcast): ${character.name}`);
        } else {
          store.addCharacter(character);
          logger.debug(`Character added (broadcast): ${character.name}`);
        }
        
        emitProtocolEvent('character-updated', { character_id: character.id, operation });
      }
      return;
    }

    if (characterId && data.resync_required === true) {
      this.characterResyncNeeded.add(characterId);
      this.resyncCharacterWhenSettled(characterId);
      emitProtocolEvent('character-updated', { character_id: characterId, resync_required: true });
      return;
    }
    
    // Delta update (partial changes)
    const updates = data.updates;
    if (characterId && updates && typeof updates === 'object' && !Array.isArray(updates)) {
      const version = data.version as number | undefined;
      const currentVersion = store.characters.find(character => character.id === characterId)?.version;
      if (version !== undefined && currentVersion !== undefined && version < currentVersion) return;
      const updatePayload: Partial<Character> = { ...(updates as Partial<Character>) };
      if (Object.hasOwn(updates, 'data')) {
        const existing = store.characters.find(character => character.id === characterId);
        updatePayload.data = applyJsonMergePatch(existing?.data, (updates as Record<string, unknown>).data) as Character['data'];
      }
      if (version !== undefined) {
        updatePayload.version = version;
      }
      updatePayload.syncStatus = Array.from(this.pendingCharacterUpdates.values())
        .some(pending => pending.characterId === characterId) ? 'syncing' : 'synced';
      updatePayload.updatedAt = new Date().toISOString();
      
      store.updateCharacter(characterId, updatePayload);
      logger.debug(`Character updated (delta): ${characterId}`, updates);
      emitProtocolEvent('character-updated', { character_id: characterId, updates });
    }
  }

  private resyncCharacterWhenSettled(characterId: string, archived = false): void {
    if (Array.from(this.pendingCharacterUpdates.values()).some(item => item.characterId === characterId)
      || !this.characterResyncNeeded.delete(characterId)) return;
    if (!archived) this.loadCharacter(characterId);
    const tableId = useGameStore.getState().activeTableId;
    if (tableId) this.resynchronizeTable(tableId);
  }

  private async handleCharacterUpdateResponse(message: Message): Promise<void> {
    logger.debug('Character update response:', message.data);
    
    const success = message.data?.success;
    const characterId = String(message.data?.character_id || '');
    const version = message.data?.version;
    const error = message.data?.error;
    const currentVersion = message.data?.current_version;
    const replyId = message.causation_id ?? message.correlation_id;
    const correlatedPending = replyId
      ? this.pendingCharacterUpdates.get(replyId)
      : undefined;
    const fallbackEntries = replyId === undefined && characterId
      ? Array.from(this.pendingCharacterUpdates.entries()).filter(([, pending]) => pending.characterId === characterId)
      : [];
    if ((replyId !== undefined && !correlatedPending) || fallbackEntries.length > 1
      || (correlatedPending && correlatedPending.characterId !== characterId)) {
      logger.debug('Ignoring character receipt without an exact pending owner', { characterId, replyId });
      emitProtocolEvent('character-update-response', message.data);
      return;
    }
    const fallbackPendingEntry = fallbackEntries[0];
    const pendingKey = correlatedPending ? replyId : fallbackPendingEntry?.[0];
    const pending = correlatedPending ?? fallbackPendingEntry?.[1];
    const combatHpSave = typeof pending?.message.data?.combat_hp_encounter_id === 'string';
    if (combatHpSave && pendingKey) {
      emitProtocolEvent('character-combat-hp-response', { requestId: pendingKey, data: message.data ?? {} });
      if (success && characterId && message.data?.character_archived !== true) {
        this.characterResyncNeeded.add(characterId);
      }
    }
    if (message.data?.resync_required === true && characterId) this.characterResyncNeeded.add(characterId);

    if (!success && pending && message.data?.not_accepted !== true
      && (pending.outcomeUnknown || message.data?.code === 'forbidden' || message.data?.code === 'conflict')) {
      pending.outcomeUnknown = true;
      this.characterResyncNeeded.add(characterId);
      useGameStore.getState().updateCharacter(characterId, { syncStatus: 'syncing' });
      showToast.warning('The previous character update could not be confirmed. Its original request is retained for reconnect.');
      emitProtocolEvent('character-update-response', message.data);
      return;
    }
    
    if (success && characterId) {
      // Update successful - update version and sync status
      const store = useGameStore.getState();
      if (pendingKey) this.pendingCharacterUpdates.delete(pendingKey);
      const remaining = Array.from(this.pendingCharacterUpdates.values()).some(item => item.characterId === characterId);
      const updatePayload: Partial<Character> = { syncStatus: remaining ? 'syncing' : 'synced' };
      if (version !== undefined) {
        const parsedVersion = typeof version === 'number' ? version : Number(version);
        if (Number.isSafeInteger(parsedVersion) && parsedVersion >= 0) {
          const current = store.characters.find(character => character.id === characterId)?.version;
          if (current === undefined || parsedVersion >= current) updatePayload.version = parsedVersion;
        } else {
          logger.warn('Ignoring invalid character update version', { characterId, version });
        }
      }
      store.updateCharacter(characterId, updatePayload);
      if (message.data?.character_archived === true) store.removeCharacter(characterId);
    } else if (!success && characterId) {
      // Update failed - handle version conflict or other errors
      const store = useGameStore.getState();
      
      const parsedCurrentVersion = typeof currentVersion === 'number'
        ? currentVersion
        : Number(currentVersion);
      if (
        error === 'Version conflict'
        && Number.isSafeInteger(parsedCurrentVersion)
        && parsedCurrentVersion >= 0
        && pending
        && !combatHpSave
        && !pending.outcomeUnknown
        && pending.retryCount === 0
      ) {
        logger.warn(`Version conflict for character ${characterId}. Retrying version ${parsedCurrentVersion}`);
        showToast.warning('Character was modified by another user. Retrying your changes once...');
        store.updateCharacter(characterId, {
          version: parsedCurrentVersion,
          syncStatus: 'syncing',
        });
        const retryMessage = createMessage(MessageType.CHARACTER_UPDATE, {
          character_id: characterId,
          updates: pending.updates,
          user_id: pending.userId,
          session_code: this.sessionCode,
          version: parsedCurrentVersion,
        });
        if (pendingKey) this.pendingCharacterUpdates.delete(pendingKey);
        if (retryMessage.message_id) {
          this.pendingCharacterUpdates.set(retryMessage.message_id, {
            ...pending,
            retryCount: 1,
            message: retryMessage,
            sent: false,
          });
        }
        this.sendMessage(retryMessage);
      } else {
        // Other error
        logger.error(`Character update failed: ${error}`);
        if (pendingKey) this.pendingCharacterUpdates.delete(pendingKey);
        const remaining = Array.from(this.pendingCharacterUpdates.values()).some(item => item.characterId === characterId);
        store.updateCharacter(characterId, { syncStatus: remaining ? 'syncing' : 'error' });
        if (pending?.outcomeUnknown) {
          this.characterResyncNeeded.add(characterId);
          showToast.warning('The previous character update could not be confirmed. Review the saved state before retrying.');
        } else showToast.error(`Failed to update character: ${error || 'Unknown error'}`);
      }
    }
    if (characterId) this.resyncCharacterWhenSettled(characterId, message.data?.character_archived === true);
    
    emitProtocolEvent('character-update-response', message.data);
  }

  private handleCharacterLogResponse(message: Message): void {
    emitProtocolEvent('character-log-response', message.data);
  }

  private handleCharacterRollResult(message: Message): void {
    emitProtocolEvent('character-roll-result', message.data);
  }

  private handleCharacterAdvancementResponse(
    message: Message,
    eventName: 'xp-award-response' | 'multiclass-response',
  ): void {
    const data = (message.data ?? {}) as Record<string, unknown>;
    const characterId = typeof data.character_id === 'string' ? data.character_id : '';
    if (eventName === 'multiclass-response') {
      const original = data.operation_id ?? message.causation_id ?? message.correlation_id;
      if (data.outcome === 'unknown') {
        if (characterId) this.characterResyncNeeded.add(characterId);
        if (typeof original === 'string' && !this.multiclassRecoveryProbes.has(original) && this.multiclassRecoveryProbes.size < 64) {
          this.multiclassRecoveryProbes.add(original);
          this.requestActiveTable();
          showToast.warning('Checking whether your class change was saved.');
        }
        emitProtocolEvent(eventName, message.data);
        return;
      }
      if (data.success || data.not_accepted === true) {
        if (typeof original === 'string') this.multiclassRecoveryProbes.delete(original);
        if (characterId && (data.resync_required || !data.character_data
          || Array.from(this.pendingCharacterUpdates.values()).some(pending => pending.characterId === characterId))) {
          if (data.character_archived === true) useGameStore.getState().removeCharacter(characterId);
          this.characterResyncNeeded.add(characterId);
          this.resyncCharacterWhenSettled(characterId, data.character_archived === true);
          if (!data.success && data.error) showToast.error(String(data.error));
          emitProtocolEvent(eventName, message.data);
          return;
        }
      }
    }
    if (data.success && characterId) {
      const canonical = data.character_data as Record<string, unknown> | undefined;
      const current = useGameStore.getState().characters.find(character => character.id === characterId);
      const characterData = canonical?.data as Character['data'] | undefined;
      const incomingVersion = typeof data.version === 'number' ? data.version : undefined;
      const isOlder = incomingVersion !== undefined && typeof current?.version === 'number'
        && incomingVersion < current.version;
      if (canonical && !isOlder && !data.resync_required) {
        useGameStore.getState().updateCharacter(characterId, {
          ...(canonical.name ? { name: String(canonical.name) } : {}),
          ...(characterData ? { data: characterData } : {}),
          ...(incomingVersion !== undefined ? { version: incomingVersion } : {}),
          updatedAt: new Date().toISOString(),
          syncStatus: 'synced',
        });
      }
      if (current && (!canonical || data.resync_required)) this.loadCharacter(characterId);
    } else if (data.outcome === 'unknown') {
      showToast.warning(String(data.error ?? 'XP outcome is unknown. Check saved state before retrying.'));
      if (characterId) this.loadCharacter(characterId);
    } else if (data.error) {
      showToast.error(String(data.error));
    }
    emitProtocolEvent(eventName, message.data);
  }

  private async handleTableSettingsChanged(message: Message): Promise<void> {
    if (message.data?.table_deleted) {
      this.acceptTableDeletion(message.data);
      return;
    }
    if (typeof message.data?.table_id === 'string' && this.retiredTableIds.has(message.data.table_id)) return;
    this.settingsBuffer.accept(message);
  }

  private applyTableSettings(input: Record<string, unknown>): void {
    const data = input as {
      table_id?: string;
      dynamic_lighting_enabled: boolean;
      fog_exploration_mode: string;
      ambient_light_level: number;
      grid_cell_px?: number;
      cell_distance?: number;
      distance_unit?: string;
      grid_enabled?: boolean;
      snap_to_grid?: boolean;
      grid_color_hex?: string;
      background_color_hex?: string;
    };
    if (!this.targetsActiveTable(data)) return;
    const store = useGameStore.getState();
    store.applyTableLightingSettings(data);
    if (data.grid_cell_px != null || data.cell_distance != null || data.distance_unit != null) {
      store.setTableUnits({
        gridCellPx: data.grid_cell_px ?? store.gridCellPx,
        cellDistance: data.cell_distance ?? store.cellDistance,
        distanceUnit: (data.distance_unit as 'ft' | 'm') ?? store.distanceUnit,
      });
    }
    if (data.grid_enabled != null) store.setGridEnabled(data.grid_enabled);
    if (data.snap_to_grid != null) store.setGridSnapping(data.snap_to_grid);
    if (data.grid_color_hex != null) store.setGridColorHex(data.grid_color_hex);
    if (data.background_color_hex != null) store.setBackgroundColorHex(data.background_color_hex);

    // Apply visual changes through the WASM runtime facade
    const runtime = getCurrentWasmRuntime();
    if (runtime) {
      if (data.grid_enabled !== undefined) runtime.setGridEnabled(Boolean(data.grid_enabled));
      if (data.snap_to_grid !== undefined) runtime.setGridSnapping(Boolean(data.snap_to_grid));
      if (data.grid_cell_px != null) runtime.setGridSize(data.grid_cell_px);
      if (data.background_color_hex != null) {
        runtime.getRenderEngine()?.set_background_color(data.background_color_hex);
      }
    }
    emitProtocolEvent('table-settings-changed', data);
  }

  private async handleWallData(message: Message): Promise<void> {
    const data = message.data as { operation: string; table_id?: string; wall?: Partial<WallData>; wall_id?: string };
    const key = message.causation_id ?? message.correlation_id;
    const tableId = data.table_id ?? data.wall?.table_id;
    if (!this.targetsActiveTable(data) || (tableId && !useGameStore.getState().activeTableId)) {
      // A fresh snapshot will include the accepted edit when this table is reopened.
      if (key && tableId) {
        this.wallSync.acceptReceipt(key, tableId);
        if (this.pendingWallCreates.get(key)?.tableId === tableId) this.discardWallDependents(key);
      }
      return;
    }
    emitProtocolEvent('wall-data', data);
    if (this.wallSync.accept(message)) {
      const creation = key ? this.pendingWallCreates.get(key) : undefined;
      if (creation && key && typeof data.wall?.wall_id === 'string') {
        this.pendingWallCreates.delete(key);
        for (const command of creation.commands) {
          command.data = { ...command.data, wall_id: data.wall.wall_id };
          if (!this.sendMessage(command) && command.message_id) {
            this.wallSync.reject(command.message_id);
            this.commandTracking.forgetUnsent(command.message_id);
          }
        }
      }
      return;
    }
    const store = useGameStore.getState();
    switch (data.operation) {
      case 'create':
        if (data.wall) store.addWall(data.wall as WallData);
        break;
      case 'update':
        if (data.wall?.wall_id) store.updateWall(data.wall.wall_id, data.wall);
        break;
      case 'remove':
        if (data.wall_id) store.removeWall(data.wall_id);
        break;
    }
  }

  private async handleLayerSettingsUpdate(message: Message): Promise<void> {
    const data = message.data as { table_id?: string; layer: string; settings: Record<string, unknown> };
    if (!this.targetsActiveTable(data)) return;
    if (data?.layer && data?.settings) {
      this.applyLayerSettings({ [data.layer]: data.settings });
    }
  }

  private discardWallDependents(id: string): void {
    const creation = this.pendingWallCreates.get(id);
    if (!creation) return;
    this.pendingWallCreates.delete(id);
    for (const command of creation.commands) if (command.message_id) {
      this.wallSync.reject(command.message_id);
      this.commandTracking.forgetUnsent(command.message_id);
    }
    this.wallSync.reject(id);
  }

  /** Apply a map of { layerName -> settings } to the WASM engine and Zustand store. */
  private applyLayerSettings(settings: Record<string, Record<string, unknown>>): void {
    getCurrentWasmRuntime()?.applyLayerSettings(settings);
    const store = useGameStore.getState();
    for (const [layer, s] of Object.entries(settings)) {
      if (s.opacity !== undefined) {
        store.setLayerOpacity(layer, s.opacity as number);
      }
      if (s.visible !== undefined) {
        store.setLayerVisibility(layer, s.visible as boolean);
      }
      if (s.inactive_opacity !== undefined) {
        // no-op: WASM does not expose set_layer_inactive_opacity
      }
    }
  }

  /** Reject session-wide table mutations before they touch browser or WASM state. */
  private targetsActiveTable(data: unknown): boolean {
    if (!data || typeof data !== 'object') return true;
    const record = data as Record<string, unknown>;
    const nestedTable = record.table_data && typeof record.table_data === 'object'
      ? record.table_data as Record<string, unknown>
      : null;
    const nestedSprite = record.sprite_data && typeof record.sprite_data === 'object'
      ? record.sprite_data as Record<string, unknown>
      : null;
    const nestedWall = record.wall && typeof record.wall === 'object'
      ? record.wall as Record<string, unknown>
      : null;
    const rawTableId = record.table_id
      ?? nestedTable?.table_id
      ?? nestedSprite?.table_id
      ?? nestedWall?.table_id;
    if (typeof rawTableId !== 'string' || !rawTableId.trim()) return true;

    const activeTableId = useGameStore.getState().activeTableId;
    return !this.retiredTableIds.has(rawTableId.trim()) && (!activeTableId || activeTableId === rawTableId.trim());
  }

  private acceptTableDeletion(data: Record<string, unknown>): void {
    const tableId = data.table_id;
    if (typeof tableId !== 'string' || !tableId) return;
    this.retiredTableIds.add(tableId);
    this.settingsBuffer.forgetTable(tableId);
    const recovery = this.resyncs.get(tableId);
    if (recovery) clearTimeout(recovery.timer);
    this.resyncs.delete(tableId);
    const watermark = this.commandTracking.watermark(tableId);
    this.commandTracking.resolveSnapshot(watermark);
    this.wallSync.resolveSnapshot(watermark);
    this.batchQueue = this.batchQueue.filter(message => message.data?.table_id !== tableId);
    this.messageQueue = this.messageQueue.filter(message => message.data?.table_id !== tableId);
    for (const [id, pending] of this.pendingWallCreates) if (pending.tableId === tableId) this.pendingWallCreates.delete(id);
    useGameStore.setState(previous => ({
      tables: (previous.tables ?? []).filter(table => table.table_id !== tableId),
      ...(previous.activeTableId === tableId ? {
        activeTableId: null, sprites: [], walls: [], selectedSprites: [],
      } : {}),
    }));
    emitProtocolEvent('table-deleted', data);
  }

  // Public API methods for sending requests
  supportsCanvasPipelining(): boolean { return this.canvasPipelining; }

  requestTableList(): void {
    this.sendMessage(createMessage(MessageType.TABLE_LIST_REQUEST));
  }

  createNewTable(name: string, width: number, height: number, requestId?: string): string | undefined {
    const message = createMessage(MessageType.NEW_TABLE_REQUEST, {
      table_name: name,
      width,
      height
    });
    if (requestId !== undefined) message.message_id = requestId;
    return this.sendMessage(message) ? message.message_id : undefined;
  }

  deleteTable(tableId: string, requestId?: string): string | undefined {
    const message = createMessage(MessageType.TABLE_DELETE, {
      table_id: tableId
    });
    if (requestId !== undefined) message.message_id = requestId;
    return this.sendMessage(message) ? message.message_id : undefined;
  }

  requestTableData(tableId: string): void {
    this.sendMessage(createMessage(MessageType.TABLE_REQUEST, {
      table_id: tableId
    }));
  }

  resynchronizeTable(tableId: string): void {
    if (tableId !== useGameStore.getState().activeTableId || this.resyncs.has(tableId)
      || this.websocket?.readyState !== WebSocket.OPEN) return;
    this.settingsBuffer.markUncertain(this.commandTracking.watermark(tableId));
    this.settingsBuffer.flush();
    if (!this.sendBatch()) return;
    const request = createMessage(MessageType.TABLE_REQUEST, { table_id: tableId }, 2);
    this.resyncs.set(tableId, { requestId: request.message_id!, watermark: this.commandTracking.watermark(tableId),
      startedAt: Date.now() });
    this.advanceTableRecovery(tableId);
    // Request the table before resync listeners request paint. A large paint
    // stream must not be put ahead of the table response by our own ordering.
    if (this.sendMessage(request)) emitProtocolEvent('table-resync-started', { tableId });
    else {
      const recovery = this.resyncs.get(tableId);
      if (recovery) clearTimeout(recovery.timer);
      this.resyncs.delete(tableId);
    }
  }

  private advanceTableRecovery(tableId: string): void {
    const recovery = this.resyncs.get(tableId);
    if (!recovery) return;
    clearTimeout(recovery.timer);
    const socket = this.websocket;
    recovery.timer = setTimeout(() => {
      if (this.resyncs.get(tableId) !== recovery || this.websocket !== socket) return;
      this.resyncs.delete(tableId);
      socket?.close(4000, 'Table synchronization timed out');
    }, Math.max(0, Math.min(10_000, 60_000 - (Date.now() - recovery.startedAt))));
  }

  private completeTableResync(message: Message): void {
    const nested = message.data?.table_data as { table_id?: string } | undefined;
    const tableId = nested?.table_id ?? message.data?.table_id;
    if (typeof tableId !== 'string') return;
    const request = this.resyncs.get(tableId);
    if (!request || (message.causation_id ?? message.correlation_id) !== request.requestId) return;
    // Only validated renderer/store hydration resolves uncertain commands.
    request.received = true;
    this.advanceTableRecovery(tableId);
  }

  // Active table persistence methods
  requestActiveTable(): void {
    logger.debug('[Protocol] Requesting active table for current user');
    this.sendMessage(createMessage(MessageType.TABLE_ACTIVE_REQUEST));
  }

  setActiveTable(tableId: string): void {
    logger.debug('[Protocol] setActiveTable called with:', tableId);
    logger.debug('[Protocol] userId:', this.userId, 'websocket state:', this.websocket?.readyState);
    this.sendMessage(createMessage(MessageType.TABLE_ACTIVE_SET, { table_id: tableId }));
    logger.debug('[Protocol] TABLE_ACTIVE_SET message sent');
  }

  switchAllPlayersToTable(tableId: string): void {
    this.sendMessage(createMessage(MessageType.TABLE_ACTIVE_SET_ALL, { table_id: tableId }));
  }

  sendTableSettingsUpdate(tableId: string, settings: {
    dynamic_lighting_enabled?: boolean;
    fog_exploration_mode?: string;
    ambient_light_level?: number;
    grid_cell_px?: number;
    cell_distance?: number;
    distance_unit?: string;
    grid_enabled?: boolean;
    snap_to_grid?: boolean;
    grid_color_hex?: string;
    background_color_hex?: string;
  }): void {
    this.settingsBuffer.stage(tableId, settings);
  }

  requestPlayerList(): void {
    this.sendMessage(createMessage(MessageType.PLAYER_LIST_REQUEST));
  }

  createSprite(spriteData: Record<string, unknown>): void {
    // Use table_id from spriteData if available, otherwise fall back to store
    const tableId = (spriteData.table_id as string) || useGameStore.getState().activeTableId;
    if (!tableId) {
      logger.error('[Protocol] No table ID available for sprite create');
      return;
    }
    validateTableId(tableId);
    this.sendMessage(createMessage(MessageType.SPRITE_CREATE, { sprite_data: spriteData, table_id: tableId }, 2));
  }

  updateSprite(spriteId: string, updates: Record<string, unknown>, tableId?: string): void {
    const activeTableId = tableId ?? useGameStore.getState().activeTableId;
    if (!activeTableId) {
      logger.error('[Protocol] No active table ID available for sprite update');
      return;
    }
    validateTableId(activeTableId);
    this.sendMessage(createMessage(MessageType.SPRITE_UPDATE, { ...updates, sprite_id: spriteId, table_id: activeTableId }, 2));
  }

  moveSprite(spriteId: string, x: number, y: number, tableId?: string): void {
    const state = useGameStore.getState();
    const activeTableId = tableId ?? state.activeTableId;
    if (!activeTableId) {
      logger.error('[Protocol] No active table ID available for sprite move');
      return;
    }
    validateTableId(activeTableId);
    const sprite = state.sprites.find((s) => s.id === spriteId);
    const from = { x: sprite?.x ?? x, y: sprite?.y ?? y };
    sendSpriteMovement(this, {
      spriteId,
      tableId: activeTableId,
      from,
      to: { x, y },
    });
  }

  scaleSprite(spriteId: string, width: number, height: number): void {
    const activeTableId = useGameStore.getState().activeTableId;
    if (!activeTableId) {
      logger.error('[Protocol] No active table ID available for sprite scale');
      return;
    }
    validateTableId(activeTableId);
    logger.debug('Protocol: Sending sprite scale:', { spriteId, width, height, activeTableId });
    this.sendMessage(createMessage(MessageType.SPRITE_SCALE, { 
      sprite_id: spriteId, 
      width,
      height,
      table_id: activeTableId 
    }, 2));
  }

  removeSprite(spriteId: string, tableId?: string): void {
    const activeTableId = tableId ?? useGameStore.getState().activeTableId;
    if (!activeTableId) {
      logger.error('[Protocol] No active table ID available for sprite remove');
      return;
    }
    validateTableId(activeTableId);
    this.sendMessage(createMessage(MessageType.SPRITE_REMOVE, { sprite_id: spriteId, table_id: activeTableId }, 2));
  }

  // Wall management methods
  createWall(wall: WallCreateInput, requestId?: string): string | undefined {
    const tableId = useGameStore.getState().activeTableId;
    if (!tableId) return;
    validateTableId(tableId);
    return this.sendWallCommand(MessageType.WALL_CREATE, { table_id: tableId, wall_data: wall }, requestId);
  }

  updateWall(wallId: string, updates: WallUpdateInput, requestId?: string): string | undefined {
    const tableId = useGameStore.getState().activeTableId;
    if (!tableId || Object.keys(updates).length === 0) return;
    validateTableId(tableId);
    return this.sendWallCommand(MessageType.WALL_UPDATE, { table_id: tableId, wall_id: wallId, updates }, requestId);
  }

  removeWall(wallId: string, requestId?: string): string | undefined {
    const tableId = useGameStore.getState().activeTableId;
    if (!tableId) return;
    validateTableId(tableId);
    return this.sendWallCommand(MessageType.WALL_REMOVE, { table_id: tableId, wall_id: wallId }, requestId);
  }

  toggleDoor(wallId: string, requestId?: string): string | undefined {
    const tableId = useGameStore.getState().activeTableId;
    if (!tableId) return;
    validateTableId(tableId);
    return this.sendWallCommand(MessageType.DOOR_TOGGLE, { table_id: tableId, wall_id: wallId }, requestId);
  }

  private sendWallCommand(type: MessageType, data: Record<string, unknown>, requestId?: string): string | undefined {
    const message = createMessage(type, data, 2);
    if (requestId !== undefined) message.message_id = requestId;
    return this.sendMessage(message) ? message.message_id : undefined;
  }

  private sendPaintMessage(type: MessageType, data: Record<string, unknown>, messageId?: string): boolean {
    const socket = this.websocket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    let outgoing: Message | undefined;
    try {
      this.settingsBuffer.flush();
      if (!this.sendBatch()) return false;
      const message = createMessage(type, data, 3);
      outgoing = message;
      const identity = messageId ?? data.operation_id;
      if (typeof identity === 'string') message.message_id = identity;
      const wire = JSON.stringify(message);
      if (new TextEncoder().encode(wire).length > this.MAX_OUTBOUND_FRAME_BYTES) return false;
      if (!this.commandTracking.track(message, typeof data.table_id === 'string' ? data.table_id : null,
        tableId => this.resynchronizeTable(tableId))) return false;
      socket.send(wire);
      this.commandTracking.markSent(message.message_id);
      return true;
    } catch (error) {
      this.commandTracking.forgetUnsent(outgoing?.message_id);
      logger.error('Protocol: Failed to send paint message', error);
      return false;
    }
  }

  sendCanvasCommand(command: Record<string, unknown>): boolean {
    return this.sendPaintMessage(MessageType.CANVAS_COMMAND, command);
  }

  hasPendingSpriteCommand(tableId: string, spriteId: string): boolean {
    return this.commandTracking.hasSprite(tableId, spriteId);
  }

  requestCanvasHistory(tableId: string): boolean {
    validateTableId(tableId);
    return this.sendPaintMessage(MessageType.CANVAS_HISTORY_REQUEST, { table_id: tableId });
  }

  createPaintObject(tableId: string, operationId: string, object: PaintObjectInput, issuedAt = Date.now()): boolean {
    validateTableId(tableId);
    assertPaintObjectInput(object);
    return this.sendPaintMessage(MessageType.PAINT_OBJECT_CREATE, {
      issued_at: issuedAt,
      table_id: tableId,
      operation_id: operationId,
      object,
    });
  }

  updatePaintObject(
    tableId: string,
    operationId: string,
    objectId: string,
    expectedVersion: number,
    object: PaintObjectInput,
    issuedAt = Date.now(),
  ): boolean {
    validateTableId(tableId);
    assertPaintObjectInput(object);
    return this.sendPaintMessage(MessageType.PAINT_OBJECT_UPDATE, {
      issued_at: issuedAt,
      table_id: tableId,
      operation_id: operationId,
      id: objectId,
      expected_version: expectedVersion,
      object,
    });
  }

  deletePaintObject(
    tableId: string,
    operationId: string,
    objectId: string,
    expectedVersion: number,
    issuedAt = Date.now(),
  ): boolean {
    validateTableId(tableId);
    return this.sendPaintMessage(MessageType.PAINT_OBJECT_DELETE, {
      issued_at: issuedAt,
      table_id: tableId,
      operation_id: operationId,
      id: objectId,
      expected_version: expectedVersion,
    });
  }

  requestPaintSnapshot(tableId: string, requestId?: string): boolean {
    validateTableId(tableId);
    return this.sendPaintMessage(MessageType.PAINT_SNAPSHOT_REQUEST, { table_id: tableId }, requestId);
  }

  sendPaintPreview(
    tableId: string,
    temporaryId: string,
    sequence: number,
    expiresAt: number,
    draft: PaintObjectInput,
  ): boolean {
    const socket = this.websocket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    if (socket.bufferedAmount > WebClientProtocol.PAINT_PREVIEW_BUFFER_LIMIT_BYTES) return false;
    validateTableId(tableId);
    assertPaintObjectInput(draft);
    return this.sendPaintMessage(MessageType.PAINT_PREVIEW, {
      table_id: tableId,
      temporary_id: temporaryId,
      sequence,
      expires_at: expiresAt,
      draft,
    });
  }

  cancelPaintPreview(tableId: string, temporaryId: string, sequence: number): boolean {
    validateTableId(tableId);
    return this.sendPaintMessage(MessageType.PAINT_PREVIEW_CANCEL, {
      table_id: tableId,
      temporary_id: temporaryId,
      sequence,
    });
  }

  upsertMeasurement(
    kind: 'line' | 'shape',
    measurement: Record<string, unknown>,
  ): void {
    const tableId = useGameStore.getState().activeTableId;
    const measurementId = measurement.id;
    if (!tableId || typeof measurementId !== 'string') return;
    validateTableId(tableId);
    this.sendMessage(createMessage(MessageType.MEASUREMENT_UPSERT, {
      table_id: tableId,
      measurement_id: measurementId,
      kind,
      measurement,
    }, 3));
  }

  deleteMeasurement(measurementId: string): void {
    const tableId = useGameStore.getState().activeTableId;
    if (!tableId) return;
    validateTableId(tableId);
    this.sendMessage(createMessage(MessageType.MEASUREMENT_DELETE, {
      table_id: tableId,
      measurement_id: measurementId,
    }, 3));
  }

  clearMeasurements(all = false): void {
    const tableId = useGameStore.getState().activeTableId;
    if (!tableId) return;
    validateTableId(tableId);
    this.sendMessage(createMessage(MessageType.MEASUREMENT_CLEAR, {
      table_id: tableId,
      all,
    }, 3));
  }

  requestMeasurementSync(): void {
    const tableId = useGameStore.getState().activeTableId;
    if (!tableId) return;
    validateTableId(tableId);
    this.sendMessage(createMessage(MessageType.MEASUREMENT_SYNC, {
      table_id: tableId,
    }, 2));
  }

  // Asset management methods
  requestAssetList(): void {
    this.sendMessage(createMessage(MessageType.ASSET_LIST_REQUEST));
  }

  uploadAsset(assetData: Record<string, unknown>): void {
    this.sendMessage(createMessage(MessageType.ASSET_UPLOAD_REQUEST, assetData));
  }

  downloadAsset(assetId: string): void {
    this.sendMessage(createMessage(MessageType.ASSET_DOWNLOAD_REQUEST, { asset_id: assetId }));
  }

  // Fog of War methods
  updateFog(tableId: string, hideRectangles: Array<[[number, number], [number, number]]>, revealRectangles: Array<[[number, number], [number, number]]>, requestId?: string): string | undefined {
    return this.sendTableEdit(MessageType.TABLE_UPDATE_REQUEST, {
      category: 'table',
      type: 'fog_update',
      data: {
        table_id: tableId,
        hide_rectangles: hideRectangles,
        reveal_rectangles: revealRectangles
      }
    }, requestId);
  }

  // Character management methods
  /**
   * Save a character to the server (create or update)
   * @param characterData - The character data to save
   * @param userId - Optional user ID (uses instance userId if not provided)
   */
  saveCharacter(characterData: Record<string, unknown>, userId?: number): void {
    const effectiveUserId = userId ?? this.userId;
    if (effectiveUserId === null) {
      logger.error('Cannot save character: user ID not set');
      return;
    }

    const message = createMessage(MessageType.CHARACTER_SAVE_REQUEST, {
      character_data: characterData,
      user_id: effectiveUserId,
      session_code: this.sessionCode
    });
    const localCharacterId = characterData.character_id;
    if (
      message.message_id
      && typeof localCharacterId === 'string'
      && localCharacterId.startsWith('temp-')
    ) {
      this.pendingCharacterCreates.set(message.message_id, localCharacterId);
    }
    this.sendMessage(message);
  }

  createCharacterDraft(draftData: Record<string, unknown>, currentStep = 0): void {
    this.sendMessage(createMessage(MessageType.CHARACTER_DRAFT_CREATE_REQUEST, {
      session_code: this.sessionCode,
      draft_data: draftData,
      current_step: currentStep,
    }));
  }

  requestCharacterDrafts(): void {
    this.sendMessage(createMessage(MessageType.CHARACTER_DRAFT_LIST_REQUEST, {
      session_code: this.sessionCode,
    }));
  }

  loadCharacterDraft(draftId: string): void {
    this.sendMessage(createMessage(MessageType.CHARACTER_DRAFT_LOAD_REQUEST, {
      session_code: this.sessionCode,
      draft_id: draftId,
    }));
  }

  updateCharacterDraft(
    draftId: string,
    draftData: Record<string, unknown>,
    currentStep: number,
    expectedVersion: number,
  ): void {
    this.sendMessage(createMessage(MessageType.CHARACTER_DRAFT_UPDATE_REQUEST, {
      session_code: this.sessionCode,
      draft_id: draftId,
      draft_data: draftData,
      current_step: currentStep,
      expected_version: expectedVersion,
    }));
  }

  finalizeCharacterDraft(
    draftId: string,
    characterData: Record<string, unknown>,
    expectedVersion: number,
  ): void {
    this.sendMessage(createMessage(MessageType.CHARACTER_DRAFT_FINALIZE_REQUEST, {
      session_code: this.sessionCode,
      draft_id: draftId,
      character_data: characterData,
      expected_version: expectedVersion,
    }));
  }

  abandonCharacterDraft(draftId: string, expectedVersion: number): void {
    this.sendMessage(createMessage(MessageType.CHARACTER_DRAFT_ABANDON_REQUEST, {
      session_code: this.sessionCode,
      draft_id: draftId,
      expected_version: expectedVersion,
    }));
  }

  /**
   * Load a character from the server
   * @param characterId - The ID of the character to load
   * @param userId - Optional user ID (uses instance userId if not provided)
   */
  loadCharacter(characterId: string, userId?: number): void {
    const effectiveUserId = userId ?? this.userId;
    if (effectiveUserId === null) {
      logger.error('Cannot load character: user ID not set');
      return;
    }

    this.sendMessage(createMessage(MessageType.CHARACTER_LOAD_REQUEST, {
      character_id: characterId,
      user_id: effectiveUserId,
      session_code: this.sessionCode
    }));
  }

  /**
   * Send partial/delta updates for a character
   * @param characterId - The ID of the character to update
   * @param updates - The partial updates to apply
   * @param version - Optional version number for optimistic concurrency control
   * @param userId - Optional user ID (uses instance userId if not provided)
   */
  updateCharacter(characterId: string, updates: Record<string, unknown>, version?: number, userId?: number): boolean {
    const effectiveUserId = userId ?? this.userId;
    if (effectiveUserId === null) {
      logger.error('Cannot update character: user ID not set');
      return false;
    }

    const payload: Record<string, unknown> = {
      character_id: characterId,
      updates,
      user_id: effectiveUserId,
      session_code: this.sessionCode
    };
    if (version !== undefined) payload.version = version;
    return this.sendCharacterUpdateMessage(createMessage(MessageType.CHARACTER_UPDATE, payload), characterId, updates, effectiveUserId);
  }

  requestCombatHpReview(characterId: string): string | null {
    const request = createMessage(MessageType.CHARACTER_LOAD_REQUEST, {
      character_id: characterId, combat_hp_review: true,
    });
    return this.sendMessage(request) ? request.message_id ?? null : null;
  }

  saveCombatHp(characterId: string, encounterId: string, version: number): string | null {
    if (this.userId === null) return null;
    const request = createMessage(MessageType.CHARACTER_UPDATE, {
      character_id: characterId, combat_hp_encounter_id: encounterId, version,
    });
    return this.sendCharacterUpdateMessage(request, characterId, {}, this.userId) ? request.message_id ?? null : null;
  }

  private sendCharacterUpdateMessage(message: Message, characterId: string, updates: Record<string, unknown>, userId: number): boolean {
    if (message.message_id) {
      this.pendingCharacterUpdates.set(message.message_id, {
        characterId,
        updates,
        userId,
        retryCount: 0,
        message,
        sent: false,
      });
    }
    const sent = this.sendMessage(message);
    if (!sent && message.message_id && !this.operationRecovery.owns(message.message_id)
      && !this.messageQueue.some(queued => queued.message_id === message.message_id)) {
      this.pendingCharacterUpdates.delete(message.message_id);
    }
    return sent;
  }

  /**
   * Request list of all characters in the session
   * @param userId - Optional user ID (uses instance userId if not provided)
   */
  requestCharacterList(userId?: number): void {
    const effectiveUserId = userId ?? this.userId;
    if (effectiveUserId === null) {
      logger.error('Cannot request character list: user ID not set');
      return;
    }

    this.sendMessage(createMessage(MessageType.CHARACTER_LIST_REQUEST, {
      user_id: effectiveUserId,
      session_code: this.sessionCode
    }));
  }

  requestCharacterLog(characterId: string, limit = 50): void {
    if (this.userId === null) return;
    this.sendMessage(createMessage(MessageType.CHARACTER_LOG_REQUEST, {
      character_id: characterId,
      limit,
      user_id: this.userId,
      session_code: this.sessionCode
    }));
  }

  awardCharacterXP(characterId: string, amount: number, source: string, description = '', requestId?: string): string | undefined {
    if (this.userId === null) return;
    const message = createMessage(MessageType.XP_AWARD, {
      character_id: characterId, amount, source, description, session_code: this.sessionCode,
    });
    // A caller retrying the same intent keeps its original ID and body.
    // A fresh deliberate award leaves requestId unset to create a new identity.
    if (requestId !== undefined) message.message_id = requestId;
    return this.sendMessage(message) ? message.message_id : undefined;
  }

  requestCharacterMulticlass(characterId: string, newClass: string, requestId?: string, expectedVersion?: number): string | undefined {
    if (this.userId === null) return;
    const message = createMessage(MessageType.MULTICLASS_REQUEST, {
      character_id: characterId,
      new_class: newClass.trim().toLowerCase(),
      ...(expectedVersion !== undefined ? { version: expectedVersion } : {}),
    });
    if (requestId !== undefined) message.message_id = requestId;
    return this.sendMessage(message) ? message.message_id : undefined;
  }

  rollSkill(characterId: string, skill: string, modifier: number, advantage = false, disadvantage = false): void {
    if (this.userId === null) return;
    this.sendMessage(createMessage(MessageType.CHARACTER_ROLL, {
      character_id: characterId,
      roll_type: 'skill_check',
      skill,
      modifier,
      advantage,
      disadvantage,
      user_id: this.userId,
      session_code: this.sessionCode
    }));
  }

  rollAbilitySave(characterId: string, ability: string, modifier: number, advantage = false, disadvantage = false): void {
    if (this.userId === null) return;
    this.sendMessage(createMessage(MessageType.CHARACTER_ROLL, {
      character_id: characterId,
      roll_type: 'saving_throw',
      skill: `${ability}_save`,
      modifier,
      advantage,
      disadvantage,
      user_id: this.userId,
      session_code: this.sessionCode
    }));
  }

  rollAbilityCheck(characterId: string, ability: string, modifier: number, advantage = false, disadvantage = false): void {
    if (this.userId === null) return;
    this.sendMessage(createMessage(MessageType.CHARACTER_ROLL, {
      character_id: characterId,
      roll_type: 'ability_check',
      skill: `${ability}_check`,
      modifier,
      advantage,
      disadvantage,
      user_id: this.userId,
      session_code: this.sessionCode
    }));
  }

  rollAttack(characterId: string, attackType: string, modifier: number, advantage = false, disadvantage = false): void {
    if (this.userId === null) return;
    this.sendMessage(createMessage(MessageType.CHARACTER_ROLL, {
      character_id: characterId,
      roll_type: 'attack',
      skill: `${attackType}_attack`,
      modifier,
      advantage,
      disadvantage,
      user_id: this.userId,
      session_code: this.sessionCode
    }));
  }

  rollDeathSave(characterId: string): void {
    if (this.userId === null) return;
    this.sendMessage(createMessage(MessageType.CHARACTER_ROLL, {
      character_id: characterId,
      roll_type: 'death_save',
      skill: 'death_save',
      modifier: 0,
      advantage: false,
      disadvantage: false,
      user_id: this.userId,
      session_code: this.sessionCode
    }));
  }

  disconnect(): void {
    this.sessionSettingsProbeId = undefined;
    this.unknownTableProbes.clear();
    this.markCharacterUpdatesUncertain();
    this.operationRecovery.connectionLost();
    this.planRecovery.clearContext();
    this.batchQueue = this.batchQueue.filter(message => message.type !== MessageType.COMBAT_COMMAND);
    this.messageQueue = this.messageQueue.filter(message => message.type !== MessageType.COMBAT_COMMAND);
    this.canvasPipelining = false;
    if (this.batchTimer) clearTimeout(this.batchTimer);
    this.batchTimer = null;
    this.batchQueue = [];
    this.messageQueue = [];
    this.wallSync.dispose();
    this.pendingWallCreates.clear();
    this.spritePreviewScopes.clear();
    this.commandTracking.dispose();
    this.settingsBuffer.dispose();
    for (const request of this.resyncs.values()) clearTimeout(request.timer);
    this.resyncs.clear();
    this.reconnectEnabled = false;
    this.reconnectAttempts = 0;
    this.cancelReconnectTimer();
    this.rejectPendingConnection?.(new Error('WebSocket connection cancelled'));
    this.rejectPendingConnection = null;
    this.connectionAlive = false;
    this.notifyConnectionState('disconnected');
    this.stopPingInterval();
    this.cleanupProtocolMessageSender?.();
    this.cleanupProtocolMessageSender = null;
    this.connecting = false;
    const socket = this.websocket;
    this.websocket = null;
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      socket.close(1000, 'Client disconnect');
    }
  }

  isConnected(): boolean {
    // Check both WebSocket state AND heartbeat liveness
    return this.websocket?.readyState === WebSocket.OPEN && this.connectionAlive;
  }

  /**
   * Subscribe to connection state changes
   * @param listener Callback function that receives connection state updates
   * @returns Unsubscribe function
   */
  onConnectionStateChange(listener: (state: ProtocolConnectionState) => void): () => void {
    this.connectionStateListeners.add(listener);
    return () => this.connectionStateListeners.delete(listener);
  }

  /**
   * Notify all listeners of connection state change
   */
  getConnectionDiagnostics(): ProtocolConnectionDiagnostics {
    return {
      instanceId: this.instanceId,
      sessionCode: this.sessionCode,
      state: this.connectionState,
      transportReadyState: this.websocket?.readyState ?? null,
      connectionAlive: this.connectionAlive,
      lastPongAt: this.lastPongReceived,
      reconnectAttempt: this.reconnectAttempts,
      lastCloseCode: this.lastCloseCode,
      lastCloseReason: this.lastCloseReason,
    };
  }

  private sanitizeCloseReason(reason: string | undefined): string | null {
    if (!reason) return null;
    return Array.from(reason, character => {
      const code = character.charCodeAt(0);
      return code < 32 || code === 127 ? ' ' : character;
    }).join('').slice(0, 160);
  }

  private notifyConnectionState(state: ProtocolConnectionState): void {
    this.connectionState = state;
    this.connectionStateListeners.forEach(listener => listener(state));
  }

  // =========================================================================
  // MISSING MESSAGE HANDLERS IMPLEMENTATION
  // =========================================================================

  private async handlePlayerStatus(message: Message): Promise<void> {
    logger.debug('Protocol: Player status:', message.data);
    emitProtocolEvent('player-status-changed', message.data);
  }

  private async handlePlayerKickResponse(message: Message): Promise<void> {
    logger.debug('Protocol: Player kick response:', message.data);
    if (message.data?.resync_required === true) this.requestPlayerList();
    emitProtocolEvent('player-kick-response', message.data);
  }

  private async handlePlayerBanResponse(message: Message): Promise<void> {
    logger.debug('Protocol: Player ban response:', message.data);
    if (message.data?.resync_required === true) this.requestPlayerList();
    emitProtocolEvent('player-ban-response', message.data);
  }

  private async handlePlayerRoleChanged(message: Message): Promise<void> {
    const data = message.data as Record<string, unknown>;
    // If this message targets the current user, update our role in the store
    if (data.user_id && data.user_id === this.userId && data.new_role) {
      useGameStore.getState().setSessionRole(
        data.new_role as import('@features/session/types/roles').SessionRole,
        Array.isArray(data.permissions) ? data.permissions as string[] : useGameStore.getState().permissions,
        Array.isArray(data.visible_layers) ? data.visible_layers as string[] : useGameStore.getState().visibleLayers
      );
    }
    emitProtocolEvent('player-role-changed', data);
  }

  private async handleTableActiveSetAllResponse(message: Message): Promise<void> {
    const data = message.data as Record<string, unknown>;
    if (data.table_id) {
      emitProtocolEvent('table-force-switch', { tableId: data.table_id });
      const name = data.table_name ?? data.table_id;
      emitProtocolEvent('show-toast', { message: `Table switched to: ${name}`, type: 'info' });
    }
  }

  // Sprite data handlers
  private async handleSpriteResponse(message: Message): Promise<void> {
    if (message.data?.resync_required === true && typeof message.data.table_id === 'string'
      && this.targetsActiveTable(message.data)) {
      this.resynchronizeTable(message.data.table_id);
    }
    // Confirm pending action - server echoes action_id back to the originating client
    // via sprite_response (broadcasts go to others without action_id)
    if (message.data?.action_id && message.data?.success) {
      const data = message.data;
      const state: Record<string, number> | undefined = data.operation === 'move' ? data.to as Record<string, number>
        : data.operation === 'resize' ? { width: Number(data.width), height: Number(data.height) }
        : data.operation === 'rotate' ? { rotation: Number(data.rotation) } : undefined;
      emitProtocolEvent('sprite-action-confirmed', { actionId: data.action_id,
        ...(state && Object.values(state).every(Number.isFinite) ? { state } : {}) });
    }
    if (!this.targetsActiveTable(message.data)) return;
    emitProtocolEvent('sprite-response', message.data);
    if (message.data?.success) {
      const data = message.data;
      if (data.operation === 'move') emitProtocolEvent('sprite-moved', data);
      if (data.operation === 'resize') emitProtocolEvent('sprite-scaled', data);
      if (data.operation === 'rotate') emitProtocolEvent('sprite-rotated', data);
      this.publishCanonicalSprite(data);
    }
  }

  private publishCanonicalSprite(data: Record<string, unknown> | undefined): void {
    if (typeof data?.table_id !== 'string') return;
    const object = data.sprite_data as Record<string, unknown> | undefined;
    if (object && typeof object.sprite_id === 'string') {
      emitProtocolEvent('canvas-canonical-object', { operationId: undefined, tableId: data.table_id,
        kind: 'sprite', id: object.sprite_id, object });
      return;
    }
    if (typeof data.sprite_id !== 'string') return;
    const state: Partial<import('@/types').Sprite> = {};
    const position = (data.to ?? data.position) as { x?: number; y?: number } | undefined;
    const x = position?.x ?? data.x, y = position?.y ?? data.y;
    if (typeof x === 'number' && typeof y === 'number') Object.assign(state, { x, y });
    for (const field of ['width', 'height', 'rotation'] as const) {
      if (typeof data[field] === 'number') state[field] = data[field];
    }
    emitProtocolEvent('sprite-canonical-state', { tableId: data.table_id, spriteId: data.sprite_id, state });
  }

  private async handleSpriteData(message: Message): Promise<void> {
    logger.debug('Protocol: Sprite data received:', message.data);
    emitProtocolEvent('sprite-data-received', message.data);
  }

  // Asset management handlers
  private async handleAssetDeleteResponse(message: Message): Promise<void> {
    logger.debug('Protocol: Asset delete response:', message.data);
    emitProtocolEvent('asset-delete-response', message.data);
  }

  private async handleAssetHashCheck(message: Message): Promise<void> {
    logger.debug('Protocol: Asset hash check:', message.data);
    emitProtocolEvent('asset-hash-check', message.data);
  }

  // Character management handlers
  private async handleCharacterDeleteResponse(message: Message): Promise<void> {
    logger.debug('Protocol: Character delete response:', message.data);
    
    const success = message.data?.success;
    const characterId = String(message.data?.character_id || '');
    const error = message.data?.error;
    
    if (success && characterId) {
      logger.debug(`Character deletion confirmed: ${characterId}`);
      // Character already removed optimistically, just confirm
      const store = useGameStore.getState();
      // Ensure character is removed from store
      store.removeCharacter(characterId);
      showToast.success('Character deleted successfully');
    } else if (!success) {
      // Deletion failed - need to restore the character
      logger.error(`Character deletion failed:`, error);
      showToast.error(`Failed to delete character: ${error || 'Unknown error'}`);
      
      // Try to restore from backup if available
      // The UI component should handle rollback via pendingOperationsRef
    }
    
    emitProtocolEvent('character-delete-response', message.data);
  }

  // Public API methods for new message types
  requestPlayerStatus(clientId?: string): void {
    this.sendMessage(createMessage(
      MessageType.PLAYER_STATUS_REQUEST,
      clientId ? { client_id: clientId } : {},
    ));
  }

  setPlayerReady(): void {
    this.sendMessage(createMessage(MessageType.PLAYER_READY));
  }

  setPlayerUnready(): void {
    this.sendMessage(createMessage(MessageType.PLAYER_UNREADY));
  }

  kickPlayer(playerId: string): void {
    this.sendMessage(createMessage(MessageType.PLAYER_KICK_REQUEST, { player_id: playerId }));
  }

  banPlayer(playerId: string): void {
    this.sendMessage(createMessage(MessageType.PLAYER_BAN_REQUEST, { player_id: playerId }));
  }

  requestSpriteData(spriteId: string, tableId: string): void {
    this.sendMessage(createMessage(MessageType.SPRITE_REQUEST, {
      sprite_id: spriteId,
      table_id: tableId
    }));
  }

  checkAssetHash(assetId: string, hash: string): void {
    this.sendMessage(createMessage(MessageType.ASSET_HASH_CHECK, {
      asset_id: assetId,
      hash: hash
    }));
  }

  deleteAsset(assetId: string): void {
    this.sendMessage(createMessage(MessageType.ASSET_DELETE_REQUEST, { asset_id: assetId }));
  }

  /**
   * Delete a character from the server
   * @param characterId - The ID of the character to delete
   * @param userId - Optional user ID (uses instance userId if not provided)
   */
  deleteCharacter(characterId: string, userId?: number): void {
    const effectiveUserId = userId ?? this.userId;
    if (effectiveUserId === null) {
      logger.error('Cannot delete character: user ID not set');
      return;
    }

    this.sendMessage(createMessage(MessageType.CHARACTER_DELETE_REQUEST, {
      character_id: characterId,
      user_id: effectiveUserId,
      session_code: this.sessionCode
    }));
  }

  scaleTable(tableId: string, scale: number, requestId?: string): string | undefined {
    return this.sendTableEdit(MessageType.TABLE_SCALE, {
      table_id: tableId,
      scale: scale
    }, requestId);
  }

  moveTable(tableId: string, xMoved: number, yMoved: number, requestId?: string): string | undefined {
    return this.sendTableEdit(MessageType.TABLE_MOVE, {
      table_id: tableId,
      x_moved: xMoved,
      y_moved: yMoved
    }, requestId);
  }

  updateTable(tableId: string, updates: { table_name?: string; width?: number; height?: number;
    grid_size?: number; grid_enabled?: boolean }, requestId?: string): string | undefined {
    if (!Object.keys(updates).length) return;
    return this.sendTableEdit(MessageType.TABLE_UPDATE_REQUEST, {
      category: 'table', type: 'table_update', data: { ...updates, table_id: tableId },
    }, requestId);
  }

  private sendTableEdit(type: MessageType, data: Record<string, unknown>, requestId?: string): string | undefined {
    const message = createMessage(type, data);
    if (requestId !== undefined) message.message_id = requestId;
    return this.sendMessage(message) ? message.message_id : undefined;
  }

  updateLayerSettings(tableId: string, layer: string, settings: { visible?: boolean; opacity?: number;
    tint_color?: number[]; color?: number[]; blend_mode?: string }, requestId?: string): string | undefined {
    return this.sendTableEdit(MessageType.LAYER_SETTINGS_UPDATE, { table_id: tableId, layer, settings }, requestId);
  }

  private reconcileSessionSettings(): void {
    if (this.sessionSettingsProbeId) return;
    const request = createMessage(MessageType.SESSION_RULES_REQUEST, {});
    this.sessionSettingsProbeId = request.message_id;
    if (!this.sendMessage(request)) this.sessionSettingsProbeId = undefined;
  }

  changeGameMode(mode: string, requestId?: string): string | undefined {
    return this.sendTableEdit(MessageType.GAME_MODE_CHANGE, { game_mode: mode }, requestId);
  }

  updateSessionRules(rules: Record<string, unknown>, requestId?: string): string | undefined {
    return this.sendTableEdit(MessageType.SESSION_RULES_UPDATE, { rules }, requestId);
  }

  // Cover zones.

  requestCoverZonesSync(tableId: string): void {
    const message = createCombatMessage(MessageType.COVER_ZONES_SYNC, { table_id: tableId });
    if (!message.message_id) return;
    this.pendingCoverQuery = { tableId, messageId: message.message_id };
    if (!this.sendMessage(message)) this.pendingCoverQuery = undefined;
  }

  addCoverZone(tableId: string, zone: Record<string, unknown>): void {
    this.sendMessage(createCombatMessage(MessageType.COMBAT_COMMAND, {
      sequence_id: nextCombatSequenceId(),
      commands: [{
        type: 'add_cover_zone',
        actor_id: '__dm__',
        table_id: tableId,
        zone,
      }],
    }));
  }

  removeCoverZone(tableId: string, zoneId: string): void {
    this.sendMessage(createCombatMessage(MessageType.COMBAT_COMMAND, {
      sequence_id: nextCombatSequenceId(),
      commands: [{
        type: 'remove_cover_zone',
        actor_id: '__dm__',
        table_id: tableId,
        zone_id: zoneId,
      }],
    }));
  }

  // Opportunity attacks.

  resolveOA(data: {
    use_reaction: boolean;
    attacker_combatant_id?: string;
    target_combatant_id?: string;
    action_id?: string;
    trigger_id?: string;
  }): void {
    if (!data.attacker_combatant_id || (data.use_reaction && !data.action_id)) return;
    this.sendMessage(createCombatMessage(MessageType.COMBAT_COMMAND, {
      sequence_id: nextCombatSequenceId(),
      commands: [{
        type: 'resolve_opportunity_attack',
        actor_id: data.attacker_combatant_id,
        target_id: data.target_combatant_id,
        use_reaction: data.use_reaction,
        ...(data.trigger_id ? { trigger_id: data.trigger_id } : {}),
        ...(data.use_reaction ? { action_id: data.action_id } : {}),
      }],
    }));
  }
}
