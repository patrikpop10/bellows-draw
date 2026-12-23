/**
 * M2.6 Streams replay tests for BoardSync (web/src/lib/sync.ts). Mocks both bellows-ts and
 * bellows-ts/streams at the module boundary. Existing tests/bellows-sync.test.ts keeps the
 * Phase 1 fallback path via BD_STREAMS=0 in vitest.config.ts; these tests unset that explicitly.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface FakeMsg {
  sid: number;
  subject: string;
  replyTo?: string;
  payload: Uint8Array;
}

type PublishRec = { subject: string; payload: string; replyTo?: string };
type FetchRec = { seq: bigint; timestampUnixMs: bigint; subject: string; replyTo?: string; payload: Uint8Array; flags: number; redelivered: boolean };

const h = vi.hoisted(() => {
  class RequestTimeoutError extends Error {}
  class StreamsApiError extends Error {}

  class FakeBellowsClient {
    static instances: FakeBellowsClient[] = [];
    url = '';
    state: 'connecting' | 'open' | 'reconnecting' | 'closed' = 'open';
    sidSeq = 0;
    subs = new Map<string, (msg: FakeMsg) => void>();
    publishes: PublishRec[] = [];
    requests: Array<{ subject: string; payload: string; timeoutMs?: number; resolve: (m: FakeMsg) => void; reject: (e: unknown) => void }> = [];
    pings = 0;
    closedWaiters: Array<(info: unknown) => void> = [];
    constructor(public opts: Record<string, unknown> = {}) {
      FakeBellowsClient.instances.push(this);
    }
    static connect(url: string, opts?: Record<string, unknown>) {
      const c = new FakeBellowsClient(opts ?? {});
      c.url = url;
      return Promise.resolve(c);
    }
    subscribe(subject: string, handler: (msg: FakeMsg) => void) { this.subs.set(subject, handler); return { sid: ++this.sidSeq, subject, unsubscribe() {} }; }
    publish(subject: string, payload?: Uint8Array, replyTo?: string) {
      if (this.state !== 'open') throw new Error('connection is reconnecting');
      this.publishes.push({ subject, payload: new TextDecoder().decode(payload ?? new Uint8Array()), replyTo });
    }
    request(subject: string, payload?: Uint8Array, timeoutMs?: number) {
      return new Promise<FakeMsg>((resolve, reject) => {
        this.requests.push({ subject, payload: new TextDecoder().decode(payload ?? new Uint8Array()), timeoutMs, resolve, reject });
      });
    }
    deliver(subject: string, payload: string, replyTo?: string) {
      const fn = this.subs.get(subject);
      if (!fn) throw new Error(`no subscriber for ${subject}`);
      fn({ sid: 0, subject, replyTo, payload: new TextEncoder().encode(payload) });
    }
    async ping() { this.pings += 1; }
    async close() { this.state = 'closed'; for (const w of this.closedWaiters) w({ reasonName: 'CLIENT' }); }
    get closed() { return new Promise((resolve) => this.closedWaiters.push(resolve)); }
    onReconnecting() { return () => {}; }
    onReconnected() { return () => {}; }
  }

  class FakeStreamsClient {
    static instances: FakeStreamsClient[] = [];
    static infoBehavior: (opts: unknown) => Promise<any> = async () => ({ ok: true, apiPrefix: '$STREAM.', streams: [{ name: 'DRAW', subjects: ['draw.*.events'] }], consumers: [] });
    static createBehavior: (stream: string, name: string, opts: unknown) => Promise<any> = async () => ({ ok: true, requestId: 1, stream: 'DRAW', name: '', ephemeral: true, ackSeq: 0, firstSeq: 1 });
    static fetchBehavior: (stream: string, consumer: string, opts: any) => Promise<any> = async () => ({ ok: true, requestId: 1, ackSeq: 0n, leaseFrom: 0n, leaseTo: 0n, leaseDeadlineUnixMs: 0n, redelivered: false, more: false, skipped: 0n, records: [] });
    static deleteBehavior: (stream: string, consumer: string) => Promise<any> = async () => ({ ok: true, requestId: 1, deleted: true });
    calls: Array<{ method: string; args: unknown[] }> = [];
    apiPrefix: string;
    apiToken?: string;
    constructor(public client: unknown, opts: { apiPrefix?: string; apiToken?: string } = {}) {
      this.apiPrefix = opts.apiPrefix ?? '$STREAM.';
      this.apiToken = opts.apiToken;
      FakeStreamsClient.instances.push(this);
    }
    async info(timeoutMs?: number) { this.calls.push({ method: 'info', args: [timeoutMs] }); return FakeStreamsClient.infoBehavior(timeoutMs); }
    async createConsumer(stream: string, name: string, opts: unknown, timeoutMs?: number) {
      this.calls.push({ method: 'create', args: [stream, name, opts, timeoutMs] });
      const r = await FakeStreamsClient.createBehavior(stream, name, opts);
      return { ...r, name };
    }
    async fetch(stream: string, consumer: string, opts: any) {
      this.calls.push({ method: 'fetch', args: [stream, consumer, opts] });
      return FakeStreamsClient.fetchBehavior(stream, consumer, opts);
    }
    async deleteConsumer(stream: string, consumer: string, timeoutMs?: number) {
      this.calls.push({ method: 'delete', args: [stream, consumer, timeoutMs] });
      return FakeStreamsClient.deleteBehavior(stream, consumer);
    }
  }

  return { FakeBellowsClient, FakeStreamsClient, RequestTimeoutError, StreamsApiError };
});

vi.mock('bellows-ts', () => ({ BellowsClient: h.FakeBellowsClient, RequestTimeoutError: h.RequestTimeoutError }));
vi.mock('bellows-ts/streams', () => ({ StreamsClient: h.FakeStreamsClient, StreamsApiError: h.StreamsApiError }));

import { BoardSync, resolveStreamsConfig, type SyncHandlers } from '../web/src/lib/sync.js';

const SESSION = 'strtest';
const EVENTS_SUBJECT = `draw.${SESSION}.events`;
const enc = new TextEncoder();
const dec = new TextDecoder();

interface HandlerSet extends SyncHandlers { log: string[]; strokes: Array<{ id: string; p: number[] }>; }
function makeHandlers(): HandlerSet {
  const log: string[] = [];
  const strokes: Array<{ id: string; p: number[] }> = [];
  return {
    log, strokes,
    onSnapshot: (list) => { log.push(`snapshot:${list.length}`); strokes.splice(0, strokes.length, ...list); },
    onStroke: (s) => {
      log.push(`stroke:${s.id}`);
      const idx = strokes.findIndex((x) => x.id === s.id);
      if (idx >= 0) strokes[idx] = { id: s.id, p: s.p }; else strokes.push({ id: s.id, p: s.p });
    },
    onClear: () => { log.push('clear'); strokes.length = 0; },
    onPresence: (n) => { log.push(`presence:${n}`); },
    onBroker: (up) => { log.push(`broker:${up ? 'up' : 'down'}`); },
    onCursor: (c) => { log.push(`cursor:${c.id}`); },
    onError: (msg) => { log.push(`error:${msg}`); },
    onStatus: (st) => { log.push(`status:${st}`); },
  };
}

type FakeClient = InstanceType<(typeof h)['FakeBellowsClient']>;
type FakeStreams = InstanceType<(typeof h)['FakeStreamsClient']>;

async function waitOpen(hs: HandlerSet): Promise<{ sync: BoardSync; client: FakeClient }> {
  const sync = new BoardSync(SESSION, hs);
  sync.connect();
  const client = h.FakeBellowsClient.instances.at(-1)!;
  await vi.waitFor(() => {
    if (!hs.log.includes('broker:up')) throw new Error('not open yet');
  });
  return { sync, client };
}

const eventBytes = (obj: unknown): Uint8Array => enc.encode(JSON.stringify(obj));
const record = (seq: number, payload: Uint8Array): FetchRec => ({
  seq: BigInt(seq),
  timestampUnixMs: 1n,
  subject: EVENTS_SUBJECT,
  payload,
  flags: 0,
  redelivered: false,
});

function fetchReply(records: FetchRec[], leaseTo = records.length ? records[records.length - 1]!.seq : 0n) {
  return {
    ok: true, redelivered: false, more: false, requestId: 1n,
    ackSeq: 0n, leaseFrom: records.length ? records[0]!.seq : 0n, leaseTo,
    leaseDeadlineUnixMs: 1n, skipped: 0n, records,
  };
}

let savedEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  h.FakeBellowsClient.instances = [];
  h.FakeStreamsClient.instances = [];
  h.FakeStreamsClient.infoBehavior = async () => ({
    ok: true, apiPrefix: '$STREAM.', streams: [{ name: 'DRAW', subjects: ['draw.*.events'] }], consumers: [],
  });
  h.FakeStreamsClient.createBehavior = async () => ({ ok: true, ackSeq: 0, firstSeq: 1 });
  h.FakeStreamsClient.fetchBehavior = async () => fetchReply([]);
  h.FakeStreamsClient.deleteBehavior = async () => ({ ok: true, deleted: true });
  savedEnv = {
    BD_BROKER_WS: process.env.BD_BROKER_WS,
    BD_TOKEN: process.env.BD_TOKEN,
    BD_STREAMS: process.env.BD_STREAMS,
    BD_API_TOKEN: process.env.BD_API_TOKEN,
  };
  process.env.BD_BROKER_WS = 'ws://broker.test:4225/bwp';
  vi.stubEnv('BD_STREAMS', '1');
  delete process.env.BD_TOKEN;
  delete process.env.BD_API_TOKEN;
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  delete (globalThis as { location?: unknown }).location;
  delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
});

describe('Streams auto-detect + replay', () => {
  it('replays DRAW events from an ephemeral pull consumer, clears in order, then deletes the consumer', async () => {
    h.FakeStreamsClient.fetchBehavior = async (_stream, _consumer, opts) => {
      if (opts.ackSeq !== undefined) return fetchReply([]);
      return fetchReply([
        record(1, eventBytes({ t: 'stroke', s: SESSION, eid: 'e1', d: { id: 's1', u: 'u', c: '#ff0000', w: 4, p: [1, 2, 3, 4] } })),
        record(2, eventBytes({ t: 'clear', s: SESSION, eid: 'e2' })),
        record(3, eventBytes({ t: 'stroke', s: SESSION, eid: 'e3', d: { id: 's2', u: 'u', c: '#00ff00', w: 4, p: [5, 6] } })),
      ], 3n);
    };
    const hs = makeHandlers();
    const { sync, client } = await waitOpen(hs);
    const streams = h.FakeStreamsClient.instances.at(-1)!;
    expect(streams.apiPrefix).toBe('$STREAM.');
    const createCall = streams.calls.find((c) => c.method === 'create')!;
    expect(createCall.args[0]).toBe('DRAW');
    expect(String(createCall.args[1])).toMatch(/^replay-/);
    expect(createCall.args[2]).toMatchObject({ ephemeral: true, filterSubject: EVENTS_SUBJECT, start: 'first' });
    expect(createCall.args[3]).toBe(4500);
    const fetches = streams.calls.filter((c) => c.method === 'fetch');
    expect(fetches).toHaveLength(2);
    expect(fetches[0]!.args[2]).toMatchObject({ maxMessages: 500, expiresMs: 0 });
    expect(fetches[1]!.args[2]).toMatchObject({ ackSeq: 3n, expiresMs: 0 });
    const deleteCall = streams.calls.find((c) => c.method === 'delete')!;
    expect(deleteCall.args.slice(0, 2)).toEqual(['DRAW', createCall.args[1]]);

    expect(hs.strokes.map((s) => ({ id: s.id, p: s.p }))).toEqual([{ id: 's2', p: [5, 6] }]);
    expect(hs.log.filter((l) => l.startsWith('snapshot:'))).toEqual(['snapshot:1']);
    expect(hs.log.indexOf('snapshot:1')).toBeLessThan(hs.log.indexOf('status:open'));
    expect(hs.log.indexOf('status:open')).toBeLessThan(hs.log.indexOf('broker:up'));
    expect(hs.log.some((l) => l.startsWith('stroke:'))).toBe(false);
    expect(client.requests.length).toBe(0); // Streams path does not fall back to peer snapshot
    sync.close();
  });

  it('buffers live events during replay and dedupes replay/live overlap by eid, preserving clear order', async () => {
    let releaseFirst!: (v: unknown) => void;
    let firstCall = true;
    h.FakeStreamsClient.fetchBehavior = async (_stream, _consumer, opts) => {
      if (opts.ackSeq !== undefined) return fetchReply([]);
      if (firstCall) {
        firstCall = false;
        return await new Promise((resolve) => { releaseFirst = resolve; });
      }
      return fetchReply([]);
    };
    const hs = makeHandlers();
    const sync = new BoardSync(SESSION, hs);
    sync.connect();
    const client = h.FakeBellowsClient.instances.at(-1)!;
    await vi.waitFor(() => {
      if (typeof releaseFirst !== 'function') throw new Error('replay fetch not parked yet');
    });
    // live events arrive while replay is parked: one overlaps replay e1, one is new (eid live1)
    client.deliver(EVENTS_SUBJECT, JSON.stringify({
      t: 'stroke', s: SESSION, eid: 'e1', d: { id: 's1', u: 'u', c: '#ff0000', w: 4, p: [1, 2] },
    }));
    client.deliver(EVENTS_SUBJECT, JSON.stringify({
      t: 'stroke', s: SESSION, eid: 'live1', d: { id: 's2', u: 'u', c: '#00ff00', w: 4, p: [3, 4] },
    }));
    releaseFirst(fetchReply([
      record(1, eventBytes({ t: 'stroke', s: SESSION, eid: 'e1', d: { id: 's1', u: 'u', c: '#ff0000', w: 4, p: [1, 2, 3, 4] } })),
      record(2, eventBytes({ t: 'stroke', s: SESSION, eid: 'e2', d: { id: 's3', u: 'u', c: '#0000ff', w: 4, p: [5, 6] } })),
    ], 2n));
    await vi.waitFor(() => {
      if (!hs.log.includes('broker:up')) throw new Error('not open');
    });
    const ids = hs.strokes.map((s) => s.id);
    expect(ids).toHaveLength(3);
    expect(ids).toContain('s1');
    expect(ids).toContain('s2');
    expect(ids).toContain('s3');
    expect(hs.strokes.find((s) => s.id === 's1')!.p).toEqual([1, 2, 3, 4]);
    expect(hs.log.some((l) => l.startsWith('stroke:'))).toBe(false); // one snapshot after replay+drain
    // live event after open applies immediately; duplicate eid is ignored
    hs.log.length = 0;
    client.deliver(EVENTS_SUBJECT, JSON.stringify({
      t: 'stroke', s: SESSION, eid: 'live2', d: { id: 's4', u: 'u', c: '#0000ff', w: 4, p: [7, 8] },
    }));
    client.deliver(EVENTS_SUBJECT, JSON.stringify({
      t: 'stroke', s: SESSION, eid: 'live2', d: { id: 's4', u: 'u', c: '#0000ff', w: 4, p: [9, 9] },
    }));
    expect(hs.log.filter((l) => l === 'stroke:s4')).toHaveLength(1);
    expect(hs.strokes.find((s) => s.id === 's4')!.p).toEqual([7, 8]);
    sync.close();
  });

  it('falls back to peer snapshot when INFO times out or DRAW is missing', async () => {
    h.FakeStreamsClient.infoBehavior = async () => { throw new h.RequestTimeoutError('no streams'); };
    const hs = makeHandlers();
    const { sync, client } = await waitOpen(hs);
    const streams = h.FakeStreamsClient.instances.at(-1)!;
    expect(streams.calls.map((c) => c.method)).toEqual(['info']);
    expect(streams.calls[0]!.args[0]).toBe(800);
    expect(client.requests.at(-1)!.subject).toBe(`draw.${SESSION}.snapshot`);
    sync.close();

    h.FakeBellowsClient.instances = [];
    h.FakeStreamsClient.instances = [];
    h.FakeStreamsClient.infoBehavior = async () => ({ ok: true, apiPrefix: '$STREAM.', streams: [{ name: 'OTHER' }], consumers: [] });
    const hs2 = makeHandlers();
    const r2 = await waitOpen(hs2);
    expect(h.FakeStreamsClient.instances.at(-1)!.calls.map((c) => c.method)).toEqual(['info']);
    expect(r2.client.requests.at(-1)!.subject).toBe(`draw.${SESSION}.snapshot`);
    r2.sync.close();
  });

  it('falls back and keeps live buffered events when consumer creation fails, then serves peers', async () => {
    let rejectCreate!: (e: unknown) => void;
    h.FakeStreamsClient.createBehavior = () => new Promise((_, reject) => { rejectCreate = reject; });
    const hs = makeHandlers();
    const sync = new BoardSync(SESSION, hs);
    sync.connect();
    const client = h.FakeBellowsClient.instances.at(-1)!;
    await vi.waitFor(() => { if (typeof rejectCreate !== 'function') throw new Error('create not called'); });
    client.deliver(EVENTS_SUBJECT, JSON.stringify({
      t: 'stroke', s: SESSION, eid: 'live-fallback', d: { id: 's1', u: 'u', c: '#ff0000', w: 4, p: [1, 2] },
    }));
    rejectCreate(new h.StreamsApiError('no DRAW stream'));
    await vi.waitFor(() => { if (!hs.log.includes('broker:up')) throw new Error('not open'); });
    expect(h.FakeStreamsClient.instances.at(-1)!.calls.filter((c) => c.method === 'delete')).toHaveLength(1);
    expect(hs.strokes.map((s) => s.id)).toEqual(['s1']);
    expect(client.requests.at(-1)!.subject).toBe(`draw.${SESSION}.snapshot`);
    sync.close();
  });

  it('hostile session id in a replay record is loud but non-destructive', async () => {
    h.FakeStreamsClient.fetchBehavior = async (_stream, _consumer, opts) => {
      if (opts.ackSeq !== undefined) return fetchReply([]);
      return fetchReply([
        record(1, eventBytes({ t: 'stroke', s: '../evil', eid: 'bad', d: { id: 'x', u: 'u', c: '#ff0000', w: 4, p: [1, 2] } })),
        record(2, eventBytes({ t: 'stroke', s: SESSION, eid: 'good', d: { id: 'ok', u: 'u', c: '#ff0000', w: 4, p: [1, 2] } })),
      ], 2n);
    };
    const hs = makeHandlers();
    const { sync } = await waitOpen(hs);
    expect(hs.log).toContain('error:invalid session id in board event');
    expect(hs.strokes.map((s) => s.id)).toEqual(['ok']);
    sync.close();
  });
});

describe('resolveStreamsConfig', () => {
  it('honors ?streams=0 and ?api-token= in a browser location', () => {
    (globalThis as any).location = { href: 'http://x/?session=s&streams=0', protocol: 'http:', search: '?session=s&streams=0' };
    expect(resolveStreamsConfig()).toEqual({ enabled: false });
    (globalThis as any).location = { href: 'http://x/?session=s&api-token=t', protocol: 'http:', search: '?session=s&api-token=t' };
    expect(resolveStreamsConfig()).toEqual({ enabled: true, apiToken: 't' });
  });

  it('honors BD_STREAMS=0 / BD_API_TOKEN in Node tests', () => {
    vi.stubEnv('BD_STREAMS', '0');
    expect(resolveStreamsConfig()).toEqual({ enabled: false });
    vi.stubEnv('BD_STREAMS', '1');
    vi.stubEnv('BD_API_TOKEN', 'node-tok');
    expect(resolveStreamsConfig()).toEqual({ enabled: true, apiToken: 'node-tok' });
  });
});
