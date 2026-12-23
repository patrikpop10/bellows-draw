/**
 * bellows-draw relay — the browser's door into BWP.
 *
 * Browsers cannot open raw TCP, and BWP is a TCP protocol, so this process
 * bridges WebSocket ⇄ BWP using the bellows-ts client:
 *
 *   browser ──ws──▶ relay ──BWP/TCP──▶ bell serve ──mesh──▶ other relays
 *
 * Sessions are Bellows subjects: session `abc` lives on `draw.abc.events`.
 * The relay subscribes ONCE with the wildcard `draw.>` — every session's
 * traffic arrives on that single subscription, and a second relay joining
 * the mesh (M9) is all it takes to bridge sessions across hosts.
 *
 * Write path: browser → relay → publish → broker → DELIVER → store+broadcast.
 * The store is fed only by the DELIVER leg (one source of truth); the
 * originating browser receives its own stroke back and dedupes by stroke id.
 *
 * Broker link resilience: bellows-ts deliberately has no auto-reconnect, so
 * this relay owns the reconnect loop — redials with backoff if the broker is
 * down at startup or restarts, replays `SUB draw.>` on every new connection,
 * and pushes `{t:'broker',up}` to browsers so they can tell live sync from a
 * paused board instead of staring at a misleading green 'open' dot.
 *
 * Run: BELLOW_HOST/BELLOW_PORT/WS_PORT env, defaults 127.0.0.1:4222 / :8080.
 */
import { WebSocketServer, WebSocket, type ServerOptions } from 'ws';
import { BellowsClient } from 'bellows-ts';
import {
  isSession, validateCursor, validateRelayEvent, validateStroke, type Stroke,
} from './proto.js';
import { SessionStore } from './store.js';

const BELLOW_HOST = process.env.BELLOW_HOST ?? '127.0.0.1';
const BELLOW_PORT = Number(process.env.BELLOW_PORT ?? 4222);
const WS_PORT = Number(process.env.WS_PORT ?? 8080);
const WILDCARD = 'draw.>';
const subject = (s: string): string => `draw.${s}.events`;

const store = new SessionStore<WebSocket>();
const sockets = new Set<WebSocket>();
let client: BellowsClient | null = null;
let brokerUp = false;

function sendJson(ws: WebSocket, obj: unknown): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

function sendError(ws: WebSocket, msg: string): void {
  sendJson(ws, { t: 'error', msg });
}

function broadcast(s: string, obj: unknown): void {
  for (const m of store.members(s)) sendJson(m, obj);
}

function setBrokerUp(up: boolean): void {
  if (brokerUp === up) return;
  brokerUp = up;
  for (const ws of sockets) sendJson(ws, { t: 'broker', up });
  console.log(`relay: broker ${up ? 'connected — draw.> subscribed' : 'disconnected — retrying'}`);
}

function onBrokerMessage(msg: { payload: Uint8Array }): void {
  try {
    const evt = validateRelayEvent(JSON.parse(Buffer.from(msg.payload).toString('utf8')));
    if (!evt) return; // a peer relay should never send garbage; drop
    if (evt.t === 'stroke') {
      store.addStroke(evt.s, evt.d);
      broadcast(evt.s, { t: 'stroke', s: evt.s, d: evt.d });
    } else if (evt.t === 'clear') {
      store.clear(evt.s);
      broadcast(evt.s, { t: 'clear', s: evt.s });
    } else {
      // Cursors are ephemeral: relay them to the session, never store them.
      broadcast(evt.s, { t: 'cursor', s: evt.s, d: evt.d });
    }
  } catch {
    // malformed JSON on a valid subject: ignore — do not crash the pump
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function runBrokerLoop(): Promise<void> {
  let attempt = 0;
  for (;;) {
    let c: BellowsClient;
    try {
      c = await BellowsClient.connect(BELLOW_HOST, BELLOW_PORT, {
        clientId: 'bellows-draw-relay',
      });
    } catch (err) {
      const delay = Math.min(500 * 2 ** Math.min(attempt++, 4), 5000);
      console.error(
        `relay: cannot reach bellows at ${BELLOW_HOST}:${BELLOW_PORT} ` +
          `(${err instanceof Error ? err.message : String(err)}) — retrying in ${delay}ms`,
      );
      await sleep(delay);
      continue;
    }

    try {
      c.subscribe(WILDCARD, onBrokerMessage);
    } catch (err) {
      console.error(
        `relay: SUB ${WILDCARD} failed (${err instanceof Error ? err.message : String(err)})`,
      );
      try {
        await c.close('subscribe failed');
      } catch {
        // link already gone
      }
      await sleep(500);
      continue;
    }

    client = c;
    attempt = 0;
    setBrokerUp(true);

    // `closed` is a promise resolved once by finishClose — even if the link
    // dropped before this line, awaiting it resolves immediately (no hang).
    const info = await c.closed;
    if (client === c) client = null;
    setBrokerUp(false);
    console.error(
      `relay: bellows link closed (${info.reasonName ?? 'transport'}) — reconnecting automatically`,
    );
    await sleep(500);
  }
}

function publishOrError(ws: WebSocket, s: string, evt: unknown, what: string): void {
  if (!client || !brokerUp) {
    sendError(ws, `broker unreachable — ${what} not sent (reconnecting)`);
    return;
  }
  try {
    client.publish(subject(s), Buffer.from(JSON.stringify(evt)));
  } catch {
    sendError(ws, `broker unreachable — ${what} not sent (reconnecting)`);
  }
}

// ---------------------------------------------------------------------------
// WebSocket leg (comes up immediately, even while the broker is unreachable)
// ---------------------------------------------------------------------------
const wss = new WebSocketServer({ port: WS_PORT } satisfies ServerOptions);

wss.on('error', (err) => {
  console.error(`relay: WebSocket server on :${WS_PORT} failed — ${err.message}`);
  process.exit(1);
});

wss.on('connection', (ws) => {
  sockets.add(ws);

  ws.on('message', (data) => {
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(String(data)) as Record<string, unknown>;
    } catch {
      sendError(ws, 'malformed JSON');
      return;
    }

    switch (m.t) {
      case 'join': {
        if (!isSession(m.s)) {
          sendError(ws, 'invalid session id (lowercase alphanumerics + hyphen, max 32)');
          return;
        }
        const prev = store.sessionOf(ws);
        const strokes = store.join(m.s, ws);
        sendJson(ws, { t: 'snapshot', s: m.s, strokes });
        sendJson(ws, { t: 'broker', up: brokerUp });
        if (prev && prev !== m.s) broadcast(prev, { t: 'presence', s: prev, n: store.count(prev) });
        broadcast(m.s, { t: 'presence', s: m.s, n: store.count(m.s) });
        return;
      }
      case 'stroke': {
        if (!isSession(m.s) || store.sessionOf(ws) !== m.s) {
          sendError(ws, 'join the session first');
          return;
        }
        const d: Stroke | null = validateStroke(m.d);
        if (!d) {
          sendError(ws, 'malformed stroke');
          return;
        }
        publishOrError(ws, m.s, { t: 'stroke', s: m.s, d }, 'stroke');
        return;
      }
      case 'clear': {
        if (!isSession(m.s) || store.sessionOf(ws) !== m.s) {
          sendError(ws, 'join the session first');
          return;
        }
        publishOrError(ws, m.s, { t: 'clear', s: m.s }, 'clear');
        return;
      }
      case 'cursor': {
        if (!isSession(m.s) || store.sessionOf(ws) !== m.s) return;
        const d = validateCursor(m.d);
        if (!d) return; // drop bad cursor frames quietly — never toast at 30 Hz
        if (!client || !brokerUp) return; // best-effort ephemeral update
        try {
          client.publish(subject(m.s), Buffer.from(JSON.stringify({ t: 'cursor', s: m.s, d })));
        } catch {
          // link dropping: next cursor update rides the reconnected link
        }
        return;
      }
      default:
        sendError(ws, 'unknown message type');
    }
  });

  ws.on('close', () => {
    sockets.delete(ws);
    const s = store.leave(ws);
    if (s) broadcast(s, { t: 'presence', s, n: store.count(s) });
  });
});

void runBrokerLoop();

console.log(
  `bellows-draw relay: ws :${WS_PORT} → bellows ${BELLOW_HOST}:${BELLOW_PORT} (sub ${WILDCARD})`,
);
