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
 * traffic arrives on that single subscription, aliases make each session's
 * publishes a 12-byte fixed prefix + payload, and a second relay joining the
 * mesh (M9) is all it takes to bridge sessions across hosts.
 *
 * Write path: browser → relay → publish → broker → DELIVER → store+broadcast.
 * The store is fed only by the DELIVER leg (one source of truth); the
 * originating browser receives its own stroke back and dedupes by stroke id.
 *
 * Run: BELLOW_HOST/BELLOW_PORT/WS_PORT env, defaults 127.0.0.1:4222 / :8080.
 */
import { WebSocketServer, WebSocket, type ServerOptions } from 'ws';
import { BellowsClient } from 'bellows-ts';
import { isSession, validateRelayEvent, validateStroke, type Stroke } from './proto.js';
import { SessionStore } from './store.js';

const BELLOW_HOST = process.env.BELLOW_HOST ?? '127.0.0.1';
const BELLOW_PORT = Number(process.env.BELLOW_PORT ?? 4222);
const WS_PORT = Number(process.env.WS_PORT ?? 8080);
const WILDCARD = 'draw.>';
const subject = (s: string): string => `draw.${s}.events`;

const store = new SessionStore<WebSocket>();

function sendError(ws: WebSocket, msg: string): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: 'error', msg }));
}

function broadcast(s: string, obj: unknown): void {
  const data = JSON.stringify(obj);
  for (const m of store.members(s)) {
    if (m.readyState === WebSocket.OPEN) m.send(data);
  }
}

// ---------------------------------------------------------------------------
// Broker leg: one connection, one wildcard subscription feeds every session.
// ---------------------------------------------------------------------------
const client = await BellowsClient.connect(BELLOW_HOST, BELLOW_PORT, {
  clientId: 'bellows-draw-relay',
});

client.subscribe(WILDCARD, (msg) => {
  try {
    const evt = validateRelayEvent(JSON.parse(Buffer.from(msg.payload).toString('utf8')));
    if (!evt) return; // a peer relay should never send garbage; drop loudly-silently
    if (evt.t === 'stroke') {
      store.addStroke(evt.s, evt.d);
      broadcast(evt.s, { t: 'stroke', s: evt.s, d: evt.d });
    } else {
      store.clear(evt.s);
      broadcast(evt.s, { t: 'clear', s: evt.s });
    }
  } catch {
    // malformed JSON on a valid subject: ignore — do not crash the pump
  }
});

client.onDisconnect((info) => {
  console.error(`relay: bellows link closed (${info.reasonName ?? 'transport'}) — ` +
    `browsers will get 'broker unreachable'. Restart the relay (auto-reconnect is a TODO in bellows-ts).`);
});

// ---------------------------------------------------------------------------
// WebSocket leg
// ---------------------------------------------------------------------------
const wss = new WebSocketServer({ port: WS_PORT } satisfies ServerOptions);

wss.on('connection', (ws) => {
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
        const strokes = store.join(m.s, ws);
        ws.send(JSON.stringify({ t: 'snapshot', s: m.s, strokes }));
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
        try {
          client.publish(subject(m.s), Buffer.from(JSON.stringify({ t: 'stroke', s: m.s, d })));
        } catch {
          sendError(ws, 'broker unreachable — stroke not sent');
        }
        return;
      }
      case 'clear': {
        if (!isSession(m.s) || store.sessionOf(ws) !== m.s) {
          sendError(ws, 'join the session first');
          return;
        }
        try {
          client.publish(subject(m.s), Buffer.from(JSON.stringify({ t: 'clear', s: m.s })));
        } catch {
          sendError(ws, 'broker unreachable — clear not sent');
        }
        return;
      }
      default:
        sendError(ws, 'unknown message type');
    }
  });

  ws.on('close', () => {
    const s = store.leave(ws);
    if (s) broadcast(s, { t: 'presence', s, n: store.count(s) });
  });
});

console.log(
  `bellows-draw relay: ws :${WS_PORT} → bellows ${BELLOW_HOST}:${BELLOW_PORT} (sub ${WILDCARD})`,
);
