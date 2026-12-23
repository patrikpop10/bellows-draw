/** Shared stroke model — matches server/proto.ts exactly; the relay
 * validates on ingress, the browser treats validated strokes as trusted. */

export interface Stroke {
  id: string;
  u: string;
  c: string;
  w: number;
  p: number[]; // flat [x0,y0,x1,y1,…]
}

/** Another participant's live pointer + display name. */
export interface PeerCursor {
  id: string;
  n: string;
  x: number;
  y: number;
  c: string;
}

/** Logical board size — same for every peer; CSS scales the canvas to fit. */
export const CANVAS_W = 1600;
export const CANVAS_H = 1000;
/** Board background = eraser color. */
export const BOARD_BG = '#ffffff';
/** Coordinate cap in `p` — keep in sync with MAX_POINTS in server/proto.ts. */
export const MAX_COORDS = 8192;

let counter = 0;
export function newStrokeId(user: string): string {
  counter += 1;
  return `${user}:${Date.now().toString(36)}:${counter}`;
}

export function newUserId(): string {
  const b = crypto.getRandomValues(new Uint8Array(4));
  return Array.from(b, (x) => (x % 36).toString(36)).join('');
}

export function newSessionId(): string {
  const b = crypto.getRandomValues(new Uint8Array(4));
  return Array.from(b, (x) => (x % 36).toString(36)).join('');
}

/** Quadratic-midpoint smoothing: the drawn curve never passes through the raw
 * points, it rounds the corners — free smoothing, one pass, no state. */
export function drawStroke(ctx: CanvasRenderingContext2D, s: Stroke): void {
  const p = s.p;
  if (p.length < 2) return; // relay validation guarantees ≥2; belt and suspenders
  ctx.strokeStyle = s.c;
  ctx.fillStyle = s.c;
  ctx.lineWidth = s.w;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  const x0 = p[0]!;
  const y0 = p[1]!;

  if (p.length === 2) {
    ctx.beginPath();
    ctx.arc(x0, y0, s.w / 2, 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  ctx.beginPath();
  ctx.moveTo(x0, y0);
  for (let i = 2; i < p.length - 2; i += 2) {
    const x1 = p[i]!;
    const y1 = p[i + 1]!;
    const x2 = p[i + 2]!;
    const y2 = p[i + 3]!;
    ctx.quadraticCurveTo(x1, y1, (x1 + x2) / 2, (y1 + y2) / 2);
  }
  ctx.lineTo(p[p.length - 2]!, p[p.length - 1]!);
  ctx.stroke();
}
