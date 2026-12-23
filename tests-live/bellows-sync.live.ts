/**
 * Live integration: BoardSync (browser-direct bellows-ts) against a REAL
 * `bell serve --ws-port` over native BWP/WebSocket. Spawned brokers get an
 * isolated TMPDIR and ephemeral ports; never touches the user's `bell serve --f`
 * on :4222 or their dev relay/vite processes.
 *
 * Run:
 *   BELL_BIN=/tmp/opencode/m12-bell-aot/Bellows.Cli \
 *     npx vitest run --config vitest.live.config.ts
 */
import { afterAll, describe, expect, it } from 'vitest';
import net from 'node:net';
import {
  cleanupAllSpawned,
  spawnBell,
  type BellHandle,
} from './bell-harness.mjs';
import { BoardSync, type SyncHandlers } from '../web/src/lib/sync.js';
import type { PeerCursor, Stroke } from '../web/src/lib/strokes.js';

const spawned: BellHandle[] = [];

afterAll(async () => {
  await cleanupAllSpawned();
});

function makeHandlers() {
  const state = {
    log: [] as string[],
    strokes: [] as Stroke[],
    presence: 0,
    brokerUp: false,
    status: 'connecting' as 'connecting' | 'open' | 'closed',
    cursors: [] as PeerCursor[],
    errors: [] as string[],
    cleared: 0,
  };
  const handlers: SyncHandlers = {
    onSnapshot: (s) => { state.strokes = s; state.log.push(`snapshot:${s.length}`); },
    onStroke: (s) => { state.strokes = [...state.strokes, s]; state.log.push(`stroke:${s.id}`); },
    onClear: () => { state.strokes = []; state.cleared += 1; state.log.push('clear'); },
    onPresence: (n) => { state.presence = n; state.log.push(`presence:${n}`); },
    onBroker: (up) => { state.brokerUp = up; state.log.push(`broker:${up ? 'up' : 'down'}`); },
    onCursor: (c) => { state.cursors = [...state.cursors, c]; state.log.push(`cursor:${c.id}`); },
    onError: (msg) => { state.errors.push(msg); state.log.push(`error:${msg}`); },
    onStatus: (st) => { state.status = st; state.log.push(`status:${st}`); },
  };
  return { state, handlers };
}

function waitUntil(cond: () => boolean, what: string, ms = 8000): Promise<void> {
  return new Promise((resolve, reject) => {
    const end = Date.now() + ms;
    const tick = (): void => {
      if (cond()) return resolve();
      if (Date.now() >= end) return reject(new Error(`timeout: ${what}`));
      setTimeout(tick, 30);
    };
    tick();
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      srv.close(() => resolve(addr.port));
    });
  });
}

const strokeOf = (id: string) => (s: Stroke) => s.id === id;

describe('BoardSync browser-direct against a real bell --ws-port', () => {
  it('two clients converge: peer snapshot on late join, broker round trip, presence, clear, session isolation', async () => {
    const bell = await spawnBell({ serverId: 'bd-live-a' });
    spawned.push(bell);
    expect(bell.ports.ws).not.toBeNull();
    process.env.BD_BROKER_WS = `ws://127.0.0.1:${bell.ports.ws}/bwp`;
    delete process.env.BD_TOKEN;

    // A joins first, draws a stroke that must round trip THROUGH the broker
    const a = makeHandlers();
    const syncA = new BoardSync('alpha', a.handlers);
    syncA.connect();
    await waitUntil(() => a.state.brokerUp && a.state.status === 'open', 'A open');
    syncA.sendCursor({ id: 'a-tab', n: 'Alice', x: 1, y: 2, c: '#123456' });
    syncA.sendStroke({ id: 'a1', u: 'a', c: '#ff0000', w: 4, p: [10, 10, 200, 120] });
    // A receives its own stroke back as broker DELIVER (round-trip honesty)
    await waitUntil(() => a.state.strokes.some(strokeOf('a1')), 'A echo of a1');

    // B joins late → peer snapshot carries A's stroke (request/reply over BWP)
    const b = makeHandlers();
    const syncB = new BoardSync('alpha', b.handlers);
    syncB.connect();
    await waitUntil(() => b.state.brokerUp && b.state.status === 'open', 'B open');
    await waitUntil(() => b.state.strokes.some(strokeOf('a1')), 'B snapshot has a1');

    // decentralized presence: both sides report exactly 2 online
    await waitUntil(() => a.state.presence === 2 && b.state.presence === 2, 'presence 2');

    // B draws — A receives cross-client
    syncB.sendStroke({ id: 'b1', u: 'b', c: '#00ff00', w: 6, p: [400, 300, 500, 500] });
    await waitUntil(() => a.state.strokes.some(strokeOf('b1')), 'A receives b1');

    // clear round trips to both
    syncA.sendClear();
    await waitUntil(() => a.state.strokes.length === 0 && b.state.strokes.length === 0, 'clear both');

    // session isolation: a second session pair never sees alpha traffic
    const c = makeHandlers();
    const syncC = new BoardSync('beta', c.handlers);
    syncC.connect();
    await waitUntil(() => c.state.brokerUp, 'C open');
    syncC.sendStroke({ id: 'beta-only', u: 'c', c: '#0000ff', w: 4, p: [1, 2] });
    await waitUntil(() => c.state.strokes.some(strokeOf('beta-only')), 'C echo in beta');
    expect(a.state.strokes.length).toBe(0); // alpha untouched by beta strokes

    syncA.close();
    syncB.close();
    syncC.close();
  }, 30_000);

  it('broker SIGTERM restart: clients reconnect, re-sync via peer snapshot, strokes flow again', async () => {
    const port = await freePort();
    const wsPort = await freePort();
    let bell = await spawnBell({ port, wsPort, serverId: 'bd-live-r' });
    spawned.push(bell);
    process.env.BD_BROKER_WS = `ws://127.0.0.1:${wsPort}/bwp`;
    delete process.env.BD_TOKEN;

    const a = makeHandlers();
    const syncA = new BoardSync('board', a.handlers);
    syncA.connect();
    await waitUntil(() => a.state.brokerUp && a.state.status === 'open', 'A open');
    syncA.sendStroke({ id: 'pre-restart', u: 'a', c: '#ff0000', w: 4, p: [5, 5, 50, 50] });
    await waitUntil(() => a.state.strokes.some(strokeOf('pre-restart')), 'A echo pre-restart');

    // kill the broker — clients must surface the paused state, not crash
    await bell.stopGracefully(5000);
    await waitUntil(() => !a.state.brokerUp, 'A broker down');

    // respawn on the SAME ports (banner-independent: ports were fixed)
    bell = await spawnBell({ port, wsPort, serverId: 'bd-live-r' });
    spawned.push(bell);

    // auto-reconnect → re-announce → snapshot re-sync → the pre-restart stroke survives
    await waitUntil(() => a.state.brokerUp && a.state.status === 'open', 'A back up', 20_000);
    await waitUntil(() => a.state.strokes.some(strokeOf('pre-restart')), 'A re-synced via snapshot', 20_000);

    // new strokes flow again without any page-level intervention
    syncA.sendStroke({ id: 'post-restart', u: 'a', c: '#00ff00', w: 4, p: [9, 9, 90, 90] });
    await waitUntil(() => a.state.strokes.some(strokeOf('post-restart')), 'post-restart echo');
  }, 45_000);
});
