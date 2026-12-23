# bellows-draw

An interactive shared drawing board — the sample app for
[`bellows-ts`](https://github.com/patrikpop10/bellows-ts), the TypeScript client
for the [Bellows](https://github.com/patrikpop10/bellows) messaging broker.

Vue 3 + Vite front end, strokes synced live between every browser in a
**session**. Sessions are shareable by URL — open the link, same board.

## Architecture

```
browser (Vue 3 + bellows-ts, BWP over WebSocket)
   │  ws:// (or wss:// behind TLS)
   ▼
bell serve --ws-port   ──mesh──▶ other bell nodes
```

**No relay process.** Since `bell` v0.2.0 the broker speaks BWP natively over
WebSocket (`--ws-port`), so the browser connects directly with the
[`bellows-ts`](https://github.com/patrikpop10/bellows-ts) client (opt-in
`autoReconnect` replays subscriptions with their original sids after every
reconnect; a client-side heartbeat detects dead servers).

Sessions map to Bellows subjects (grammar enforced by
`server/proto.ts`'s `isSession` — lowercase alphanumerics + hyphen, ≤32 chars):

| Subject | Carries | Why |
|---|---|---|
| `draw.<session>.events` | strokes + clears | the durable board record (Phase 2 Streams will record exactly `draw.*.events`) |
| `draw.<session>.cursor` | live pointers (30 Hz) | ephemeral, never stored, kept off `.events` |
| `draw.<session>.presence` | join/heartbeat/bye | decentralized membership — peers expire after 15 s, count includes self |
| `draw.<session>.snapshot` | late-joiner board via request/reply | deterministic oldest-peer responder; Phase 2 Streams replay takes over |

Invariants (same as always, now enforced in `web/src/lib/sync.ts`):

- **The store is fed only by broker DELIVERs** — what the store holds is what
  every peer converges on; peer snapshots are served from the store.
- **Your own publishes echo back** and are deduped by stroke id.
- **Strokes drawn while the broker link is down are NOT queued** — the UI says
  so (legacy toast), exactly like before.
- **Hostile frames are loud but non-destructive**: a payload whose session id
  fails `isSession` raises the error toast and is dropped; malformed payloads
  on a valid session drop quietly (never toast at 30 Hz).
- **Reconnects replay, never re-subscribe**: bellows-ts replays `SUB`s with the
  original sids; BoardSync re-announces presence, re-runs the `ping()`
  registration barrier, and re-requests the peer snapshot (merged by stroke id,
  so confirmed strokes survive).

## Run it

```bash
# 1. a WS-enabled broker (bell v0.2.0+)
bell serve --port 4222 --ws-port 4225

# 2. the app (Vite on :5173, proxying /bwp → :4225)
npm install
npm run dev
```

`BELLOW_WS_TARGET` overrides the dev-proxy target. `?broker=ws://…` and
`?token=…` URL params override the broker URL and auth token per tab; with
`bell serve --token` the token flows from the URL/sessionStorage.

Production: `npm run build` → serve `dist/` from one origin that proxies
`/bwp` to `127.0.0.1:4225` with `Upgrade`/`Connection` headers (nginx/Caddy
snippet mirrors `bellows/docs/OPS.md`; prefer `--ws-origins` allowlists and
`wss://` TLS there).

## Tests

```bash
npm run typecheck     # tsc (server+tests) && vue-tsc (web)
npm test              # 35 unit tests (baseline proto/store suites byte-untouched)
npm run e2e           # 5 real BoardSync clients vs a spawned isolated bell (10 checks)
npm run test:browser  # real Chromium UI e2e (vite preview + spawned bell; 6 tests)
BELL_BIN=<bell> npx vitest run --config vitest.live.config.ts   # live sync/restart tests
```

`npm run test:browser` builds, serves `dist/` through `vite preview` (same-origin
`/bwp` proxy), spawns its own isolated `bell serve --ws-port`, and drives two
real browser contexts plus invalid-session fallback, presence, cursor, toolbar
and broker-restart scenarios. Locally it reuses an existing Chromium install
(`PLAYWRIGHT_BROWSERS_PATH` is honoured; a sibling `bellows-ts` local browser
dir is picked up automatically, so nothing is downloaded into `~/.cache`).
CI runs `npx playwright install --with-deps chromium` before the suite.
