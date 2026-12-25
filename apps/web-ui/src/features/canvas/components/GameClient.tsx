import { useGameStore } from '@/store';
import { RightPanel } from '@app/RightPanel';
import type { UserInfo } from '@features/auth';
import { useAuthenticatedWebSocket } from '@features/auth';
import { ChatOverlay } from '@features/chat';
import { CombatDock, EncounterView } from '@features/combat';
import { visionService } from '@features/lighting/services/vision.service';
import { SessionManagementPanel } from '@features/session';
import { isDM, type SessionRole } from '@features/session/types/roles';
import { invalidateTablePreview } from '@lib/wasm/invalidateTablePreview';
import { useWasmRuntime } from '@lib/wasm/runtime';
import { onWasmEvent } from '@lib/wasm/wasmEvents';
import { useWindowManager } from '@shared/components/FloatingWindow';
import { logger } from '@shared/utils/logger';
import clsx from 'clsx';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import React, { useEffect } from 'react';
import { useAuthenticationFailure } from '../hooks/useAuthenticationFailure';
import { GameCanvas } from './GameCanvas';
import {
  loadPanelVisibility,
  loadPanelWidth,
  savePanelVisibility,
  savePanelWidth,
} from './panelLayoutStorage';
import styles from './GameClient.module.css';
import { TokenConfigModal } from './TokenConfigModal';
import { ToolsPanel } from './ToolsPanel';

const ALL_LAYERS = ['map', 'tokens', 'dungeon_master', 'light', 'height', 'obstacles', 'fog_of_war'] as const;

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
}

interface ErrorBoundaryProps {
  children: React.ReactNode;
}

interface GameClientProps {
  sessionCode: string;
  userInfo: UserInfo;
  userRole: SessionRole;
  onAuthError: () => void;
}

// Simple error boundary for debugging
class DebugErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, error: null };
  }
  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, error };
  }
  componentDidCatch(error: Error, info: React.ErrorInfo) {
    logger.error('GameClient error boundary caught an error', { error, info });
  }
  render() {
    if (this.state.hasError) {
      return <div className={styles.errorFallback}>[ERROR] {this.state.error?.toString()}</div>;
    }
    return this.props.children;
  }
}

export function GameClient({ sessionCode, userInfo, userRole, onAuthError }: GameClientProps) {
  const { connectionState, error, protocol } = useAuthenticatedWebSocket({
    sessionCode,
    userInfo
  });
  // sessionRole is authoritative after WELCOME is received; fall back to prop until then
  const sessionRole = useGameStore(s => s.sessionRole) ?? userRole;
  const visibleLayers = useGameStore(s => s.visibleLayers);
  const layerVisibility = useGameStore(s => s.layerVisibility);
  const userId = useGameStore(s => s.userId);
  const runtime = useWasmRuntime();

  // Handle asset download requests from WASM integration service
  useEffect(() => {
    const handleAssetDownloadRequest = (event: Event) => {
      const customEvent = event as CustomEvent;
      const { asset_id } = customEvent.detail;
      
      if (protocol && protocol.downloadAsset) {
        logger.debug('Handling asset download request', { assetId: asset_id });
        protocol.downloadAsset(asset_id);
      } else {
        logger.warn('Protocol not available for asset download', { assetId: asset_id });
      }
    };

    window.addEventListener('request-asset-download', handleAssetDownloadRequest);
    return () => {
      window.removeEventListener('request-asset-download', handleAssetDownloadRequest);
    };
 }, [protocol]);

  // Set WASM GM mode based on role — call immediately when effect runs (handles re-mounts too)
  useEffect(() => {
    const effectiveRole = sessionRole ?? window.__INITIAL_DATA__?.userRole ?? null;
    runtime.setUserContext(userId ?? null, effectiveRole);
 }, [runtime, sessionRole, userId]);

  // Pass current user ID to WASM for sprite ownership enforcement
  useEffect(() => {
    runtime.setUserContext(userId ?? null, sessionRole ?? window.__INITIAL_DATA__?.userRole ?? null);
 }, [runtime, userId, sessionRole]);

  // Sync WASM layer visibility — role gates + user toggles both apply
  useEffect(() => {
    const engine = runtime.getRenderEngine();
    if (!engine) return;
    const allowed = new Set(isDM(sessionRole) ? ALL_LAYERS : visibleLayers);
    for (const layer of ALL_LAYERS) {
      const roleAllows = allowed.has(layer);
      const userToggle = layerVisibility[layer] ?? true;
      runtime.setLayerVisibility(layer, roleAllows && userToggle);
    }
 }, [runtime, sessionRole, visibleLayers, layerVisibility]);

  // Vision service: run for non-DMs to compute LOS; stop for DMs (they see all)
  useEffect(() => {
    if (isDM(sessionRole)) {
      visionService.stop();
    } else {
      visionService.start();
    }
    return () => visionService.stop();
 }, [sessionRole]);

  // Handle DM force-switching all players to a table
  useEffect(() => {
    const handler = (e: Event) => {
      const { tableId } = (e as CustomEvent).detail;
      if (tableId) useGameStore.getState().switchToTable(tableId);
    };
    window.addEventListener('table-force-switch', handler);
    return () => window.removeEventListener('table-force-switch', handler);
 }, []);

  // Apply fog updates received from other clients in real-time
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail as Record<string, unknown>;
      if (!detail || detail.type !== 'fog_update') return;
      const engine = runtime.getRenderEngine();
      if (!engine) return;
      const data = detail.data as Record<string, unknown> | undefined;
      if (!data) return;
      engine.clear_fog();
      const hideRects = (data.hide_rectangles ?? []) as Array<[[number, number], [number, number]]>;
      const revealRects = (data.reveal_rectangles ?? []) as Array<[[number, number], [number, number]]>;
      hideRects.forEach(([start, end], i) =>
        engine.add_fog_rectangle(`hide_${i}`, start[0], start[1], end[0], end[1], 'hide')
      );
      revealRects.forEach(([start, end], i) =>
        engine.add_fog_rectangle(`reveal_${i}`, start[0], start[1], end[0], end[1], 'reveal')
      );
      invalidateTablePreview(useGameStore.getState().activeTableId);
    };
    window.addEventListener('table-updated', handler);
    return () => window.removeEventListener('table-updated', handler);
 }, [runtime]);

  // Panel size state with localStorage persistence — must be before early returns
  const [leftWidth, setLeftWidth] = React.useState(() => loadPanelWidth('left'));
  const [rightWidth, setRightWidth] = React.useState(() => loadPanelWidth('right'));
  const [leftVisible, setLeftVisible] = React.useState(() => loadPanelVisibility('left'));
  const [rightVisible, setRightVisible] = React.useState(() => loadPanelVisibility('right'));

const windowManager = useWindowManager();
  const windowManagerRef = React.useRef(windowManager);
  windowManagerRef.current = windowManager;

  // Listen for double-click events from Rust WASM
  useEffect(() => {
    return onWasmEvent('tokenDoubleClick', detail => {
      if (!detail?.spriteId || !detail.tableId) return;
      const { tableId, spriteId } = detail;
      const state = useGameStore.getState();
      if (state.activeTableId !== tableId || !state.sprites.some(s => s.id === spriteId && s.tableId === tableId)) return;
      logger.debug('[GameClient] Token double-click on sprite', { spriteId });
      windowManagerRef.current.openWindow(
        `token-config-${tableId}-${spriteId}`,
        TokenConfigModal as unknown as React.ComponentType<Record<string, unknown>>,
        { tableId, spriteId, inline: true },
        { title: 'Token Configuration', width: 480, height: 700 }
      );
    });
  }, []);
  // Handle drag to resize panels
  const dragRef = React.useRef<{ side: 'left'|'right', startX: number, startWidth: number }|null>(null);

  const onDragStart = (side: 'left'|'right', e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragRef.current = { side, startX: e.clientX, startWidth: side === 'left' ? leftWidth : rightWidth };
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  };

  const resizePanelWithKeyboard = (side: 'left' | 'right', e: React.KeyboardEvent) => {
    const currentWidth = side === 'left' ? leftWidth : rightWidth;
    const minWidth = side === 'left' ? 200 : 250;
    let nextWidth = currentWidth;

    if (e.key === 'Home') nextWidth = minWidth;
    if (e.key === 'End') nextWidth = 600;
    if (e.key === 'ArrowLeft') nextWidth += side === 'left' ? -10 : 10;
    if (e.key === 'ArrowRight') nextWidth += side === 'left' ? 10 : -10;
    if (nextWidth === currentWidth) return;

    e.preventDefault();
    nextWidth = Math.max(minWidth, Math.min(600, nextWidth));
    const setWidth = side === 'left' ? setLeftWidth : setRightWidth;
    setWidth(nextWidth);
    savePanelWidth(side, nextWidth);
    window.dispatchEvent(new Event('resize'));
  };

  React.useEffect(() => {
    const onDrag = (e: MouseEvent) => {
      if (!dragRef.current) return;
      e.preventDefault();
      const dx = e.clientX - dragRef.current.startX;
      if (dragRef.current.side === 'left') {
        const w = Math.max(200, Math.min(600, dragRef.current.startWidth + dx));
        setLeftWidth(w);
        savePanelWidth('left', w);
      } else {
        const w = Math.max(250, Math.min(600, dragRef.current.startWidth - dx));
        setRightWidth(w);
        savePanelWidth('right', w);
      }
    };
    const onDragEnd = () => {
      dragRef.current = null;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      // Fallback for older browsers without ResizeObserver support.
      setTimeout(() => { window.dispatchEvent(new Event('resize')); }, 100);
    };
    document.addEventListener('mousemove', onDrag);
    document.addEventListener('mouseup', onDragEnd);
    return () => {
      document.removeEventListener('mousemove', onDrag);
      document.removeEventListener('mouseup', onDragEnd);
    };
  }, []);

  // Handle authentication errors — after all hooks
  const authenticationFailed = error?.includes('Authentication failed') ?? false;
  useAuthenticationFailure(authenticationFailed, onAuthError);

  // Keep the failed client hidden while the parent handles re-authentication.
  if (authenticationFailed) return null;

  // Persist panel visibility
  const toggleLeft = () => {
    setLeftVisible(visible => {
      savePanelVisibility('left', !visible);
      return !visible;
    });
  };
  const toggleRight = () => {
    setRightVisible(visible => {
      savePanelVisibility('right', !visible);
      return !visible;
    });
  };

  return (
    <DebugErrorBoundary>
      <div className={styles.gameLayout}>
        {leftVisible && (
          <div
            className={styles.leftPanel}
            style={{ '--panel-width': `${leftWidth}px` } as React.CSSProperties}
          >
            <div className={clsx(styles.connectionStatus, styles[connectionState])}>
              <span className={styles.statusIndicator}></span>
              <span>
                {connectionState === 'connecting' && 'Connecting...'}
                {connectionState === 'connected' && `Connected as ${userInfo.username} (${sessionRole})`}
                {connectionState === 'disconnected' && 'Disconnected'}
                {connectionState === 'error' && `Error: ${error}`}
              </span>
            </div>
            <ToolsPanel userInfo={userInfo} />
          </div>
        )}
        
        {leftVisible && (
          <button
            type="button"
            className={clsx(styles.panelResizer, styles.leftResizer)} 
            aria-label={`Resize left panel, current width ${leftWidth} pixels`}
            onMouseDown={e => onDragStart('left', e)}
            onKeyDown={e => resizePanelWithKeyboard('left', e)}
          />
        )}
        
        <div className={styles.canvasContainer}>
          <GameCanvas />
          <CombatDock />
          <EncounterView />
          <ChatOverlay />

          {/* Panel toggle tabs — always in canvasContainer to avoid overflow clipping */}
          <button className={clsx(styles.panelTab, styles.left)} onClick={toggleLeft} title={leftVisible ? 'Collapse panel' : 'Expand panel'}>
            {leftVisible ? <ChevronLeft size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
          </button>
          <button className={clsx(styles.panelTab, styles.right)} onClick={toggleRight} title={rightVisible ? 'Collapse panel' : 'Expand panel'}>
            {rightVisible ? <ChevronRight size={12} aria-hidden /> : <ChevronLeft size={12} aria-hidden />}
          </button>
          
          {/* Other canvas controls */}
          <div className={styles.canvasControls}>
            {/* Additional controls can go here */}
          </div>
        </div>
        
        {rightVisible && (
          <button
            type="button"
            className={clsx(styles.panelResizer, styles.rightResizer)} 
            aria-label={`Resize right panel, current width ${rightWidth} pixels`}
            onMouseDown={e => onDragStart('right', e)}
            onKeyDown={e => resizePanelWithKeyboard('right', e)}
          />
        )}
        
        {rightVisible && (
          <div
            className={styles.rightPanel}
            style={{ '--panel-width': `${rightWidth}px` } as React.CSSProperties}
          >
            <RightPanel sessionCode={sessionCode} userInfo={userInfo} userRole={userRole} />
          </div>
        )}

        {/* Session Management Panel - floating for DM users */}
        {sessionCode && isDM(sessionRole) && (
          <SessionManagementPanel sessionCode={sessionCode} />
        )}
      </div>
    </DebugErrorBoundary>
  );
}
