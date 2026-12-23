# bellows-draw

An interactive shared drawing board — the sample app for
[`bellows-ts`](https://github.com/patrikpop10/bellows-ts), the TypeScript client
for the [Bellows](https://github.com/patrikpop10/bellows) messaging broker.

Vue 3 + Vite front end, strokes synced live between every browser in a
**session**. Sessions are shareable by URL — open the link, same board.

## Architecture

```
browser ──ws──▶ relay ──BWP/TCP──▶ bell serve ──mesh──▶ other relays
 (Vue 3)        (Node,             (the broker;
                 bellows-ts)        M9 clustering bridges hosts)
```

Browsers cannot open raw TCP, and BWP is a TCP protocol — so the relay is the
browser's door: it connects to `bell serve` with the **bellows-ts** client and
bridges WebSocket ⇄ BWP. Everything else is the broker's job:

- **A session is a Bellows subject.** Session `abc` lives on `draw.abc.events`.
- **The relay subscribes once with the wildcard `draw.>`** — every session's
  traffic arrives on that single subscription.
- **Sharing = the URL.** `?session=<id>` is the whole state; two browsers on
  the same session id are on the same board, wherever they are. Bare `/` lands
  on the shared `default` session, so a second tab on the base URL joins it too.
- **Broker restarts don't wedge the relay.** The relay redials `bell serve` with
  backoff, replays `SUB draw.>` on every reconnect, and tells browsers
  `{t:'broker',up}` so the header shows `reconnecting broker` instead of a false `open`.
- **The broker is the source of truth.** Strokes are stored/broadcast only on
  the DELIVER leg; your own publish echoes back and is deduped by stroke id.
- **Live progress, not just pointer-up.** Your stroke draws locally at pointer
  rate on an overlay canvas and streams at ~30 Hz to peers with cumulative
  points. Peers and the store upsert by stroke id (in place, draw order kept),
  so a lost live frame self-heals on the next update and pointer-up sends the
  final stroke. Late joiners see strokes already in progress.
- **Mesh-ready.** A second relay joining a Bellows mesh (M9) bridges sessions
  across hosts — the relay code doesn't change.

## Run it

```bash
# 1. the broker (one-time install, ~1.5 MB native binary)
curl -fsSL https://raw.githubusercontent.com/patrikpop10/bellows/main/scripts/install.sh | bash
bell serve --port 4222

# 2. the sample
npm install
npm run dev        # relay on :8080 + vite on :5173 (/ws is proxied)
```

Open http://localhost:5173 — you land on the shared `default` session (pass
`?session=<id>` for a separate board). Open a second tab or browser on the same
URL to draw together, or click the session chip to copy the invite link. Colors,
widths, eraser, clear; presence count and broker status in the header. Set your
name in the header box: peers see a labelled, colored pointer following your
cursor live (each person gets a stable pointer color; positions ride
`draw.<session>.events` like strokes, best-effort and never stored in
snapshots; idle pointers fade after 5 s).

### Configuration (env, relay)

| var | default | |
|---|---|---|
| `BELLOW_HOST` | `127.0.0.1` | broker host |
| `BELLOW_PORT` | `4222` | broker BWP port |
| `WS_PORT` | `8080` | relay WebSocket port |

## Production shape

`npm run build` → static files in `dist/`. Serve `dist/` and the relay behind
one origin that proxies `/ws` to `:8080`. Browsers on https need `wss://` —
terminate TLS at the edge (caddy/nginx); the broker itself stays plaintext BWP
until native WS support lands in Bellows (this relay is exactly what that
feature will make unnecessary).

## Tests

```bash
npm test     # unit: protocol validation, session store (vitest)
npm run e2e  # full chain: needs `bell serve` + relay running
```

CI runs both plus `vite build` — and the `e2e` job starts a real released
`bell serve` + relay in the runner and plays five scripted browsers against
them (join, presence, stroke round trip through the broker, late-joiner
snapshot, clear fan-out, hostile session id rejection).

## Layout

```
server/relay.ts      WS ⇄ BWP bridge (bellows-ts client, wildcard sub draw.>)
server/store.ts      per-session board state (fed only by DELIVER legs)
server/proto.ts      message validation — loud rejection at the door
web/src/App.vue      session from URL, sync wiring, presence/status
web/src/components/  DrawCanvas (two-canvas live rendering), Toolbar
web/src/lib/sync.ts  WebSocket client with reconnect backoff
web/src/lib/strokes.ts  stroke model + quadratic-midpoint smoothing
scripts/e2e.mjs      the whole-chain gate described above
```
