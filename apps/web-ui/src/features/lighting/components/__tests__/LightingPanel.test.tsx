import { useGameStore } from '@/store';
import type { Sprite } from '@/types';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LightingPanel } from '../LightingPanel';

// ---- render engine mock ----
const engineMock = {
  add_light: vi.fn(),
  remove_light: vi.fn(),
  set_light_color: vi.fn(),
  set_light_intensity: vi.fn(),
  set_light_radius: vi.fn(),
  set_light_enabled: vi.fn(),
  toggle_light: vi.fn(),
  update_light_position: vi.fn(),
  set_ambient_light: vi.fn(),
};

const useRenderEngineMock = vi.hoisted(() => vi.fn());

vi.mock('@features/canvas', () => ({
  useRenderEngine: () => useRenderEngineMock(),
}));

// ---- protocol mock ----
const protocolMock = {
  createSprite: vi.fn(),
  removeSprite: vi.fn(),
  updateSprite: vi.fn(),
  moveSprite: vi.fn(),
};

vi.mock('@lib/api', () => ({
  useProtocol: () => ({ protocol: protocolMock }),
}));

// ---- helpers ----
function makeLight(overrides: Record<string, unknown> = {}) {
  return {
    id: 'torch_1',
    layer: 'light',
    texture: '__LIGHT__',
    x: 100,
    y: 200,
    tableId: 'table-1',
    metadata: JSON.stringify({
      isLight: true,
      presetName: 'Torch',
      color: { r: 1, g: 0.6, b: 0.2, a: 1 },
      intensity: 1.0,
      radius: 150,
      isOn: true,
    }),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  useRenderEngineMock.mockReturnValue(engineMock);
  useGameStore.setState({ sprites: [], activeTableId: 'table-1', ambientLight: 1.0 } as unknown as Parameters<typeof useGameStore.setState>[0]);
});

describe('LightingPanel', () => {
  describe('empty state', () => {
    it('shows "No lights placed" when no sprites exist', () => {
      render(<LightingPanel />);
      expect(screen.getByText(/no lights placed/i)).toBeInTheDocument();
    });

    it('shows all 6 preset buttons', () => {
      render(<LightingPanel />);
      for (const name of ['Torch', 'Candle', 'Daylight', 'Moonlight', 'Fire', 'Magic']) {
        expect(screen.getByRole('button', { name: new RegExp(name, 'i') })).toBeInTheDocument();
      }
    });

    it('shows light count 0 in header', () => {
      render(<LightingPanel />);
      expect(screen.getByText(/lights \(0\)/i)).toBeInTheDocument();
    });
  });

  describe('with lights in store', () => {
    beforeEach(() => {
      useGameStore.setState({ sprites: [makeLight() as unknown as Sprite], activeTableId: 'table-1', ambientLight: 1.0 } as unknown as Parameters<typeof useGameStore.setState>[0]);
    });

    it('shows light preset name in list', () => {
      render(<LightingPanel />);
      expect(screen.getByText(/lights \(1\)/i)).toBeInTheDocument();
    });

    it('does not show empty message', () => {
      render(<LightingPanel />);
      expect(screen.queryByText(/no lights placed/i)).not.toBeInTheDocument();
    });

    it('selects a light through its accessible selection button', () => {
      render(<LightingPanel />);
      const selectButton = screen.getByRole('button', { name: /select torch light/i });

      fireEvent.click(selectButton);

      expect(selectButton).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByText(/properties: torch_1/i)).toBeInTheDocument();
    });

    it('ignores sprites from other tables', () => {
      useGameStore.setState({ sprites: [makeLight({ tableId: 'other' }) as unknown as Sprite] } as unknown as Parameters<typeof useGameStore.setState>[0]);
      render(<LightingPanel />);
      expect(screen.getByText(/no lights placed/i)).toBeInTheDocument();
    });

    it('ignores sprites with wrong texture_path', () => {
      useGameStore.setState({ sprites: [makeLight({ texture: 'hero.png' }) as unknown as Sprite] } as unknown as Parameters<typeof useGameStore.setState>[0]);
      render(<LightingPanel />);
      expect(screen.getByText(/no lights placed/i)).toBeInTheDocument();
    });

    it('ignores sprites with isLight=false in metadata', () => {
      const bad = makeLight({ metadata: JSON.stringify({ isLight: false, presetName: 'X', color: {}, intensity: 1, radius: 1, isOn: true }) });
      useGameStore.setState({ sprites: [bad as unknown as Sprite] } as unknown as Parameters<typeof useGameStore.setState>[0]);
      render(<LightingPanel />);
      expect(screen.getByText(/no lights placed/i)).toBeInTheDocument();
    });

    it('uses safe defaults when light metadata decodes to null', () => {
      useGameStore.setState({
        sprites: [makeLight({ metadata: 'null' }) as unknown as Sprite],
      } as unknown as Parameters<typeof useGameStore.setState>[0]);

      expect(() => render(<LightingPanel />)).not.toThrow();
      expect(screen.getByText(/lights \(1\)/i)).toBeInTheDocument();
    });

    it('removes cleared lights from the client store immediately', () => {
      render(<LightingPanel />);

      fireEvent.click(screen.getByRole('button', { name: /clear all/i }));

      expect(engineMock.remove_light).toHaveBeenCalledWith('torch_1');
      expect(protocolMock.removeSprite).toHaveBeenCalledWith('torch_1');
      expect(useGameStore.getState().sprites).toHaveLength(0);
      expect(screen.getByText(/no lights placed/i)).toBeInTheDocument();
    });

    it('does not duplicate service-owned lights when the render engine is replaced', () => {
      const { rerender } = render(<LightingPanel />);
      expect(engineMock.add_light).not.toHaveBeenCalled();

      const replacementEngine = {
        ...engineMock,
        add_light: vi.fn(),
        set_light_color: vi.fn(),
        set_light_intensity: vi.fn(),
        set_light_radius: vi.fn(),
        toggle_light: vi.fn(),
      };
      useRenderEngineMock.mockReturnValue(replacementEngine);
      rerender(<LightingPanel />);

      expect(replacementEngine.add_light).not.toHaveBeenCalled();
    });
  });

  describe('light placement', () => {
    it('dispatches startLightPlacement when Torch preset is clicked', () => {
      const spy = vi.fn();
      window.addEventListener('startLightPlacement', spy);
      render(<LightingPanel />);
      fireEvent.click(screen.getByRole('button', { name: /torch/i }));
      expect(spy).toHaveBeenCalledOnce();
      expect((spy.mock.calls[0][0] as CustomEvent).detail.preset.name).toBe('Torch');
      window.removeEventListener('startLightPlacement', spy);
    });

    it('shows placement indicator after clicking preset', () => {
      render(<LightingPanel />);
      fireEvent.click(screen.getByRole('button', { name: /candle/i }));
      expect(screen.getByText(/placing.*candle/i)).toBeInTheDocument();
    });

    it('consumes only one valid click on the table where placement started', () => {
      render(<LightingPanel />);
      const place = (tableId: string, x = 10) => {
        act(() => { window.dispatchEvent(new CustomEvent('lightPlaced', { detail: { tableId, x, y: 20 } })); });
      };
      fireEvent.click(screen.getByRole('button', { name: /torch/i }));
      place('table-2');
      place('table-1', NaN);
      expect(protocolMock.createSprite).not.toHaveBeenCalled();
      place('table-1');
      place('table-1');
      expect(protocolMock.createSprite).toHaveBeenCalledOnce();
      fireEvent.click(screen.getByRole('button', { name: /candle/i }));
      act(() => useGameStore.setState({ activeTableId: 'table-2' }));
      expect(screen.queryByText(/placing/i)).toBeNull();
      place('table-2');
      expect(protocolMock.createSprite).toHaveBeenCalledOnce();
    });

    it('moves only the selected light and ignores placement after it is removed', () => {
      useGameStore.setState({ sprites: [makeLight() as unknown as Sprite] });
      render(<LightingPanel />);
      const place = () => {
        act(() => { window.dispatchEvent(new CustomEvent('lightPlaced', {
          detail: { tableId: 'table-1', x: 11, y: 22 },
        })); });
      };
      fireEvent.click(screen.getByRole('button', { name: 'Move Torch light' }));
      place();
      expect(protocolMock.moveSprite).toHaveBeenCalledExactlyOnceWith('torch_1', 11, 22, 'table-1');
      fireEvent.click(screen.getByRole('button', { name: 'Move Torch light' }));
      act(() => useGameStore.setState({ sprites: [] }));
      place();
      expect(protocolMock.moveSprite).toHaveBeenCalledOnce();
      expect(protocolMock.createSprite).not.toHaveBeenCalled();
    });

    it('calls protocol.createSprite when lightPlaced event fires', () => {
      const invalidated = vi.fn();
      window.addEventListener('table-preview-invalidated', invalidated, { once: true });
      render(<LightingPanel />);
      fireEvent.click(screen.getByRole('button', { name: /torch/i }));
      window.dispatchEvent(new CustomEvent('lightPlaced', {
        detail: {
          tableId: 'table-1', x: 300, y: 400,
        },
      }));
      expect(protocolMock.createSprite).toHaveBeenCalledOnce();
      const arg = protocolMock.createSprite.mock.calls[0][0];
      expect(arg.sprite_id).toBe(useGameStore.getState().sprites[0].id);
      expect(arg.layer).toBe('light');
      expect(arg.texture_path).toBe('__LIGHT__');
      expect(arg.x).toBe(300);
      expect(invalidated).toHaveBeenCalledOnce();
    });
  });

  describe('ambient lighting', () => {
    it('renders ambient slider', () => {
      render(<LightingPanel />);
      expect(screen.getByRole('slider', { name: /ambient/i })).toBeInTheDocument();
    });
  });
});

