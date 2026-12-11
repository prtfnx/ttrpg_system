import type { CharacterDraft } from '@features/character/characterDraft';
import type { Sprite } from '@/types';
import type { OperationRecoveryStatus } from './operationRecoveryController';
import type {
  PaintObjectEvent,
  PaintOperationRejection,
  PaintPreview,
  PaintPreviewCancel,
  PaintSnapshotChunk,
} from '@features/painting/model/paintProtocol';

type ProtocolRecord = Record<string, unknown> | undefined;

export type ProtocolEventMap = {
  'operation-recovery-changed': OperationRecoveryStatus;
  'canvas-command-result': ProtocolRecord;
  'canvas-canonical-object': { operationId?: string; tableId: string; kind: 'sprite' | 'paint'; id: string; object: unknown | null };
  'optimistic-sprite-command': { requestId: string; tableId: string; spriteId: string; kind: 'remove' | 'update'; patch: Partial<Sprite>; handled?: boolean };
  'optimistic-sprite-settled': { requestId: string; accepted: boolean };
  'sprite-canonical-state': { tableId: string; spriteId: string; state: Partial<Sprite> };
  'optimistic-sprite-create': Record<string, unknown>;
  'sprite-confirmation-uncertain': { tableId: string };
  'optimistic-sprite-snapshot': { tableId: string; requestIds: readonly string[] };
  'table-canonical-snapshot': { tableId: string };
  'canvas-history-state': ProtocolRecord;
  'active-table-response': ProtocolRecord;
  'asset-delete-response': ProtocolRecord;
  'asset-downloaded': ProtocolRecord;
  'asset-hash-check': ProtocolRecord;
  'asset-list-updated': ProtocolRecord;
  'asset-uploaded': ProtocolRecord;
  'character-delete-response': ProtocolRecord;
  'character-draft-abandoned': ProtocolRecord;
  'character-draft-created': { success: boolean; draft?: CharacterDraft; error?: string };
  'character-draft-finalized': ProtocolRecord;
  'character-draft-list-updated': { success: boolean; drafts?: CharacterDraft[]; error?: string };
  'character-draft-loaded': { success: boolean; draft?: CharacterDraft; error?: string };
  'character-draft-saved': { success: boolean; draft?: CharacterDraft; current_draft?: CharacterDraft; error?: string };
  'character-draft-updated': ProtocolRecord;
  'character-deleted': { character_id: string };
  'character-combat-hp-response': { requestId: string; data: Record<string, unknown> };
  'character-list-updated': ProtocolRecord;
  'character-loaded': ProtocolRecord;
  'character-log-response': ProtocolRecord;
  'character-roll-result': ProtocolRecord;
  'character-saved': ProtocolRecord;
  'character-update-response': ProtocolRecord;
  'character-updated': ProtocolRecord;
  'multiclass-response': ProtocolRecord;
  'compendium-sprite-added': ProtocolRecord;
  'compendium-sprite-removed': ProtocolRecord;
  'compendium-sprite-updated': ProtocolRecord;
  'new-table-response': ProtocolRecord;
  'paint-object-event': PaintObjectEvent;
  'paint-operation-rejected': PaintOperationRejection;
  'paint-preview': PaintPreview;
  'paint-preview-cancel': PaintPreviewCancel;
  'paint-snapshot-chunk': PaintSnapshotChunk;
  'measurement-upserted': ProtocolRecord;
  'measurement-deleted': ProtocolRecord;
  'measurements-cleared': ProtocolRecord;
  'measurements-synced': ProtocolRecord;
  'player-ban-response': ProtocolRecord;
  'player-joined': ProtocolRecord;
  'player-kick-response': ProtocolRecord;
  'player-left': ProtocolRecord;
  'player-list-updated': ProtocolRecord;
  'player-role-changed': ProtocolRecord;
  'player-status-changed': ProtocolRecord;
  'protocol-connected': undefined;
  'protocol-error': ProtocolRecord;
  'protocol-send-message': { type: string; data: unknown };
  'protocol-success': ProtocolRecord;
  'show-toast': { message: string; type: 'info' | 'success' | 'warning' | 'error' };
  'sprite-action-confirmed': { actionId: unknown; state?: Record<string, number> };
  'sprite-action-rejected': { actionId: unknown; reason: string };
  'table-resync-started': { tableId: string };
  'table-command-progress': { tableId: string };
  'command-transmitted': { messageId: string; actionId: string };
  'table-recovery-progress': { tableId: string };
  'table-resync-completed': { tableId: string };
  'table-sprites-loaded': { table_id: string; count: number };
  'fog-hydrated': { tableId: string; rectangles: Array<{ id: string; startX: number; startY: number;
    endX: number; endY: number; mode: 'hide' | 'reveal' }> };
  'sprite-created': ProtocolRecord;
  'sprite-data-received': ProtocolRecord;
  'sprite-drag-preview-remote': ProtocolRecord;
  'sprite-moved': ProtocolRecord;
  'sprite-removed': ProtocolRecord;
  'sprite-resize-preview-remote': ProtocolRecord;
  'sprite-response': ProtocolRecord;
  'sprite-rotate-preview-remote': ProtocolRecord;
  'sprite-rotated': ProtocolRecord;
  'sprite-scaled': ProtocolRecord;
  'sprite-updated': ProtocolRecord;
  'table-data-received': ProtocolRecord;
  'table-deleted': ProtocolRecord;
  'table-force-switch': { tableId: unknown };
  'table-list-updated': ProtocolRecord;
  'table-response': ProtocolRecord;
  'table-settings-changed': ProtocolRecord;
  'wall-data': ProtocolRecord;
  'table-updated': ProtocolRecord;
  'xp-award-response': ProtocolRecord;
};

export function emitProtocolEvent<K extends keyof ProtocolEventMap>(
  type: K,
  ...args: ProtocolEventMap[K] extends undefined ? [] : [detail: ProtocolEventMap[K]]
): void {
  if (args.length === 0) {
    window.dispatchEvent(new CustomEvent(type));
    return;
  }

  window.dispatchEvent(new CustomEvent(type, { detail: args[0] }));
}

export function onProtocolEvent<K extends keyof ProtocolEventMap>(
  type: K,
  handler: (detail: ProtocolEventMap[K]) => void
): () => void {
  const listener = (event: Event) => {
    handler((event as CustomEvent<ProtocolEventMap[K]>).detail);
  };
  window.addEventListener(type, listener);
  return () => window.removeEventListener(type, listener);
}
