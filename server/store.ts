/**
 * Per-session board state, kept by the relay. The broker stream is the single
 * write path: strokes are stored on the DELIVER leg (relay.ts), never on the
 * browser-publish leg — so what the store holds is what every peer relay in a
 * mesh would converge on.
 */
import type { Stroke } from './proto.js';

export const MAX_STROKES = 5000;

interface Room<M> {
  strokes: Stroke[];
  members: Set<M>;
}

export class SessionStore<M> {
  private rooms = new Map<string, Room<M>>();
  /** member → its current session (one room per member, O(1) lookup). */
  private memberships = new Map<M, string>();

  private room(s: string): Room<M> {
    let r = this.rooms.get(s);
    if (!r) {
      r = { strokes: [], members: new Set() };
      this.rooms.set(s, r);
    }
    return r;
  }

  private maybePrune(s: string): void {
    const r = this.rooms.get(s);
    if (r && r.members.size === 0 && r.strokes.length === 0) {
      this.rooms.delete(s);
    }
  }

  /** Registers a member (moving it out of any previous room); returns the
   * board snapshot (a copy — the caller's JSON serialization can't mutate it). */
  join(s: string, m: M): Stroke[] {
    const prev = this.memberships.get(m);
    if (prev !== undefined && prev !== s) {
      this.rooms.get(prev)?.members.delete(m);
      this.maybePrune(prev);
    }
    this.memberships.set(m, s);
    const r = this.room(s);
    r.members.add(m);
    return [...r.strokes];
  }

  /** Removes a member; returns the session it was in (null if unknown). */
  leave(m: M): string | null {
    const s = this.memberships.get(m) ?? null;
    if (s === null) return null;
    this.memberships.delete(m);
    this.rooms.get(s)?.members.delete(m);
    this.maybePrune(s);
    return s;
  }

  sessionOf(m: M): string | null {
    return this.memberships.get(m) ?? null;
  }

  members(s: string): Iterable<M> {
    return this.rooms.get(s)?.members ?? [];
  }

  count(s: string): number {
    return this.rooms.get(s)?.members.size ?? 0;
  }

  /** Inserts a stroke or replaces an earlier live-progress update with the
   * same id (in place, so draw order is preserved and ids never duplicate). */
  addStroke(s: string, d: Stroke): void {
    const r = this.room(s);
    for (let i = r.strokes.length - 1; i >= 0; i--) {
      if (r.strokes[i]!.id === d.id) {
        r.strokes[i] = d;
        return;
      }
    }
    r.strokes.push(d);
    if (r.strokes.length > MAX_STROKES) {
      r.strokes.splice(0, r.strokes.length - MAX_STROKES); // drop the oldest
    }
  }

  clear(s: string): void {
    const r = this.rooms.get(s);
    if (r) r.strokes = [];
  }
}
