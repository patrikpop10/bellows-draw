import { describe, expect, it } from 'vitest';
import { SessionStore } from '../server/store.js';
import { MAX_STROKES } from '../server/store.js';
import type { Stroke } from '../server/proto.js';

const stroke = (i: number): Stroke => ({
  id: `s${i}`,
  u: 'u1',
  c: '#112233',
  w: 2,
  p: [i, i],
});

describe('SessionStore', () => {
  it('join is empty, addStroke grows, snapshot is a copy', () => {
    const st = new SessionStore<string>();
    expect(st.join('a', 'm1')).toEqual([]);
    st.addStroke('a', stroke(1));
    st.addStroke('a', stroke(2));
    const snap = st.join('a', 'm2');
    expect(snap.map((s) => s.id)).toEqual(['s1', 's2']);
    snap.push(stroke(99)); // mutating the snapshot must not touch the room
    expect(st.join('a', 'm3').length).toBe(2);
  });

  it('upserts live stroke updates by id in place, keeping draw order', () => {
    const st = new SessionStore<string>();
    st.addStroke('a', stroke(1)); // p: [1, 1]
    st.addStroke('a', stroke(2)); // p: [2, 2]
    st.addStroke('a', { ...stroke(1), p: [1, 1, 10, 10, 20, 20] });
    st.addStroke('a', { ...stroke(2), p: [2, 2, 30, 30] });
    const snap = st.join('a', 'm1');
    expect(snap.map((s) => s.id)).toEqual(['s1', 's2']);
    expect(snap[0]!.p).toEqual([1, 1, 10, 10, 20, 20]);
    expect(snap[1]!.p).toEqual([2, 2, 30, 30]);
  });

  it('caps strokes by dropping the oldest', () => {
    const st = new SessionStore<string>();
    st.join('a', 'm1');
    for (let i = 0; i < MAX_STROKES + 5; i++) st.addStroke('a', stroke(i));
    const snap = st.join('a', 'm2');
    expect(snap.length).toBe(MAX_STROKES);
    expect(snap[0]!.id).toBe(`s${5}`); // the first five were dropped
  });

  it('presence counts and close-path leave finds the session', () => {
    const st = new SessionStore<string>();
    st.join('a', 'm1');
    st.join('a', 'm2');
    st.join('b', 'm3');
    expect(st.count('a')).toBe(2);
    expect(st.sessionOf('m3')).toBe('b');
    expect(st.leave('m2')).toBe('a');
    expect(st.count('a')).toBe(1);
    expect(st.leave('m2')).toBeNull();
  });

  it('re-joining another session moves the member instead of duplicating it', () => {
    const st = new SessionStore<string>();
    st.join('a', 'm1');
    st.join('b', 'm1');
    expect(st.sessionOf('m1')).toBe('b');
    expect(st.count('a')).toBe(0);
    expect(st.count('b')).toBe(1);
    expect(st.leave('m1')).toBe('b');
    expect(st.sessionOf('m1')).toBeNull();
    expect(st.count('b')).toBe(0);
  });

  it('clear empties a single session only', () => {
    const st = new SessionStore<string>();
    st.join('a', 'm1');
    st.join('b', 'm2');
    st.addStroke('a', stroke(1));
    st.addStroke('b', stroke(2));
    st.clear('a');
    expect(st.join('a', 'm3')).toEqual([]);
    expect(st.join('b', 'm4').length).toBe(1);
  });
});
