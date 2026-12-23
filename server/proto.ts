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

const MAX_POINTS = 8192; // 4096 points per stroke, plenty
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
  for (const n of o.p) {
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > CANVAS_H || n > CANVAS_W) {
      return null;
    }
  }
  return { id: o.id, u: o.u, c: o.c, w: o.w, p: o.p as number[] };
}

export type RelayEvent =
  | { t: 'stroke'; s: string; d: Stroke }
  | { t: 'clear'; s: string };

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
  return null;
}
