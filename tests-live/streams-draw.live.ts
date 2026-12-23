/**
 * M2.6 killer E2E tests for bellows-draw Streams integration against REAL AOT `bell` +
 * `bstreams serve` processes (Node BoardSync uses the real WebSocket browser transport and the
 * real vendored `bellows-ts/streams` client):
 *  - draw with browser A -> close every tab (zero peers) -> fresh BoardSync B rejoins the same
 *    session -> board reappears from the bstreams disk log; ephemeral replay consumers are
 *    deleted and leave no .json/.cur files;
 *  - concurrent live writes while two boards replay converge to identical state;
 *  - `kill -9` bstreams + restart on the same data dir recovers the committed log and a fresh
 *    joiner still replays the full board.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BellowsClient } from 'bellows-ts';
import { StreamsClient } from 'bellows-ts/streams';
import { spawnBell, cleanupAllSpawned } from './bell-harness.mjs';
import { spawnStreamsDaemon, cleanupAllStreams } from './streams-harness.mjs';
import { BoardSync, type SyncHandlers } from '../web/src/lib/sync.js';

const enc = new TextEncoder();
const DRAW_CONFIG = JSON.parse(
  fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'streams.json'), 'utf8'),
);
const SESSION = 'live-streams';
const EVENTS_SUBJECT = `draw.${SESSION}.events`;

function stroke(id: string, x: number, y: number) {
  return { id, u: 'u', c: '#2563eb', w: 4, p: [x, y, x + 40, y + 20] };
}

interface Board {
  sync: BoardSync;
  state: {
    status: string;
    brokerUp: boolean;
    presence: number;
    strokes: Array<{ id: string; p: number[] }>;
    errors: string[];
    open: boolean;
  };
}

function makeBoard(session: string): Board {
  const state = {
    status: 'connecting',
    brokerUp: false,
    presence: 0,
    strokes: [] as Array<{ id: string; p: number[] }>,
    errors: [] as string[],
    get open(): boolean {
      return this.brokerUp && this.status === 'open';
    },
  };
  const handlers: SyncHandlers = {
    onSnapshot: (list) => { state.strokes = list.map((s) => ({ id: s.id, p: [...s.p] })); },
    onStroke: (s) => {
      const i = state.strokes.findIndex((x) => x.id === s.id);
      const copy = { id: s.id, p: [...s.p] };
      if (i >= 0) state.strokes[i] = copy; else state.strokes.push(copy);
    },
    onClear: () => { state.strokes = []; },
    onPresence: (n) => { state.presence = n; },
    onBroker: (up) => { state.brokerUp = up; },
    onCursor: () => {},
    onError: (msg) => { state.errors.push(msg); },
    onStatus: (st) => { state.status = st; },
  };
  const sync = new BoardSync(session, handlers);
  return { sync, state };
}

async function waitUntil(cond: () => boolean, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function waitOpen(board: Board, ms = 10_000): Promise<void> {
  await waitUntil(() => board.state.open, 'board open', ms);
}

async function info(sdk: StreamsClient) {
  return sdk.info(3000);
}

async function waitCommitted(sdk: StreamsClient, minSeq: number, ms = 10_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const i = await info(sdk);
    const draw = i.streams.find((s) => s.name === 'DRAW');
    if (draw && draw.lastSeq >= minSeq && draw.lastCommittedSeq >= draw.lastSeq) return draw;
    if (Date.now() >= deadline) {
      throw new Error(`DRAW stream never committed minSeq=${minSeq}: ${JSON.stringify(draw)}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

function drawSeq(sdkInfo: Awaited<ReturnType<typeof info>>): number {
  return Number(sdkInfo.streams.find((s) => s.name === 'DRAW')?.lastSeq ?? 0);
}

function consumerFiles(dataDir: string): string[] {
  const dir = path.join(dataDir, 'consumers', 'DRAW');
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

async function connectControl(bell: { ports: { tcp: number } }) {
  const client = await BellowsClient.connect('127.0.0.1', bell.ports.tcp, {
    heartbeat: false,
    requestTimeoutMs: 4000,
  });
  const sdk = new StreamsClient(client);
  return { client, sdk };
}

let savedEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  savedEnv = {
    BD_BROKER_WS: process.env.BD_BROKER_WS,
    BD_TOKEN: process.env.BD_TOKEN,
    BD_STREAMS: process.env.BD_STREAMS,
    BD_API_TOKEN: process.env.BD_API_TOKEN,
  };
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

afterAll(async () => {
  await cleanupAllStreams();
  await cleanupAllSpawned();
});

describe('bellows-draw Streams replay against real bell + bstreams', () => {
  it('zero peers online: fresh joiner replays board from bstreams disk log; ephemeral consumers leave no files', async () => {
    const bell = await spawnBell({ serverId: 'draw-streams-live' });
    const daemon = await spawnStreamsDaemon({ bellPort: bell.ports.tcp, config: DRAW_CONFIG });
    let ctrl: Awaited<ReturnType<typeof connectControl>> | null = null;
    try {
      await daemon.waitConnected();
      process.env.BD_BROKER_WS = `ws://127.0.0.1:${bell.ports.ws}/bwp`;
      delete process.env.BD_TOKEN;
      delete process.env.BD_STREAMS;
      delete process.env.BD_API_TOKEN;
      ctrl = await connectControl(bell);
      const baseSeq = drawSeq(await info(ctrl.sdk));

      const a = makeBoard(SESSION);
      a.sync.connect();
      await waitOpen(a);
      const s1 = stroke('stream-a1', 120, 140);
      const s2 = stroke('stream-a2', 500, 420);
      a.sync.sendStroke(s1);
      a.sync.sendStroke(s2);
      await waitCommitted(ctrl.sdk, baseSeq + 2);
      a.sync.close();

      // zero tabs/peers online: the only copy of the board is the bstreams disk log
      const b = makeBoard(SESSION);
      b.sync.connect();
      await waitOpen(b);
      expect(b.state.strokes.map((s) => s.id).sort()).toEqual(['stream-a1', 'stream-a2']);
      expect(b.state.strokes.find((s) => s.id === 'stream-a1')?.p).toEqual(s1.p);
      b.sync.close();

      // a third fresh joiner sees the same board and never duplicates strokes via eids
      const c = makeBoard(SESSION);
      c.sync.connect();
      await waitOpen(c);
      expect(c.state.strokes.map((s) => s.id).sort()).toEqual(['stream-a1', 'stream-a2']);
      c.sync.close();

      const after = await info(ctrl.sdk);
      expect(after.consumers.filter((x) => x.ephemeral && x.name.startsWith('replay-'))).toEqual([]);
      expect(consumerFiles(daemon.dataDir)).toEqual([]);
    } finally {
      if (ctrl) await ctrl.client.close();
      await daemon.stopGracefully(6000);
      await bell.forceCleanup();
    }
  });

  it('concurrent writes during replay converge; bstreams kill -9 + restart recovers the board', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bd-streams-live-'));
    fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
    fs.mkdirSync(path.join(root, 'data'), { recursive: true });
    const bell = await spawnBell({ serverId: 'draw-streams-kill9' });
    let daemonA = await spawnStreamsDaemon({
      bellPort: bell.ports.tcp, config: DRAW_CONFIG, tmpDir: root, keepDir: true,
    });
    let daemonB: Awaited<ReturnType<typeof spawnStreamsDaemon>> | null = null;
    let ctrl: Awaited<ReturnType<typeof connectControl>> | null = null;
    let raw: BellowsClient | null = null;
    const boards: Board[] = [];
    try {
      await daemonA.waitConnected();
      process.env.BD_BROKER_WS = `ws://127.0.0.1:${bell.ports.ws}/bwp`;
      delete process.env.BD_TOKEN;
      delete process.env.BD_STREAMS;
      delete process.env.BD_API_TOKEN;
      ctrl = await connectControl(bell);
      raw = await BellowsClient.connect('127.0.0.1', bell.ports.tcp, {
        heartbeat: false, requestTimeoutMs: 4000,
      });

      // seed two strokes, committed before concurrent readers
      const baseSeq = drawSeq(await info(ctrl.sdk));
      const seed = makeBoard(SESSION);
      boards.push(seed);
      seed.sync.connect();
      await waitOpen(seed);
      seed.sync.sendStroke(stroke('seed-1', 100, 100));
      seed.sync.sendStroke(stroke('seed-2', 300, 300));
      await waitCommitted(ctrl.sdk, baseSeq + 2);

      // two readers start (replaying + buffering live events) while writes arrive concurrently
      const r1 = makeBoard(SESSION);
      const r2 = makeBoard(SESSION);
      boards.push(r1, r2);
      r1.sync.connect();
      r2.sync.connect();
      for (let i = 1; i <= 5; i++) {
        raw.publish(EVENTS_SUBJECT, enc.encode(JSON.stringify({
          t: 'stroke',
          s: SESSION,
          eid: `conc-${i}`,
          d: stroke(`conc-${i}`, 400 + i * 20, 500 - i * 10),
        })));
        await new Promise((r) => setTimeout(r, 3));
      }
      await waitOpen(r1);
      await waitOpen(r2);
      const expected = ['seed-1', 'seed-2', 'conc-1', 'conc-2', 'conc-3', 'conc-4', 'conc-5'];
      await waitUntil(
        () => {
          const id = (b: Board) => b.state.strokes.map((s) => s.id).sort().join(',');
          const want = [...expected].sort().join(',');
          return id(r1) === want && id(r2) === want && id(seed) === want
            && JSON.stringify(r1.state.strokes) === JSON.stringify(r2.state.strokes);
        },
        'concurrent boards converged',
        10_000,
      );
      const converged = JSON.stringify(r1.state.strokes);

      // ensure all events are durably committed, then kill -9 and restart on the same data dir
      await waitCommitted(ctrl.sdk, baseSeq + 7);
      await daemonA.forceCleanup();
      daemonB = await spawnStreamsDaemon({
        bellPort: bell.ports.tcp, config: DRAW_CONFIG, tmpDir: root, keepDir: true,
      });
      await daemonB.waitConnected();
      ctrl = ctrl ?? await connectControl(bell);

      const fresh = makeBoard(SESSION);
      boards.push(fresh);
      fresh.sync.connect();
      await waitOpen(fresh);
      expect(fresh.state.strokes.map((s) => s.id).sort()).toEqual([...expected].sort());
      expect(fresh.state.strokes.some((s) => s.id === 'conc-5')).toBe(true);
      expect(JSON.stringify(fresh.state.strokes)).toBe(converged);

      const after = await info(ctrl.sdk);
      expect(after.consumers.filter((x) => x.ephemeral && x.name.startsWith('replay-'))).toEqual([]);
      expect(consumerFiles(daemonB.dataDir)).toEqual([]);
    } finally {
      for (const b of boards) b.sync.close();
      if (raw) await raw.close();
      if (ctrl) await ctrl.client.close();
      if (daemonA) await daemonA.forceCleanup();
      if (daemonB) await daemonB.forceCleanup();
      try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
      await bell.forceCleanup();
    }
  });
});
