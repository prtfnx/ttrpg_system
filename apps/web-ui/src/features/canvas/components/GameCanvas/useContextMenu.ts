/**
 * Context menu and light placement state management
 */
import { useGameStore } from '@/store';
import type { WebClientProtocol } from '@lib/websocket';
import type { RenderEngine } from '@lib/wasm/runtime';
import type { PaintInteractionController } from '@features/painting/controller/PaintInteractionController';
import { useCallback, useEffect, useState, type RefObject } from 'react';

export interface ContextMenuState {
  tableId: string | null;
  visible: boolean;
  x: number;
  y: number;
  spriteId?: string;
  showLayerSubmenu?: boolean;
}

interface LightPreset {
  name: string;
  color: { r: number; g: number; b: number; a: number };
  radius?: number;
  radiusFt?: number;
  intensity: number;
  isMoving?: boolean;
  existingLightId?: string;
  [key: string]: unknown;
}

interface LightPlacementMode {
  tableId: string;
  active: boolean;
  preset: LightPreset;
}

interface UseContextMenuProps {
  canvasRef: RefObject<HTMLCanvasElement>;
  rustRenderManagerRef: RefObject<RenderEngine | null>;
  protocol: WebClientProtocol | null;
  editor?: Pick<PaintInteractionController, 'getState' | 'subscribe' | 'selectionCommand' | 'spriteSelectionCommand' | 'pasteSelection' | 'editSprites'> | null;
}

const CLOSED_MENU: ContextMenuState = { tableId: null, visible: false, x: 0, y: 0, showLayerSubmenu: false };

/** Renderer input identifies a target; the shared owner confirms every durable edit. */
export const useContextMenu = ({ rustRenderManagerRef, editor }: UseContextMenuProps) => {
  const [contextMenu, setContextMenu] = useState<ContextMenuState>(CLOSED_MENU);
  const [canPaste, setCanPaste] = useState(false);
  useEffect(() => {
    setContextMenu(CLOSED_MENU);
    setCanPaste(false);
    return editor?.subscribe(state => setCanPaste(state.canPaste === true && !state.commandPending));
  }, [editor]);

  const isMenuCurrent = useCallback(() => {
    const { visible, tableId } = contextMenu;
    return visible && tableId !== null && tableId === useGameStore.getState().activeTableId
      && tableId === rustRenderManagerRef.current?.get_active_table_id();
  }, [contextMenu, rustRenderManagerRef]);

  const handleContextMenuAction = useCallback((action: string) => {
    const engine = rustRenderManagerRef.current;
    const { spriteId } = contextMenu;
    if (editor && engine && isMenuCurrent()) {
      switch (action) {
        case 'copy':
        case 'delete': {
          if (!spriteId) break;
          const state = editor.getState();
          if (state.enabled && state.selectedSpriteIds?.includes(spriteId)) {
            editor.selectionCommand(action);
          } else {
            const selected = engine.get_selected_sprites();
            editor.spriteSelectionCommand(selected.includes(spriteId) ? selected : [spriteId], action);
          }
          break;
        }
        case 'paste':
          editor.pasteSelection();
          break;
        case 'resize': {
          if (!spriteId) break;
          const size = prompt('Enter new size (width,height):', '64,64');
          if (size === null) break;
          const parts = size.split(',');
          const [width, height] = parts.map(value => Number(value.trim()));
          editor.editSprites([spriteId], { width: parts.length === 2 ? width : NaN, height });
          break;
        }
        case 'rotate': {
          if (!spriteId) break;
          const angle = prompt('Enter rotation angle (degrees):', '0');
          if (angle === null || !angle.trim()) break;
          const degrees = Number(angle.trim());
          editor.editSprites([spriteId], { rotation: ((degrees + 180) % 360 + 360) % 360 - 180 });
          break;
        }
      }
    }
    if (action !== 'show_layer_submenu') setContextMenu(CLOSED_MENU);
  }, [contextMenu, editor, isMenuCurrent, rustRenderManagerRef]);

  const handleMoveToLayer = useCallback((layer: string) => {
    if (contextMenu.spriteId && isMenuCurrent()) editor?.editSprites([contextMenu.spriteId], { layer });
    setContextMenu(CLOSED_MENU);
  }, [contextMenu.spriteId, editor, isMenuCurrent]);

  useEffect(() => {
    if (!contextMenu.visible) return;
    const close = () => setContextMenu(CLOSED_MENU);
    document.addEventListener('click', close);
    const unsubscribe = useGameStore.subscribe((state, previous) => {
      if (state.activeTableId !== previous.activeTableId) close();
    });
    return () => {
      unsubscribe();
      document.removeEventListener('click', close);
    };
  }, [contextMenu.visible]);

  return { contextMenu, setContextMenu, isMenuCurrent, canPaste, handleContextMenuAction, handleMoveToLayer };
};

export const useLightPlacement = (canvasRef: RefObject<HTMLCanvasElement>) => {
 const [lightPlacementMode, setLightPlacementMode] = useState<LightPlacementMode | null>(null);

  // Listen for light placement events from LightingPanel
  useEffect(() => {
    const handleStartPlacement = (e: Event) => {
      const tableId = useGameStore.getState().activeTableId;
      const { preset } = (e as CustomEvent).detail;
      if (!tableId || !preset) return;
      setLightPlacementMode({ active: true, tableId, preset });
      // Change cursor to indicate placement mode
      const canvas = canvasRef.current;
      if (canvas) {
        canvas.style.cursor = 'crosshair';
      }
    };

    const handleCancelPlacement = () => {
      setLightPlacementMode(null);
      const canvas = canvasRef.current;
      if (canvas) {
        canvas.style.cursor = 'grab';
      }
    };

    const unsubscribe = useGameStore.subscribe((state, previous) => {
      if (state.activeTableId !== previous.activeTableId) handleCancelPlacement();
    });
    window.addEventListener('startLightPlacement', handleStartPlacement);
    window.addEventListener('cancelLightPlacement', handleCancelPlacement);

    return () => {
      unsubscribe();
      window.removeEventListener('startLightPlacement', handleStartPlacement);
      window.removeEventListener('cancelLightPlacement', handleCancelPlacement);
    };
 }, [canvasRef]);

  return {
    lightPlacementMode,
    setLightPlacementMode,
  };
};
