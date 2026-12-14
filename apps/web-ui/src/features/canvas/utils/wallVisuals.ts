import type { WallData } from '@/store';

export const WALL_DIRECTION_LABELS: Record<WallData['direction'], string> = {
  both: 'Both sides',
  left: 'From left',
  right: 'From right',
};

/** Point the overlay chevron toward the blocking side in canvas coordinates. */
export function drawBlockedSide(
  ctx: CanvasRenderingContext2D, x1: number, y1: number, x2: number, y2: number,
  direction: WallData['direction'],
): void {
  if (direction === 'both') return;
  const length = Math.hypot(x2 - x1, y2 - y1);
  if (length === 0) return;
  const dx = (x2 - x1) / length;
  const dy = (y2 - y1) / length;
  const mx = (x1 + x2) / 2;
  const my = (y1 + y2) / 2;
  const side = direction === 'left' ? -1 : 1;
  ctx.beginPath();
  ctx.moveTo(mx - dx * 5, my - dy * 5);
  ctx.lineTo(mx - dy * side * 9, my + dx * side * 9);
  ctx.lineTo(mx + dx * 5, my + dy * 5);
  ctx.stroke();
}

// Returns base line width for a wall type (not including hover boost)
export function wallLineWidth(wall: WallData | undefined): number {
  if (!wall) return 2;
  if (wall.is_door || wall.wall_type === 'normal') return 3;
  if (wall.wall_type === 'terrain' || wall.wall_type === 'ethereal') return 2;
  return 1; // invisible, window
}

// Returns Canvas2D setLineDash pattern for a wall type
export function wallLineDash(wall: WallData | undefined): number[] {
  if (!wall) return [];
  if (wall.wall_type === 'ethereal') return [6, 4];
  if (wall.wall_type === 'invisible') return [3, 8];
  return [];
}

// Returns CSS color for door state indicator
export function doorIndicatorColor(doorState: WallData['door_state']): string {
  if (doorState === 'open') return '#4ade80';
  if (doorState === 'locked') return '#f87171';
  return '#fb923c'; // closed
}

// Draws a small arc at the wall midpoint to indicate a door
export function drawDoorArc(
  ctx: CanvasRenderingContext2D,
  sx1: number, sy1: number,
  sx2: number, sy2: number,
  doorState: WallData['door_state'],
): void {
  const mx = (sx1 + sx2) / 2;
  const my = (sy1 + sy2) / 2;
  const wallAngle = Math.atan2(sy2 - sy1, sx2 - sx1);
  ctx.save();
  ctx.translate(mx, my);
  ctx.rotate(wallAngle);
  ctx.beginPath();
  ctx.arc(0, 0, 6, -Math.PI / 2, Math.PI / 2);
  ctx.strokeStyle = doorIndicatorColor(doorState);
  ctx.lineWidth = 2;
  ctx.setLineDash([]);
  ctx.stroke();
  ctx.restore();
}
