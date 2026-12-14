import { useGameStore } from '@/store';
import { emitWasmEvent } from '@lib/wasm/wasmEvents';
import '@testing-library/jest-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WallConfigModal } from '../WallConfigModal';

const mockAddWall = vi.fn();
const mockProtocol = { createWall: vi.fn() };

vi.mock('@lib/api', () => ({
  useProtocol: vi.fn(() => ({ protocol: mockProtocol })),
}));

function dispatchWallDrawn(x1 = 0, y1 = 0, x2 = 100, y2 = 100, tableId = 'table-1') {
  act(() => {
    emitWasmEvent('wallDrawn', { tableId, x1, y1, x2, y2 });
  });
}

describe('WallConfigModal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useGameStore.setState({ activeTableId: 'table-1', addWall: mockAddWall });
  });

  it('renders nothing before wallDrawn event', () => {
    const { container } = render(<WallConfigModal />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows modal after wallDrawn event', () => {
    render(<WallConfigModal />);
    dispatchWallDrawn();
    expect(screen.getByRole('dialog', { name: 'New Wall Segment' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Blocking side' })).toHaveValue('both');
  });

  it('Cancel button closes the modal', () => {
    render(<WallConfigModal />);
    dispatchWallDrawn();
    fireEvent.click(screen.getByText('Cancel'));
    expect(screen.queryByText('New Wall Segment')).not.toBeInTheDocument();
  });

  it('Escape closes the modal', () => {
    render(<WallConfigModal />);
    dispatchWallDrawn();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByText('New Wall Segment')).not.toBeInTheDocument();
  });

  it('shows wall type selector with Normal default', () => {
    render(<WallConfigModal />);
    dispatchWallDrawn();
    const select = screen.getByDisplayValue('Normal');
    expect(select).toBeInTheDocument();
  });

  it('applies the wall type preset and accepts explicit blocking overrides', () => {
    render(<WallConfigModal />);
    dispatchWallDrawn();
    const typeSelect = screen.getByDisplayValue('Normal');
    fireEvent.change(typeSelect, { target: { value: 'window' } });
    expect(screen.getByDisplayValue('Window')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'movement' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'light' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'sight' })).not.toBeChecked();
    fireEvent.click(screen.getByRole('checkbox', { name: 'light' }));
    fireEvent.click(screen.getByRole('button', { name: 'Place Wall' }));
    expect(mockProtocol.createWall).toHaveBeenCalledWith(expect.objectContaining({
      wall_type: 'window', blocks_movement: true, blocks_light: true, blocks_sight: false, blocks_sound: false,
    }));
  });

  it('shows Blocks checkboxes', () => {
    render(<WallConfigModal />);
    dispatchWallDrawn();
    expect(screen.getByText(/movement/)).toBeInTheDocument();
    expect(screen.getByText(/light/)).toBeInTheDocument();
    expect(screen.getByText(/sight/)).toBeInTheDocument();
    expect(screen.getByText(/sound/)).toBeInTheDocument();
  });

  it('toggles Is door checkbox', () => {
    render(<WallConfigModal />);
    dispatchWallDrawn();
    const doorCheckbox = screen.getByRole('checkbox', { name: /Is door/ });
    expect(doorCheckbox).not.toBeChecked();
    fireEvent.click(doorCheckbox);
    expect(doorCheckbox).toBeChecked();
    // Door state select should appear
    expect(screen.getByText(/Door state/)).toBeInTheDocument();
  });

  it('Place Wall sends only mutable wall fields and waits for server identity', () => {
    render(<WallConfigModal />);
    dispatchWallDrawn(10, 20, 30, 40);
    fireEvent.click(screen.getByText('Place Wall'));
    expect(mockAddWall).not.toHaveBeenCalled();
    expect(mockProtocol.createWall).toHaveBeenCalledWith(
      expect.objectContaining({ x1: 10, y1: 20, x2: 30, y2: 40, direction: 'both' })
    );
    expect(mockProtocol.createWall).not.toHaveBeenCalledWith(
      expect.objectContaining({ wall_id: expect.anything(), table_id: expect.anything() })
    );
  });

  it('sends the chosen blocking side with the original endpoint order', () => {
    render(<WallConfigModal />);
    dispatchWallDrawn(90, 10, 5, 40);
    fireEvent.change(screen.getByRole('combobox', { name: 'Blocking side' }), { target: { value: 'left' } });
    fireEvent.click(screen.getByRole('button', { name: 'Place Wall' }));
    expect(mockProtocol.createWall).toHaveBeenCalledWith(expect.objectContaining({
      x1: 90, y1: 10, x2: 5, y2: 40, direction: 'left',
    }));
  });

  it('ignores a render event without a matching active table', () => {
    useGameStore.setState({ activeTableId: null });
    render(<WallConfigModal />);
    dispatchWallDrawn();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(mockProtocol.createWall).not.toHaveBeenCalled();
  });

  it('discards a placement when switching tables, even if the original table reopens', () => {
    render(<WallConfigModal />);
    dispatchWallDrawn();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    act(() => useGameStore.setState({ activeTableId: 'table-2' }));
    dispatchWallDrawn();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    act(() => useGameStore.setState({ activeTableId: 'table-1' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(mockProtocol.createWall).not.toHaveBeenCalled();
  });
});
