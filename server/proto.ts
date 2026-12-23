/**
 * Message validation for bellows-draw. Everything crossing the relay is
 * validated here — loud rejection, never silent interpretation. Sessions map
 * 1:1 to Bellows subjects (`draw.<session>.events`), so the session id IS part
 * of a wire subject and is constrained to safe tokens.
 */

export interface Stroke {
  /** Unique per stroke: `<userId>:<counter>` — clients dedupe their own echoes by id. */
  id: string;
  /** Sender user id (opaque, client-generated). */
  u: string;
  /** CSS hex color; the eraser is the board background color. */
  c: string;
  /** Stroke width in logical px, 1..64. */
  w: number;
  /** Flat points [x0,y0,x1,y1,…] in logical canvas coordinates (1600×1000 board). */
  p: number[];
}

/** Subject-safe token: a Bellows subject is byte-wise arbitrary, but this
 * sample keeps sessions to lowercase alphanumerics + hyphen — no wildcard
 * bytes, no dots, bounded length. */
export const SESSION_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

const COLOR_RE = /^#[0-9a-f]{6}$/i;
const ID_RE = /^[\w:-]{1,64}$/;

export const MAX_POINTS = 8192; // 4096 points (8192 coordinates) per stroke, plenty
const CANVAS_W = 1600;
const CANVAS_H = 1000;

export function isSession(v: unknown): v is string {
  return typeof v === 'string' && SESSION_RE.test(v);
}

export function validateStroke(v: unknown): Stroke | null {
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.id !== 'string' || !ID_RE.test(o.id)) return null;
  if (typeof o.u !== 'string' || !ID_RE.test(o.u)) return null;
  if (typeof o.c !== 'string' || !COLOR_RE.test(o.c)) return null;
  if (typeof o.w !== 'number' || !Number.isInteger(o.w) || o.w < 1 || o.w > 64) return null;
  if (!Array.isArray(o.p)) return null;
  if (o.p.length < 2 || o.p.length > MAX_POINTS || o.p.length % 2 !== 0) return null;
  for (let i = 0; i < o.p.length; i += 2) {
    const x = o.p[i];
    const y = o.p[i + 1];
    if (
      typeof x !== 'number' || !Number.isInteger(x) || x < 0 || x > CANVAS_W ||
      typeof y !== 'number' || !Number.isInteger(y) || y < 0 || y > CANVAS_H
    ) {
      return null;
    }
  }
  return { id: o.id, u: o.u, c: o.c, w: o.w, p: o.p as number[] };
}

/** Ephemeral pointer position + display label (never stored in snapshots). */
export interface PeerCursor {
  /** Per-tab pointer id (distinct even for two tabs of the same browser). */
  id: string;
  /** Display name shown on the pointer tag, 1..24 characters. */
  n: string;
  /** Logical canvas coordinates. */
  x: number;
  y: number;
  /** CSS hex color for the pointer arrow + tag. */
  c: string;
}

export const MAX_NAME_LENGTH = 24;

export function validateCursor(v: unknown): PeerCursor | null {
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.id !== 'string' || !ID_RE.test(o.id)) return null;
  if (typeof o.n !== 'string') return null;
  const name = o.n.trim();
  if (name.length < 1 || name.length > MAX_NAME_LENGTH || /[\u0000-\u001f\u007f]/.test(name)) {
    return null;
  }
  if (typeof o.c !== 'string' || !COLOR_RE.test(o.c)) return null;
  if (typeof o.x !== 'number' || !Number.isFinite(o.x) || o.x < 0 || o.x > CANVAS_W) return null;
  if (typeof o.y !== 'number' || !Number.isFinite(o.y) || o.y < 0 || o.y > CANVAS_H) return null;
  return { id: o.id, n: name, x: o.x, y: o.y, c: o.c };
}

export type RelayEvent =
  | { t: 'stroke'; s: string; d: Stroke }
  | { t: 'clear'; s: string }
  | { t: 'cursor'; s: string; d: PeerCursor };

/** What the relay is willing to publish to the broker — the only shapes that
 * ride BWP, so every peer relay (and every peer session member) can trust it. */
export function validateRelayEvent(v: unknown): RelayEvent | null {
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  if (!isSession(o.s)) return null;
  if (o.t === 'clear') return { t: 'clear', s: o.s };
  if (o.t === 'stroke') {
    const d = validateStroke(o.d);
    return d ? { t: 'stroke', s: o.s, d } : null;
  }
  if (o.t === 'cursor') {
    const d = validateCursor(o.d);
    return d ? { t: 'cursor', s: o.s, d } : null;
  }
  return null;
}
