import { describe, expect, it } from 'vitest';
import { isSession, validateRelayEvent, validateStroke } from '../server/proto.js';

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

  it('accepts a well-formed stroke', () => {
    expect(validateStroke(good)).toEqual(good);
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
});
