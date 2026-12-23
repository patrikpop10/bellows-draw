import { describe, expect, it } from 'vitest';
import { isSession, validateCursor, validateRelayEvent, validateStroke } from '../server/proto.js';

describe('session ids (subject-safe tokens)', () => {
  it('accepts lowercase alphanumerics and hyphens', () => {
    expect(isSession('e2e')).toBe(true);
    expect(isSession('team-whiteboard')).toBe(true);
    expect(isSession('a')).toBe(true);
  });

  it('rejects wildcard/separator bytes and other mischief', () => {
    expect(isSession('has.dot')).toBe(false); // dots would create extra subject tokens
    expect(isSession('star*')).toBe(false);
    expect(isSession('gt>')).toBe(false);
    expect(isSession('../etc')).toBe(false);
    expect(isSession('UPPER')).toBe(false);
    expect(isSession('')).toBe(false);
    expect(isSession('-lead')).toBe(false);
    expect(isSession('x'.repeat(33))).toBe(false);
  });
});

describe('stroke validation (loud rejection at the door)', () => {
  const good = {
    id: 'u1:abc:1',
    u: 'u1',
    c: '#ff0055',
    w: 4,
    p: [10, 20, 30, 40, 50, 60],
  };

  it('accepts a well-formed stroke across the full 1600×1000 board', () => {
    expect(validateStroke(good)).toEqual(good);
    expect(validateStroke({ ...good, p: [1200, 50, 1599, 999] })).not.toBeNull();
    expect(validateStroke({ ...good, p: [0, 0, 1600, 1000] })).not.toBeNull();
    expect(validateStroke({ ...good, p: [1500, 10] })).not.toBeNull(); // single dot on the right
  });

  it('checks x against canvas width and y against canvas height', () => {
    expect(validateStroke({ ...good, p: [1601, 10] })).toBeNull(); // x too wide
    expect(validateStroke({ ...good, p: [10, 1001] })).toBeNull(); // y too tall (y ≤ 1000 < 1600)
    expect(validateStroke({ ...good, p: [10, 20, -1, 30] })).toBeNull(); // negative x
    expect(validateStroke({ ...good, p: [10, 20, 30, -1] })).toBeNull(); // negative y
  });

  it('rejects malformed strokes', () => {
    expect(validateStroke(null)).toBeNull();
    expect(validateStroke({ ...good, c: 'red' })).toBeNull(); // not hex
    expect(validateStroke({ ...good, w: 0 })).toBeNull();
    expect(validateStroke({ ...good, w: 1.5 })).toBeNull();
    expect(validateStroke({ ...good, w: 65 })).toBeNull();
    expect(validateStroke({ ...good, p: [10] })).toBeNull(); // odd length
    expect(validateStroke({ ...good, p: [] })).toBeNull();
    expect(validateStroke({ ...good, p: [10, 2000, 9999, 20] })).toBeNull(); // off-board
    expect(validateStroke({ ...good, p: [10, 'x', 30, 40] })).toBeNull();
    expect(validateStroke({ ...good, id: '' })).toBeNull();
    expect(validateStroke({ ...good, id: 'id with spaces' })).toBeNull();
  });

  it('caps stroke size before anything allocates for it', () => {
    const big = { ...good, p: Array.from({ length: 8194 }, (_, i) => i % 1600) };
    expect(validateStroke(big)).toBeNull();
  });
});

describe('relay events (the only shapes that ride BWP)', () => {
  it('accepts stroke + clear, rejects everything else', () => {
    expect(validateRelayEvent({ t: 'clear', s: 'e2e' })).toEqual({ t: 'clear', s: 'e2e' });
    expect(
      validateRelayEvent({ t: 'stroke', s: 'e2e', d: { id: 'i', u: 'u', c: '#112233', w: 2, p: [1, 2] } }),
    ).toMatchObject({ t: 'stroke' });
    expect(validateRelayEvent({ t: 'clear', s: 'BAD' })).toBeNull();
    expect(validateRelayEvent({ t: 'undo', s: 'e2e' })).toBeNull();
    expect(validateRelayEvent({ t: 'stroke', s: 'e2e', d: { nope: true } })).toBeNull();
  });

  it('accepts a named cursor on the board and rides relay events', () => {
    const cur = { id: 'tab123', n: 'Patrik', x: 1234.5, y: 42, c: '#e11d48' };
    expect(validateCursor(cur)).toEqual(cur);
    expect(validateCursor({ ...cur, n: '  Ana  ' })?.n).toBe('Ana');
    expect(validateRelayEvent({ t: 'cursor', s: 'e2e', d: cur })).toEqual({
      t: 'cursor', s: 'e2e', d: cur,
    });
  });

  it('rejects malformed cursors', () => {
    const cur = { id: 'tab123', n: 'Patrik', x: 100, y: 50, c: '#e11d48' };
    expect(validateCursor({ ...cur, n: '' })).toBeNull();
    expect(validateCursor({ ...cur, n: '   ' })).toBeNull();
    expect(validateCursor({ ...cur, n: 'x'.repeat(25) })).toBeNull();
    expect(validateCursor({ ...cur, n: 'bad\nname' })).toBeNull();
    expect(validateCursor({ ...cur, x: 1601 })).toBeNull();
    expect(validateCursor({ ...cur, y: -1 })).toBeNull();
    expect(validateCursor({ ...cur, x: NaN })).toBeNull();
    expect(validateCursor({ ...cur, c: 'blue' })).toBeNull();
    expect(validateCursor({ ...cur, id: '' })).toBeNull();
    expect(validateRelayEvent({ t: 'cursor', s: 'BAD', d: cur })).toBeNull();
  });
});
