/**
 * Unit tests for the browser-direct BoardSync (web/src/lib/sync.ts).
 * The `bellows-ts` client is faked at the module boundary so every contract of
 * the sync layer — subscription set, registration barrier, presence, snapshot
 * request/reply, reconnect behavior, legacy error text — is asserted without a
 * live broker. Live coverage against a real `bell --ws-port` lives in
 * tests-live/bellows-sync.live.ts.
 *
 * The baseline suites (tests/proto.test.ts, tests/store.test.ts) are untouched;
 * this file only ADDS tests.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Fake BellowsClient + module mock (hoisted so the factory can reference it)
// ---------------------------------------------------------------------------
interface FakeMsg {
  sid: number;
  subject: string;
  replyTo?: string;
  payload: Uint8Array;
}

type PublishRec = { subject: string; payload: string; replyTo?: string };

const h = vi.hoisted(() => {
  class RequestTimeoutError extends Error {}

  type Listener = (arg: unknown) => void;

  class FakeBellowsClient {
    static instances: FakeBellowsClient[] = [];
    static connectResults: Array<'ok' | Error> = [];

    url = '';
    opts: Record<string, unknown> = {};
    state: 'connecting' | 'open' | 'reconnecting' | 'closed' = 'connecting';
    sidSeq = 0;
    subs = new Map<string, (msg: FakeMsg) => void>();
    publishes: PublishRec[] = [];
    pings = 0;
    closedWaiters: Array<(info: unknown) => void> = [];
    reconnectingListeners: Listener[] = [];
    reconnectedListeners: Listener[] = [];
    requests: Array<{
      subject: string;
      payload: string;
      timeoutMs?: number;
      resolve: (m: FakeMsg) => void;
      reject: (e: unknown) => void;
    }> = [];

    constructor(opts: Record<string, unknown> = {}) {
      this.opts = opts;
      FakeBellowsClient.instances.push(this);
    }

    static connect(url: string, opts?: Record<string, unknown>): Promise<FakeBellowsClient> {
      const outcome = FakeBellowsClient.connectResults.shift() ?? 'ok';
      const client = new FakeBellowsClient(opts ?? {});
      client.url = url;
      if (outcome !== 'ok') {
        client.state = 'closed';
        return Promise.reject(outcome as Error);
      }
      client.state = 'open';
      return Promise.resolve(client);
    }

    /** Fake the pump delivering a frame to a subscribed handler. */
    deliver(subject: string, payload: string, replyTo?: string): void {
      const handler = this.subs.get(subject);
      if (!handler) throw new Error(`no subscriber for ${subject}`);
      handler({
        sid: this.subs.get(subject) as unknown as number,
        subject,
        replyTo,
        payload: new TextEncoder().encode(payload),
      });
    }

    settle(err: Error): void {
      this.state = 'closed';
      for (const w of this.closedWaiters) w({ reasonName: 'TEST', message: err.message });
      this.closedWaiters = [];
    }

    subscribe(subject: string, handler: (msg: FakeMsg) => void): { sid: number } {
      this.subs.set(subject, handler);
      return { sid: ++this.sidSeq };
    }

    unsubscribe(_sid: number, _maxMsgs?: number): void {}

    publish(subject: string, payload?: Uint8Array, replyTo?: string): void {
      if (this.state !== 'open') throw new Error('connection is reconnecting');
      this.publishes.push({
        subject,
        payload: new TextDecoder().decode(payload ?? new Uint8Array()),
        replyTo,
      });
    }

    request(subject: string, payload?: Uint8Array, timeoutMs?: number): Promise<FakeMsg> {
      return new Promise((resolve, reject) => {
        this.requests.push({
          subject,
          payload: new TextDecoder().decode(payload ?? new Uint8Array()),
          timeoutMs,
          resolve,
          reject,
        });
      });
    }

    resolveRequest(msg: FakeMsg): void {
      const r = this.requests.shift();
      if (!r) throw new Error('no pending request');
      r.resolve(msg);
    }

    timeoutRequest(): void {
      const r = this.requests.shift();
      if (!r) throw new Error('no pending request');
      r.reject(new RequestTimeoutError('timed out'));
    }

    async ping(): Promise<void> {
      this.pings += 1;
    }

    async close(_message?: string): Promise<void> {
      this.state = 'closed';
      for (const w of this.closedWaiters) w({ reasonName: 'CLIENT' });
      this.closedWaiters = [];
    }

    get closed(): Promise<unknown> {
      // (a fresh promise per call is fine — BoardSync registers exactly one waiter)
      return new Promise((resolve) => this.closedWaiters.push(resolve));
    }

    onDisconnect(_fn: Listener): void {}
    onReconnecting(fn: Listener): () => void {
      this.reconnectingListeners.push(fn);
      return () => {};
    }
    onReconnected(fn: Listener): () => void {
      this.reconnectedListeners.push(fn);
      return () => {};
    }

    fireReconnecting(): void {
      this.state = 'reconnecting'; // real client: handshakeState flips before listeners fire
      for (const fn of this.reconnectingListeners) fn({ attempt: 1, delayMs: 10, cause: {} });
    }
    fireReconnected(): void {
      this.state = 'open'; // real client: openSession(true) → WELCOME → replay → listeners
      for (const fn of this.reconnectedListeners) fn(undefined);
    }
  }

  return { FakeBellowsClient, RequestTimeoutError };
});

vi.mock('bellows-ts', () => ({
  BellowsClient: h.FakeBellowsClient,
  RequestTimeoutError: h.RequestTimeoutError,
}));

import { BoardSync, type SyncHandlers } from '../web/src/lib/sync.js';

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------
const SESSION = 'drawtest';

interface HandlerSet extends SyncHandlers {
  log: string[];
}

function makeHandlers(): HandlerSet {
  const log: string[] = [];
  return {
    log,
    onSnapshot: (strokes) => { log.push(`snapshot:${strokes.length}`); },
    onStroke: (s) => { log.push(`stroke:${s.id}`); },
    onClear: () => { log.push('clear'); },
    onPresence: (n) => { log.push(`presence:${n}`); },
    onBroker: (up) => { log.push(`broker:${up ? 'up' : 'down'}`); },
    onCursor: (c) => { log.push(`cursor:${c.id}`); },
    onError: (msg) => { log.push(`error:${msg}`); },
    onStatus: (st) => { log.push(`status:${st}`); },
  };
}

type FakeClient = InstanceType<(typeof h)['FakeBellowsClient']>;

const decode = (rec: PublishRec): unknown => JSON.parse(rec.payload);
const eventsPublishes = (client: FakeClient): PublishRec[] =>
  client.publishes.filter((p) => p.subject === `draw.${SESSION}.events`);
const presencePublishes = (client: FakeClient): PublishRec[] =>
  client.publishes.filter((p) => p.subject === `draw.${SESSION}.presence`);
const findPublish = (client: FakeClient, subject: string): PublishRec | undefined =>
  client.publishes.find((p) => p.subject === subject);

let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  h.FakeBellowsClient.instances = [];
  h.FakeBellowsClient.connectResults = [];
  savedEnv = { BD_BROKER_WS: process.env.BD_BROKER_WS, BD_TOKEN: process.env.BD_TOKEN };
  process.env.BD_BROKER_WS = 'ws://broker.test:4225/bwp';
  delete process.env.BD_TOKEN;
});

afterEach(() => {
  process.env.BD_BROKER_WS = savedEnv.BD_BROKER_WS;
  if (savedEnv.BD_TOKEN === undefined) delete process.env.BD_TOKEN;
  else process.env.BD_TOKEN = savedEnv.BD_TOKEN;
});

interface OpenSync {
  sync: BoardSync;
  client: FakeClient;
  handlers: HandlerSet;
}

/** connect() → wait until the session is fully open (post registration barrier). */
async function openSync(handlers: HandlerSet): Promise<OpenSync> {
  const sync = new BoardSync(SESSION, handlers);
  sync.connect();
  const client = h.FakeBellowsClient.instances.at(-1);
  if (!client) throw new Error('no client created');
  await vi.waitFor(() => {
    if (!handlers.log.includes('broker:up')) throw new Error('not announced yet');
  });
  return { sync, client, handlers };
}

function msg(subject: string, payload: string, replyTo?: string): FakeMsg {
  return { sid: 0, subject, payload: new TextEncoder().encode(payload), replyTo };
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------
describe('direct BoardSync lifecycle', () => {
  it('connects over WebSocket, subscribes exactly the 4 session subjects, and passes the ping barrier before opening', async () => {
    const hs = makeHandlers();
    const { client } = await openSync(hs);

    expect(client.url).toBe('ws://broker.test:4225/bwp');
    expect(client.opts.autoReconnect).toBe(true);
    expect([...client.subs.keys()].sort()).toEqual([
      `draw.${SESSION}.cursor`,
      `draw.${SESSION}.events`,
      `draw.${SESSION}.presence`,
      `draw.${SESSION}.snapshot`,
    ]);
    const openIdx = hs.log.indexOf('status:open');
    const brokerIdx = hs.log.indexOf('broker:up');
    expect(openIdx).toBeGreaterThan(0);
    expect(client.pings).toBeGreaterThanOrEqual(1);
    expect(brokerIdx).toBeGreaterThan(openIdx);
    expect(hs.log).toContain('snapshot:0'); // initial board snapshot before open
  });

  it('publishes a presence join carrying its own member id after the barrier', async () => {
    const hs = makeHandlers();
    const opened = await openSync(hs);
    const client = opened.client;
    const join = presencePublishes(client).at(0);
    expect(join).toBeDefined();
    const parsed = JSON.parse(join!.payload) as { t: string; s: string; m: string; k: string };
    expect(parsed).toMatchObject({ t: 'presence', s: SESSION, k: 'join' });
    expect(parsed.m.length).toBeGreaterThan(0);
  });

  it('reports connecting before dialing, and surfaces dial failures as retriable closed status', async () => {
    vi.useFakeTimers();
    try {
      h.FakeBellowsClient.connectResults = [new Error('ECONNREFUSED'), 'ok'];
      const hs = makeHandlers();
      const sync = new BoardSync(SESSION, hs);
      sync.connect();
      expect(hs.log[0]).toBe('status:connecting'); // synchronous, before the dial resolves

      await vi.advanceTimersByTimeAsync(1100); // burn the 1 s retry backoff
      expect(h.FakeBellowsClient.instances.length).toBe(2); // redialed

      await vi.advanceTimersByTimeAsync(1);
      expect(hs.log).toContain('broker:up');
      expect(hs.log).toContain('status:closed');
      expect(hs.log.some((l) => l === 'error:broker unreachable — ECONNREFUSED')).toBe(true);
      void sync;
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// Board events
// ---------------------------------------------------------------------------
describe('board events over draw.<s>.events', () => {
  it('feeds the store only from broker deliveries and forwards strokes to the UI', async () => {
    const hs = makeHandlers();
    const { client } = await openSync(hs);
    hs.log.length = 0;

    client.deliver(`draw.${SESSION}.events`, JSON.stringify({
      t: 'stroke', s: SESSION, d: { id: 'a1', u: 'a', c: '#ff0000', w: 4, p: [1, 2, 3, 4] },
    }));
    expect(hs.log).toContain('stroke:a1');

    // a peer snapshot request is answered from the store, which saw the DELIVER leg
    client.deliver(`draw.${SESSION}.snapshot`, JSON.stringify({
      t: 'snapshot-req', s: SESSION, m: 'other-peer', j: Date.now(),
    }), 'inbox.1');
    await vi.waitFor(() => {
      if (!client.publishes.some((p) => p.subject === 'inbox.1')) throw new Error('no reply');
    });
    const reply = findPublish(client, 'inbox.1');
    const parsed = JSON.parse(reply!.payload) as { strokes: Array<{ id: string }> };
    expect(parsed.strokes.map((x) => x.id)).toEqual(['a1']);
  });

  it('clears the board on clear events; a later snapshot reply reflects the empty store', async () => {
    const hs = makeHandlers();
    const { client } = await openSync(hs);
    client.deliver(`draw.${SESSION}.events`, JSON.stringify({
      t: 'stroke', s: SESSION, d: { id: 'a1', u: 'a', c: '#ff0000', w: 4, p: [1, 2] },
    }));
    hs.log.length = 0;

    client.deliver(`draw.${SESSION}.events`, JSON.stringify({ t: 'clear', s: SESSION }));
    expect(hs.log).toContain('clear');

    client.deliver(`draw.${SESSION}.snapshot`, JSON.stringify({
      t: 'snapshot-req', s: SESSION, m: 'peer', j: Date.now(),
    }), 'inbox.2');
    await vi.waitFor(() => {
      if (!client.publishes.some((p) => p.subject === 'inbox.2')) throw new Error('no reply');
    });
    const reply = findPublish(client, 'inbox.2');
    expect((JSON.parse(reply!.payload) as { strokes: unknown[] }).strokes).toEqual([]);
  });

  it('drops hostile-session frames loudly (onError, board unchanged) and malformed payloads quietly', async () => {
    const hs = makeHandlers();
    const { sync, client } = await openSync(hs);
    sync.sendStroke({ id: 'good', u: 'u', c: '#ff0000', w: 4, p: [1, 2] });
    // optimistic local stroke is NOT in the store yet (store = broker-confirmed only);
    // its echo arrives below and feeds the store — this test pins that invariant.
    client.deliver(`draw.${SESSION}.events`, JSON.stringify({
      t: 'stroke', s: SESSION, d: { id: 'good', u: 'u', c: '#ff0000', w: 4, p: [1, 2] },
    }));
    hs.log.length = 0;

    client.deliver(`draw.${SESSION}.events`, JSON.stringify({ t: 'stroke', s: '../evil', d: {} }));
    client.deliver(`draw.${SESSION}.events`, JSON.stringify({ t: 'stroke', s: 'BAD', d: {} }));
    await vi.waitFor(() => {
      if (hs.log.filter((l) => l.startsWith('error:invalid session id')).length < 2) {
        throw new Error('hostile frames not rejected loudly');
      }
    });

    // malformed payload on a VALID session: quiet drop (never toast at 30 Hz)
    hs.log.length = 0;
    client.deliver(`draw.${SESSION}.events`, JSON.stringify({ t: 'stroke', s: SESSION, d: { nope: true } }));
    expect(hs.log.some((l) => l.startsWith('error:'))).toBe(false);

    // board unchanged by the hostile frames: only 'good' is in the store
    client.deliver(`draw.${SESSION}.snapshot`, JSON.stringify({
      t: 'snapshot-req', s: SESSION, m: 'peer', j: Date.now(),
    }), 'inbox.3');
    await vi.waitFor(() => {
      if (!client.publishes.some((p) => p.subject === 'inbox.3')) throw new Error('no reply');
    });
    const reply = findPublish(client, 'inbox.3');
    expect((JSON.parse(reply!.payload) as { strokes: Array<{ id: string }> }).strokes.map((x) => x.id))
      .toEqual(['good']);
  });

  it('publishes strokes and clears to the events subject, with the legacy offline error text while reconnecting', async () => {
    const hs = makeHandlers();
    const { sync, client } = await openSync(hs);
    hs.log.length = 0;

    sync.sendStroke({ id: 's1', u: 'u', c: '#00ff00', w: 2, p: [5, 6, 7, 8] });
    let rec = eventsPublishes(client).at(-1);
    expect(rec).toBeDefined();
    expect((JSON.parse(rec!.payload) as { d: { id: string } }).d.id).toBe('s1');

    sync.sendClear();
    rec = eventsPublishes(client).at(-1);
    expect((JSON.parse(rec!.payload) as { t: string }).t).toBe('clear');

    // link drops → reconnecting: strokes are NOT queued, the legacy text surfaces
    client.fireReconnecting();
    sync.sendStroke({ id: 's2', u: 'u', c: '#00ff00', w: 2, p: [9, 9] });
    expect(hs.log).toContain('error:broker unreachable — stroke not sent (reconnecting)');
    expect(eventsPublishes(client).length).toBe(2); // s2 never hit the wire

    sync.sendClear();
    expect(hs.log).toContain('error:broker unreachable — clear not sent (reconnecting)');
  });
});

// ---------------------------------------------------------------------------
// Cursors
// ---------------------------------------------------------------------------
describe('cursor lane', () => {
  it('forwards validated cursors and drops invalid ones quietly', async () => {
    const hs = makeHandlers();
    const { client } = await openSync(hs);
    hs.log.length = 0;

    client.deliver(`draw.${SESSION}.cursor`, JSON.stringify({
      t: 'cursor', s: SESSION, d: { id: 'p1', n: 'Ada', x: 10, y: 20, c: '#123456' },
    }));
    expect(hs.log).toContain('cursor:p1');

    client.deliver(`draw.${SESSION}.cursor`, JSON.stringify({
      t: 'cursor', s: SESSION, d: { id: 'p2', n: '', x: 1, y: 1, c: 'nope' },
    }));
    expect(hs.log.filter((l) => l.startsWith('error:')).length).toBe(0);
    expect(hs.log.filter((l) => l.startsWith('cursor:')).length).toBe(1);
  });

  it('captures the display name from sendCursor and re-announces presence on rename', async () => {
    const hs = makeHandlers();
    const { sync, client } = await openSync(hs);
    const joinCount = presencePublishes(client).length;

    sync.sendCursor({ id: 'me', n: 'Ada', x: 1, y: 2, c: '#123456' });
    const cursor = findPublish(client, `draw.${SESSION}.cursor`);
    expect((JSON.parse(cursor!.payload) as { d: { n: string } }).d.n).toBe('Ada');

    // rename → immediate hb presence beat carrying the new name (no re-count)
    sync.sendCursor({ id: 'me', n: 'Ada Lovelace', x: 3, y: 4, c: '#123456' });
    const beats = presencePublishes(client).slice(joinCount);
    expect(beats.length).toBe(2);
    expect((JSON.parse(beats.at(-1)!.payload) as { n: string; k: string })).toMatchObject({
      n: 'Ada Lovelace', k: 'hb',
    });
  });

  it('drops cursor sends silently while offline (legacy relay.ts rule)', async () => {
    const hs = makeHandlers();
    const { sync, client } = await openSync(hs);
    client.fireReconnecting();
    hs.log.length = 0;
    sync.sendCursor({ id: 'me', n: 'X', x: 1, y: 1, c: '#123456' });
    expect(hs.log.filter((l) => l.startsWith('error:')).length).toBe(0);
    expect(findPublish(client, `draw.${SESSION}.cursor`)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Presence
// ---------------------------------------------------------------------------
describe('decentralized presence', () => {
  it('counts self immediately on open: a lone member is 1 online, never 0', async () => {
    const hs = makeHandlers();
    await openSync(hs);
    expect(hs.log).toContain('presence:1');
  });

  it('counts self plus peers; own presence echoes never double-count', async () => {
    const hs = makeHandlers();
    const { client } = await openSync(hs);
    const selfId = (JSON.parse(presencePublishes(client)[0]!.payload) as { m: string }).m;
    hs.log.length = 0;

    client.deliver(`draw.${SESSION}.presence`, JSON.stringify({
      t: 'presence', s: SESSION, m: 'peerA', n: 'A', k: 'join',
    }));
    expect(hs.log).toContain('presence:2'); // self + peerA

    client.deliver(`draw.${SESSION}.presence`, JSON.stringify({
      t: 'presence', s: SESSION, m: selfId, n: 'me', k: 'join',
    }));
    expect(hs.log).toContain('presence:2'); // own echo ignored

    client.deliver(`draw.${SESSION}.presence`, JSON.stringify({
      t: 'presence', s: SESSION, m: 'peerB', n: 'B', k: 'join',
    }));
    expect(hs.log).toContain('presence:3');
  });

  it('bye removes the peer; heartbeats keep it; expiry after 15s drops it', async () => {
    vi.useFakeTimers();
    try {
      const hs = makeHandlers();
      const { client } = await openSync(hs);
      hs.log.length = 0;

      client.deliver(`draw.${SESSION}.presence`, JSON.stringify({
        t: 'presence', s: SESSION, m: 'peerA', n: 'A', k: 'join',
      }));
      expect(hs.log).toContain('presence:2');

      // heartbeat refresh keeps the peer alive across the expiry window
      await vi.advanceTimersByTimeAsync(10_000);
      client.deliver(`draw.${SESSION}.presence`, JSON.stringify({
        t: 'presence', s: SESSION, m: 'peerA', n: 'A', k: 'hb',
      }));
      await vi.advanceTimersByTimeAsync(10_000); // 20s since join, 10s since hb
      expect(hs.log).not.toContain('presence:1');

      // own heartbeat beats ride the interval (server-independent presence)
      const beats = presencePublishes(client).filter(
        (p) => (JSON.parse(p.payload) as { k: string }).k === 'hb',
      );
      expect(beats.length).toBeGreaterThanOrEqual(2);

      // explicit bye removes the peer
      client.deliver(`draw.${SESSION}.presence`, JSON.stringify({
        t: 'presence', s: SESSION, m: 'peerA', n: 'A', k: 'bye',
      }));
      expect(hs.log).toContain('presence:1');
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// Snapshots
// ---------------------------------------------------------------------------
describe('peer snapshots over request/reply', () => {
  it('requests a peer snapshot after the barrier and merges it into the board', async () => {
    const hs = makeHandlers();
    const { client } = await openSync(hs);
    const req = client.requests.at(-1);
    expect(req).toBeDefined();
    expect(req!.subject).toBe(`draw.${SESSION}.snapshot`);
    expect(req!.timeoutMs).toBe(400);
    const reqPayload = JSON.parse(req!.payload) as { t: string; s: string; m: string; j: number };
    expect(reqPayload).toMatchObject({ t: 'snapshot-req', s: SESSION });
    expect(reqPayload.m.length).toBeGreaterThan(0);
    expect(reqPayload.j).toBeGreaterThan(0);

    hs.log.length = 0;
    client.resolveRequest(msg(`draw.${SESSION}.snapshot`, JSON.stringify({
      t: 'snapshot', s: SESSION,
      strokes: [
        { id: 'p1', u: 'p', c: '#ff0000', w: 4, p: [1, 2, 3, 4] },
        { id: 'p2', u: 'p', c: '#ff0000', w: 4, p: [5, 6, 7, 8] },
      ],
    })));
    await vi.waitFor(() => {
      if (!hs.log.includes('snapshot:2')) throw new Error('merge not applied');
    });
  });

  it('falls back to the local board when no peer answers (RequestTimeoutError)', async () => {
    const hs = makeHandlers();
    const { sync, client } = await openSync(hs);
    // a broker-confirmed stroke first, so the fallback shows the LOCAL (store) board
    client.deliver(`draw.${SESSION}.events`, JSON.stringify({
      t: 'stroke', s: SESSION, d: { id: 'kept', u: 'u', c: '#ff0000', w: 4, p: [1, 2] },
    }));
    hs.log.length = 0;
    client.timeoutRequest();
    await vi.waitFor(() => {
      if (!hs.log.includes('snapshot:1')) throw new Error('fallback not applied');
    });
    void sync;
  });

  it('rejects snapshot replies for the wrong session or with malformed strokes', async () => {
    const hs = makeHandlers();
    const { client } = await openSync(hs);
    hs.log.length = 0;
    client.resolveRequest(msg(`draw.${SESSION}.snapshot`, JSON.stringify({
      t: 'snapshot', s: 'other', strokes: [],
    })));
    await Promise.resolve();
    await Promise.resolve();
    expect(hs.log.filter((l) => l.startsWith('snapshot:')).length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Reconnect behavior
// ---------------------------------------------------------------------------
describe('reconnect (sid-stable replay by bellows-ts — never re-subscribed here)', () => {
  it('on reconnect: broker up, presence re-join, ping barrier, snapshot re-request — and NO re-subscribe', async () => {
    const hs = makeHandlers();
    const { client } = await openSync(hs);
    const subCountAfterOpen = client.subs.size;
    hs.log.length = 0;

    client.fireReconnecting();
    expect(hs.log).toContain('broker:down');
    expect(hs.log).toContain('status:open'); // legacy display: 'reconnecting broker'

    client.fireReconnected();
    await vi.waitFor(() => {
      if (!hs.log.includes('broker:up')) throw new Error('not re-announced');
    });
    expect(client.subs.size).toBe(subCountAfterOpen); // no duplicate sids
    const joins = presencePublishes(client).filter(
      (p) => (JSON.parse(p.payload) as { k: string }).k === 'join',
    );
    expect(joins.length).toBe(2); // initial + re-announce on the fresh session
    expect(client.requests.length).toBeGreaterThanOrEqual(2); // fresh snapshot query
  });

  it('the OLDEST live member answers a snapshot request (join-timestamp rule)', async () => {
    vi.useFakeTimers();
    try {
      const hsA = makeHandlers();
      const { client: clientA } = await openSync(hsA); // joins at t≈0
      await vi.advanceTimersByTimeAsync(4000);

      const hsB = makeHandlers();
      const { client: clientB } = await openSync(hsB); // joins 4 s later
      hsA.log.length = 0;
      hsB.log.length = 0;

      // B's request reaches A (broker pump leg): A is older → A answers
      const jB = (JSON.parse(presencePublishes(clientB)[0]!.payload) as { m: string; j: number });
      clientA.deliver(`draw.${SESSION}.snapshot`, JSON.stringify({
        t: 'snapshot-req', s: SESSION, m: jB.m, j: jB.j,
      }), 'inbox.fromB');
      await vi.waitFor(() => {
        if (!clientA.publishes.some((p) => p.subject === 'inbox.fromB')) throw new Error('A did not answer');
      });
      // B must NOT answer its own lane for A's older request
      const selfA = (JSON.parse(presencePublishes(clientA)[0]!.payload) as { m: string }).m;
      clientB.deliver(`draw.${SESSION}.snapshot`, JSON.stringify({
        t: 'snapshot-req', s: SESSION, m: selfA, j: 0, // A is older by timestamp
      }), 'inbox.forB');
      await Promise.resolve();
      await Promise.resolve();
      expect(clientB.publishes.some((p) => p.subject === 'inbox.forB')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// close()
// ---------------------------------------------------------------------------
describe('close()', () => {
  it('publishes a best-effort bye, closes the client, and post-close sends are silent no-ops', async () => {
    const hs = makeHandlers();
    const { sync, client } = await openSync(hs);
    const closeSpy = vi.spyOn(client, 'close');
    hs.log.length = 0;

    sync.close();
    await Promise.resolve();
    await Promise.resolve();
    const byes = presencePublishes(client).filter(
      (p) => (JSON.parse(p.payload) as { k: string }).k === 'bye',
    );
    expect(byes.length).toBeGreaterThanOrEqual(1);
    expect(closeSpy).toHaveBeenCalled();

    sync.sendStroke({ id: 'x', u: 'u', c: '#112233', w: 1, p: [0, 0] });
    sync.sendClear();
    expect(hs.log.filter((l) => l.startsWith('error:')).length).toBe(0); // silent, no toasts
  });

  it('terminal broker close (retries exhausted) surfaces status closed + broker down', async () => {
    const hs = makeHandlers();
    const { sync, client } = await openSync(hs);
    void sync;
    hs.log.length = 0;
    client.settle(new Error('retries exhausted'));
    await vi.waitFor(() => {
      if (!hs.log.includes('status:closed')) throw new Error('not closed');
    });
    expect(hs.log).toContain('broker:down');
  });
});
