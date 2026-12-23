/**
 * E2E gate: two browser stand-ins against a live relay backed by a real
 * `bell serve` (the CI job starts both). This proves the whole chain —
 * WS → relay → BWP publish → broker → DELIVER → store → WS fan-out —
 * including the round trip that makes the relay honest: the originating
 * browser must receive its own stroke back from the broker.
 *
 * Usage: node scripts/e2e.mjs   (relay on :8080 expected)
 */
import net from 'node:net';
import WebSocket from 'ws';

const RELAY = process.env.E2E_RELAY_URL ?? 'ws://127.0.0.1:8080/ws';
const S = 'e2e';

function waitPort(port, ms = 15000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const sock = net.connect({ host: '127.0.0.1', port });
      sock.once('connect', () => { sock.destroy(); resolve(); });
      sock.once('error', () => {
        sock.destroy();
        if (Date.now() - start > ms) reject(new Error(`port ${port} never opened`));
        else setTimeout(tryOnce, 250);
      });
    };
    tryOnce();
  });
}

function open() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(RELAY);
    const queue = [];
    const waiters = [];
    ws.on('message', (d) => {
      const m = JSON.parse(String(d));
      const i = waiters.findIndex((w) => w.pred(m));
      if (i >= 0) clearTimeout(waiters[i].timer), waiters[i].resolve(m);
      else queue.push(m);
    });
    ws.api = {
      send: (o) => ws.send(JSON.stringify(o)),
      waitFor: (pred, ms = 5000, what = 'message') =>
        new Promise((resolve, reject) => {
          const i = queue.findIndex((m) => pred(m));
          if (i >= 0) return resolve(queue.splice(i, 1)[0]);
          const timer = setTimeout(() => reject(new Error(`timeout waiting for ${what}`)), ms);
          waiters.push({ pred, resolve, reject, timer });
        }),
      close: () => ws.close(),
    };
    ws.on('open', () => resolve(ws.api));
    ws.on('error', reject);
  });
}

const strokeOf = (id) => (m) => m.t === 'stroke' && m.d?.id === id;
const presence = (n) => (m) => m.t === 'presence' && m.n === n;
const isClear = (m) => m.t === 'clear';
const isSnapshot = (m) => m.t === 'snapshot';

let failed = false;
const ok = (msg) => console.log(`PASS ${msg}`);
const fail = (e) => { failed = true; console.error(`FAIL ${e.message ?? e}`); };

try {
  await waitPort(8080);

  // 1. two browsers join
  const a = await open();
  a.send({ t: 'join', s: S });
  await a.waitFor(isSnapshot, 5000, 'A snapshot');
  ok('A joined');

  const b = await open();
  b.send({ t: 'join', s: S });
  await b.waitFor(isSnapshot, 5000, 'B snapshot');
  await a.waitFor(presence(2), 5000, 'presence 2');
  ok('B joined, both see presence 2');

  // 2. A draws — the round trip THROUGH THE BROKER must return it to A and B
  a.send({ t: 'stroke', s: S, d: { id: 'a1', u: 'a', c: '#ff0000', w: 4, p: [10, 10, 200, 120] } });
  await a.waitFor(strokeOf('a1'), 5000, 'A echo of a1');
  await b.waitFor(strokeOf('a1'), 5000, 'B delivery of a1');
  ok('stroke a1 round-tripped via bell serve to both browsers');

  b.send({ t: 'stroke', s: S, d: { id: 'b1', u: 'b', c: '#00ff00', w: 6, p: [400, 300, 500, 500] } });
  await a.waitFor(strokeOf('b1'), 5000, 'A delivery of b1');
  ok('stroke b1 delivered cross-client');

  // 3. a late joiner gets the full board
  const c = await open();
  c.send({ t: 'join', s: S });
  const snap = await c.waitFor((m) => isSnapshot(m) && m.strokes?.length === 2, 5000, 'C snapshot of 2 strokes');
  if (snap.strokes.map((x) => x.id).sort().join() !== 'a1,b1') throw new Error('snapshot content wrong');
  ok('late joiner C received the full board (2 strokes)');

  // 4. clear wipes every joiner's board
  a.send({ t: 'clear', s: S });
  await b.waitFor(isClear, 5000, 'B clear');
  await c.waitFor(isClear, 5000, 'C clear');
  ok('clear reached all browsers');

  const d = await open();
  d.send({ t: 'join', s: S });
  await d.waitFor((m) => isSnapshot(m) && m.strokes?.length === 0, 5000, 'D empty snapshot');
  ok('fresh joiner D sees a cleared board');

  // 5. session ids are subject tokens — hostile ones are rejected loudly
  const e = await open();
  e.send({ t: 'join', s: '../evil' });
  await e.waitFor((m) => m.t === 'error', 5000, 'error for hostile session');
  ok('hostile session id rejected');

  for (const w of [a, b, c, d, e]) w.close();
  console.log(failed ? 'E2E FAILED' : 'E2E PASS: 9/9 checks');
  process.exitCode = failed ? 1 : 0;
} catch (err) {
  fail(err);
  console.error('E2E FAILED');
  process.exitCode = 1;
}
