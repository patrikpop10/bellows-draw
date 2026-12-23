/**
 * E2E gate: browser-direct bellows-draw against a REAL `bell serve --ws-port`.
 * Five real BoardSync clients (the actual product code path: BWP over WebSocket,
 * no relay process) prove the whole chain — publish → broker → DELIVER → store
 * → peer snapshots — including the round trip that makes the board honest: the
 * originating browser receives its own stroke back from the broker.
 *
 * The broker is spawned by this script via the shared harness (isolated TMPDIR,
 * banner-parsed dynamic ports, owned-PID-only cleanup), so one command runs
 * hermetically:
 *
 *   BELL_BIN=/path/to/bell npx tsx scripts/e2e.mjs     # or BELL_DLL=…, or nothing
 *                                                     # to JIT-build from ../bellows
 *
 * CI pins a released `bell` binary (v0.2.0+ — the first with `--ws-port`).
 */
import { cleanupAllSpawned, spawnBell } from '../tests-live/bell-harness.mjs';
import { BellowsClient } from 'bellows-ts';
import { BoardSync, type SyncHandlers } from '../web/src/lib/sync.js';

const S = 'e2e';

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
function makeSync(session) {
  const state = {
    log: [],
    strokes: [],
    presence: 0,
    brokerUp: false,
    status: 'connecting',
    cursors: [],
    errors: [],
  };
  const handlers = {
    onSnapshot: (list) => { state.strokes = [...list]; state.log.push(`snapshot:${list.length}`); },
    onStroke: (s) => { state.strokes = [...state.strokes, s]; state.log.push(`stroke:${s.id}`); },
    onClear: () => { state.strokes = []; state.log.push('clear'); },
    onPresence: (n) => { state.presence = n; state.log.push(`presence:${n}`); },
    onBroker: (up) => { state.brokerUp = up; state.log.push(`broker:${up ? 'up' : 'down'}`); },
    onCursor: (c) => { state.cursors = [...state.cursors, c]; },
    onError: (msg) => { state.errors.push(msg); state.log.push(`error:${msg}`); },
    onStatus: (st) => { state.status = st; },
  };
  const sync = new BoardSync(session, handlers);
  sync.state = state;
  return { sync, state };
}

const has = (state, id) => state.strokes.some((x) => x.id === id);
const waitUntil = (cond, what, ms = 10_000) =>
  new Promise((resolve, reject) => {
    const end = Date.now() + ms;
    const tick = () => {
      if (cond()) return resolve();
      if (Date.now() >= end) return reject(new Error(`timeout: ${what}`));
      setTimeout(tick, 30);
    };
    tick();
  });

const strokeOf = (id) => (m) => m.t === 'stroke' && m.d?.id === id;
const isEvilError = (m) => m.t === 'error' && /invalid session id/.test(m.msg ?? '');

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
let passed = 0;
const pass = (msg) => { passed += 1; console.log(`PASS ${msg}`); };
const fail = (e) => { console.error(`FAIL ${e.message ?? e}`); };

try {
  const bell = await spawnBell({ serverId: 'bdraw-e2e' });
  process.env.BD_BROKER_WS = `ws://127.0.0.1:${bell.ports.ws}/bwp`;
  delete process.env.BD_TOKEN;
  console.log(`e2e: bell on :${bell.ports.tcp} (ws :${bell.ports.ws}) — browser-direct, no relay`);

  // 1. two browsers join
  const a = makeSync(S);
  a.sync.connect();
  await waitUntil(() => a.state.brokerUp && a.state.status === 'open', 'A open');
  pass('A joined');

  const b = makeSync(S);
  b.sync.connect();
  await waitUntil(() => b.state.brokerUp && b.state.status === 'open', 'B open');
  await waitUntil(() => a.state.presence === 2 && b.state.presence === 2, 'presence 2');
  pass('B joined, both see presence 2');

  // 2. A draws — the round trip THROUGH THE BROKER must return it to A and B
  a.sync.sendStroke({ id: 'a1', u: 'a', c: '#ff0000', w: 4, p: [10, 10, 200, 120] });
  await waitUntil(() => has(a.state, 'a1') && has(b.state, 'a1'), 'a1 on both boards');
  pass('stroke a1 round-tripped via bell serve to both browsers');

  b.sync.sendStroke({ id: 'b1', u: 'b', c: '#00ff00', w: 6, p: [400, 300, 500, 500] });
  await waitUntil(() => has(a.state, 'b1'), 'A delivery of b1');
  pass('stroke b1 delivered cross-client');

  // 3. a late joiner gets the full board via peer snapshot (A is the oldest member)
  const c = makeSync(S);
  c.sync.connect();
  await waitUntil(() => has(c.state, 'a1') && has(c.state, 'b1'), 'C snapshot of 2 strokes');
  pass('late joiner C received the full board (2 strokes)');

  // 4. clear wipes every joiner's board
  a.sync.sendClear();
  await waitUntil(
    () => b.state.strokes.length === 0 && c.state.strokes.length === 0,
    'B/C clear',
  );
  pass('clear reached all browsers');

  // 5. fresh joiner sees the cleared board
  const d = makeSync(S);
  d.sync.connect();
  await waitUntil(() => d.state.strokes.length === 0 && d.state.status === 'open', 'D empty board');
  pass('fresh joiner D sees a cleared board');

  // 6. hostile session frames riding a real subject are rejected loudly, board untouched
  const evil = await BellowsClient.connect(process.env.BD_BROKER_WS, {
    clientId: 'e2e-hostile',
  });
  const errPromise = waitUntil(
    () => a.state.errors.some((m) => /invalid session id/.test(m)),
    'A onError for hostile frame',
  );
  evil.publish(
    `draw.${S}.events`,
    new TextEncoder().encode(JSON.stringify({ t: 'stroke', s: '../evil', d: { id: 'x' } })),
  );
  await errPromise;
  await evil.close('done');
  if (has(a.state, 'x') || a.state.strokes.length !== 0) throw new Error('hostile stroke mutated the board');
  pass('hostile session id rejected');

  // 7. (new) session isolation: a clear in one session never touches another
  const e = makeSync('other');
  e.sync.connect();
  await waitUntil(() => e.state.brokerUp, 'E open');
  e.sync.sendStroke({ id: 'iso1', u: 'e', c: '#0000ff', w: 4, p: [3, 3] });
  await waitUntil(() => has(e.state, 'iso1'), 'E echo');
  a.sync.sendClear();
  await waitUntil(() => a.state.strokes.length === 0 && has(e.state, 'iso1'), 'alpha clear, beta intact');
  e.sync.sendClear();
  await waitUntil(() => e.state.strokes.length === 0, 'beta cleared');
  pass('session isolation: alpha clear does not clear beta');

  // 8. (new) broker SIGTERM restart → auto-reconnect + snapshot re-sync, strokes flow again
  const preRestart = { id: 'pre-restart', u: 'a', c: '#ff0000', w: 4, p: [5, 5, 50, 50] };
  a.sync.sendStroke(preRestart);
  await waitUntil(() => has(a.state, 'pre-restart'), 'A echo pre-restart');
  await bell.stopGracefully(5000);
  await waitUntil(() => !a.state.brokerUp, 'A broker down');
  const bell2 = await spawnBell({ port: bell.ports.tcp, wsPort: bell.ports.ws, serverId: 'bdraw-e2e' });
  await waitUntil(
    () => a.state.brokerUp && a.state.status === 'open' && has(a.state, 'pre-restart'),
    'A re-synced after restart',
    20_000,
  );
  a.sync.sendStroke({ id: 'post-restart', u: 'a', c: '#00ff00', w: 4, p: [9, 9, 90, 90] });
  await waitUntil(() => has(a.state, 'post-restart'), 'post-restart echo');
  void bell2;
  pass('broker SIGTERM restart → auto-reconnect + snapshot re-sync');

  a.sync.close();
  b.sync.close();
  c.sync.close();
  d.sync.close();
  e.sync.close();

  console.log(`E2E PASS: ${passed}/${passed} checks`);
} catch (err) {
  fail(err);
  console.log(`E2E FAILED (${passed} passed before the failure)`);
  process.exitCode = 1;
} finally {
  await cleanupAllSpawned();
}
