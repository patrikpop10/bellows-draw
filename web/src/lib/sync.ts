/**
 * Browser-direct Bellows sync — replaces the WS⇄BWP relay with the native
 * `bellows-ts` WebSocket transport straight into `bell serve --ws-port`.
 *
 * Subject layout per session `s` (session grammar = `isSession` in server/proto.ts):
 *   draw.<s>.events    durable board mutations: {t:'stroke'|'clear', s, d?} (validated by
 *                      `validateRelayEvent`; NO cursors here so Phase 2 Streams can record
 *                      `draw.*.events` without 30 Hz pointer noise)
 *   draw.<s>.cursor    ephemeral pointers: {t:'cursor', s, d} (validated; invalid = drop
 *                      quietly — never toast at 30 Hz)
 *   draw.<s>.presence  decentralized membership: {t:'presence', s, m, n, k:'join'|'hb'|'bye'}
 *                      — validated by a local validator (`validateRelayEvent` rejects
 *                      'presence' by design). Peers expire after 15 s; count includes self.
 *   draw.<s>.snapshot  peer snapshot over native BWP request/reply (late-joiner fallback in
 *                      Phase 1; Streams replay replaces it in M2.6)
 *
 * Board state invariants (identical to the legacy relay):
 *   - The `SessionStore` is fed ONLY by received broker events, so what the store holds is
 *     what every peer converes on; peer snapshots are served from the store.
 *   - Own publishes come back as broker DELIVERs; `App.vue` dedupes its own strokes by id.
 *   - Strokes/clear published while the link is down are NOT queued: they surface the legacy
 *     'broker unreachable — … not sent (reconnecting)' error toast, cursors drop silently.
 *   - Frames whose session id fails `isSession` are loud (onError) but non-destructive
 *     (dropped, board unchanged) — hostile-session e2e contract. Malformed payloads on a
 *     VALID session drop quietly (never toast at 30 Hz).
 *
 * `autoReconnect: true` in bellows-ts replays active subscriptions with their original sids —
 * so on reconnect we NEVER re-subscribe (that would duplicate deliveries); we re-announce
 * presence, re-run the `ping()` barrier (proves the replayed SUBs were processed before any
 * snapshot query rides the wire), and re-request the peer snapshot (merged by stroke id so
 * broker-confirmed local strokes survive).
 */
import {
  BellowsClient,
  RequestTimeoutError,
  type BellowsMessage,
} from 'bellows-ts';
import { StreamsClient } from 'bellows-ts/streams';
import {
  isSession,
  validateCursor,
  validateRelayEvent,
  validateStroke,
  type RelayEvent,
  type Stroke,
} from '../../../server/proto.js';
import { MAX_STROKES, SessionStore } from '../../../server/store.js';
import type { PeerCursor } from './strokes.js';

export type SyncStatus = 'connecting' | 'open' | 'closed';

export interface SyncHandlers {
  onSnapshot(strokes: Stroke[]): void;
  onStroke(s: Stroke): void;
  onClear(): void;
  onPresence(n: number): void;
  onBroker(up: boolean): void;
  onCursor(c: PeerCursor): void;
  onError(msg: string): void;
  onStatus(st: SyncStatus): void;
}

const CONNECT_RETRY_MS = 1000;
const CONNECT_RETRY_MAX_MS = 10_000;
const HEARTBEAT_MS = 5000;
const PEER_EXPIRY_MS = 15_000;
const SNAPSHOT_TIMEOUT_MS = 400;
const STREAMS_INFO_TIMEOUT_MS = 800;
const STREAMS_REPLAY_TIMEOUT_MS = 4500;
const STREAMS_REPLAY_MAX_MESSAGES = 500;
const STREAMS_API_PREFIX = '$STREAM.';
const STREAMS_DRAW_STREAM = 'DRAW';
const RECENT_EID_CAP = 4096;

const eventsSubject = (s: string): string => `draw.${s}.events`;
const cursorSubject = (s: string): string => `draw.${s}.cursor`;
const presenceSubject = (s: string): string => `draw.${s}.presence`;
const snapshotSubject = (s: string): string => `draw.${s}.snapshot`;

interface Peer {
  name: string;
  firstSeenMs: number;
  lastSeenMs: number;
}

function randomId(): string {
  const b = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(b, (x) => (x % 36).toString(36)).join('');
}

function unref(timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>): void {
  // Node/Vitest timers carry `unref`; browser ids are numbers, where the optional
  // call is a silent no-op. Keeps test processes from lingering on our heartbeats.
  (timer as { unref?: () => void }).unref?.();
}

/** Browser storage/location surface, cast so the DOM-less root tsconfig (tests+server
 * program pulls this file in via the test import) typechecks identically to vue-tsc. */
function browserWindow(): {
  location?: { href: string; protocol: string; search: string };
  sessionStorage?: { getItem(k: string): string | null };
} {
  return globalThis as typeof globalThis & {
    location?: { href: string; protocol: string; search: string };
    sessionStorage?: { getItem(k: string): string | null };
  };
}

/** Broker URL + token resolution, lazily (browser: URL params; node tests: env). */
export function resolveBrokerConfig(): { url: string; token?: string } {
  const win = browserWindow();
  if (win.location !== undefined) {
    const params = new URLSearchParams(win.location.search);
    const raw = params.get('broker') ?? '/bwp';
    const url = new URL(raw, win.location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const token = win.sessionStorage?.getItem('bd-token') ?? undefined;
    return { url: url.toString(), token };
  }
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  const url = env?.BD_BROKER_WS ?? 'ws://127.0.0.1:4222/bwp';
  const token = env?.BD_TOKEN ?? undefined;
  return { url, token };
}

/** Streams auto-detect config: browser `?streams=0` + `?api-token=`, Node env
 * `BD_STREAMS=0` / `BD_API_TOKEN`. Detection is enabled by default; the server's own short
 * `$STREAM.INFO` timeout falls back to the Phase 1 peer-snapshot path when Streams is absent. */
export function resolveStreamsConfig(): { enabled: boolean; apiToken?: string } {
  const win = browserWindow();
  if (win.location !== undefined) {
    const params = new URLSearchParams(win.location.search);
    if (params.get('streams') === '0') return { enabled: false };
    const token = params.get('api-token') ?? win.sessionStorage?.getItem('bd-api-token') ?? undefined;
    return { enabled: true, apiToken: token };
  }
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  if (env?.BD_STREAMS === '0') return { enabled: false };
  return { enabled: true, apiToken: env?.BD_API_TOKEN ?? undefined };
}

type WireEvent = RelayEvent & { eid?: string };
interface BufferedBoardEvent {
  evt: RelayEvent;
  eid?: string;
}

export class BoardSync {
  private client: BellowsClient | null = null;
  private closedByUs = false;
  /** Set once the FIRST session reaches 'open' (not on every reconnect). */
  private everOpen = false;
  private dialTimer: ReturnType<typeof setTimeout> | null = null;
  private hbTimer: ReturnType<typeof setInterval> | null = null;
  private disposeFns: Array<() => void> = [];

  /** Decentralized presence: other members only (self is implicit in the count). */
  private peers = new Map<string, Peer>();
  /** Own member id: per-tab (a second tab of the same browser is its own member). */
  private readonly memberId = randomId();
  /** Display name, learned from cursor frames (`d.n`) and carried by presence beats. */
  private name = '';
  private nameDirty = true;

  /** Own join timestamp: responders compare it against their own join time so exactly the
   * oldest live member answers a snapshot request (ties broken by member id). */
  private joinedAtMs = 0;
  /** Streams replay state: while `replaying`, live events are buffered and applied after replay
   * for replay+live convergence; a bounded recent-eid set dedupes replay/buffered/live overlap. */
  private streamsMode = false;
  private replaying = false;
  private bufferedEvents: BufferedBoardEvent[] = [];
  private recentEids = new Set<string>();
  private recentEidOrder: string[] = [];
  private eventCounter = 0;
  /** Board state — fed ONLY by received broker events (relay.ts invariant). */
  private readonly store = new SessionStore<string>();
  /** Self member id inside the store room: `join` is idempotent per member and returns a
   * COPY of the strokes — the documented read idiom for a membership-shaped store. */
  private readBoard(): Stroke[] {
    return this.store.join(this.session, this.memberId); // (session, member) — idempotent read
  }
  private sids = new Map<string, number>();

  constructor(
    private readonly session: string,
    private readonly h: SyncHandlers,
  ) {}

  connect(): void {
    this.closedByUs = false;
    this.dialLoop();
  }

  // ---------------------------------------------------------------- dial loop

  /**
   * `BellowsClient.connect()` is single-attempt by design (autoReconnect covers link
   * LOSS after WELCOME, not initial dial) — so the UI-level retry loop lives here,
   * exactly like the legacy BoardSync dialed `/ws` forever.
   */
  private async dialLoop(): Promise<void> {
    let attempt = 0;
    while (!this.closedByUs) {
      this.h.onStatus('connecting');
      const { url, token } = resolveBrokerConfig();
      try {
        const client = await BellowsClient.connect(url, {
          clientId: `bellows-draw-${randomId()}`,
          token,
          autoReconnect: true,
          connectTimeoutMs: 4000,
        });
        if (this.closedByUs) {
          void client.close('browser closed during dial').catch(() => {});
          return;
        }
        this.client = client;
        this.wireClient(client);
        await this.startSession(client);
        return;
      } catch (err) {
        this.h.onStatus('closed');
        const delay = Math.min(CONNECT_RETRY_MS * 2 ** Math.min(attempt, 4), CONNECT_RETRY_MAX_MS);
        attempt += 1;
        this.h.onError(
          `broker unreachable — ${err instanceof Error ? err.message : String(err)}`,
        );
        await this.sleep(delay);
      }
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.dialTimer = setTimeout(resolve, ms);
      if (this.dialTimer) unref(this.dialTimer);
    });
  }

  // ---------------------------------------------------------------- session setup

  private wireClient(client: BellowsClient): void {
    this.disposeFns.push(client.onReconnecting(() => {
      // Exact legacy UI contract: keep status 'open' but flip the broker flag, so the
      // header shows 'reconnecting broker' + the paused-sharing toast.
      this.h.onBroker(false);
      if (this.everOpen) this.h.onStatus('open');
    }));
    this.disposeFns.push(client.onReconnected(() => {
      void this.onReconnected(client);
    }));
    void client.closed.then((info) => {
      // Terminal close (broker SHUTDOWN with retries exhausted, protocol violation, …).
      if (!this.closedByUs) {
        this.stopSessionTimers();
        this.h.onBroker(false);
        this.h.onStatus('closed');
        this.h.onError(`connection closed (${info.reasonName ?? 'link lost'})`);
      }
    });
    // `closed` always resolves; keep a defensive catch so nothing can surface as unhandled.
    client.closed.catch(() => {});
  }

  private async startSession(client: BellowsClient): Promise<void> {
    const streamsCfg = resolveStreamsConfig();
    if (streamsCfg.enabled) {
      // Buffer from the moment subscriptions exist (including the short INFO auto-detect window)
      // so concurrent live writes are ordered after replay and deduped by eid instead of inserted
      // ahead of historical records.
      this.replaying = true;
      this.bufferedEvents = [];
    }
    const onEvents = (msg: BellowsMessage): void => this.onBoardEvent(msg);
    const onCursor = (msg: BellowsMessage): void => this.onCursorFrame(msg);
    const onPresence = (msg: BellowsMessage): void => this.onPresenceFrame(msg);
    const onSnapshotReq = (msg: BellowsMessage): void => this.onSnapshotRequest(msg);

    this.sids.set('events', client.subscribe(eventsSubject(this.session), onEvents).sid);
    this.sids.set('cursor', client.subscribe(cursorSubject(this.session), onCursor).sid);
    this.sids.set('presence', client.subscribe(presenceSubject(this.session), onPresence).sid);
    this.sids.set('snapshot', client.subscribe(snapshotSubject(this.session), onSnapshotReq).sid);

    // Registration barrier: frames are processed in order, so a PONG AFTER the SUB frames
    // proves every subscription is registered server-side before we announce readiness or
    // query peers — no at-most-once publish-before-sub races.
    await client.ping();

    this.joinedAtMs = Date.now();
    this.streamsMode = false;
    if (streamsCfg.enabled) {
      let replayed = false;
      try {
        replayed = await this.tryStreamsReplay(client, streamsCfg.apiToken);
      } catch (err) {
        if (this.closedByUs) return;
        throw err;
      }
      if (this.closedByUs) return;
      if (replayed) {
        this.streamsMode = true;
        this.replaying = false;
        this.drainBufferedToStore();
        this.h.onSnapshot(this.readBoard());
        this.h.onStatus('open');
        this.h.onBroker(true);
        this.h.onPresence(this.liveMemberCount());
        this.everOpen = true;
        this.startPresence(client);
        return;
      }
    }
    if (this.closedByUs) return;
    this.replaying = false;
    this.drainBufferedToStore();
    this.h.onSnapshot(this.readBoard());
    this.h.onStatus('open');
    this.h.onBroker(true);
    this.h.onPresence(this.liveMemberCount()); // self counts: a lone tab is "1 online", never 0
    this.everOpen = true;

    this.startPresence(client);
    await this.requestPeerSnapshot(client);
  }

  // ---------------------------------------------------------------- Streams replay (M2.6)

  private nextEventId(): string {
    this.eventCounter += 1;
    return `${this.memberId}-${Date.now().toString(36)}-${this.eventCounter.toString(36)}`;
  }

  private rememberEid(eid: string): boolean {
    if (this.recentEids.has(eid)) return false;
    this.recentEids.add(eid);
    this.recentEidOrder.push(eid);
    if (this.recentEidOrder.length > RECENT_EID_CAP) {
      const old = this.recentEidOrder.shift();
      if (old !== undefined) this.recentEids.delete(old);
    }
    return true;
  }

  private extractEid(parsed: unknown): string | undefined {
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const v = (parsed as { eid?: unknown }).eid;
    return typeof v === 'string' && v.length > 0 ? v.slice(0, 128) : undefined;
  }

  private applyEvent(evt: RelayEvent, eid: string | undefined, notify: boolean): boolean {
    if (eid !== undefined && !this.rememberEid(eid)) return false;
    if (evt.t === 'stroke') {
      this.store.addStroke(evt.s, evt.d);
      if (notify) this.h.onStroke(evt.d);
      return true;
    }
    if (evt.t === 'clear') {
      this.store.clear(evt.s);
      if (notify) this.h.onClear();
      return true;
    }
    return false; // cursors never ride .events
  }

  private drainBufferedToStore(): void {
    if (this.bufferedEvents.length === 0) return;
    const buffered = this.bufferedEvents;
    this.bufferedEvents = [];
    for (const item of buffered) this.applyEvent(item.evt, item.eid, false);
  }

  private parseReplayEvent(payload: Uint8Array): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(payload));
    } catch {
      return;
    }
    const evt = validateRelayEvent(parsed);
    if (evt === null) {
      if (typeof parsed === 'object' && parsed !== null && 's' in parsed) {
        const s = (parsed as { s?: unknown }).s;
        if (!isSession(s)) this.h.onError('invalid session id in board event');
      }
      return;
    }
    if (evt.s !== this.session) return;
    this.applyEvent(evt, this.extractEid(parsed), false);
  }

  /** Auto-detect Streams (`$STREAM.INFO`, short timeout): if DRAW exists, replay this session's
   * `draw.<s>.events` from an ephemeral pull consumer into the fresh store while live events are
   * buffered, then delete the consumer. Returns false (caller falls back to peer snapshot) when
   * Streams is unreachable, lacks DRAW, or the API rejects the request. */
  private async tryStreamsReplay(client: BellowsClient, apiToken: string | undefined): Promise<boolean> {
    let streams: StreamsClient | null = new StreamsClient(client, {
      apiPrefix: STREAMS_API_PREFIX,
      apiToken,
    });
    let consumer: string | null = null;
    try {
      const info = await streams.info(STREAMS_INFO_TIMEOUT_MS);
      if (!info.streams.some((s) => s.name === STREAMS_DRAW_STREAM)) return false;
      consumer = `replay-${this.memberId}-${randomId()}`;
      await streams.createConsumer(
        STREAMS_DRAW_STREAM,
        consumer,
        { ephemeral: true, filterSubject: eventsSubject(this.session), start: 'first' },
        STREAMS_REPLAY_TIMEOUT_MS,
      );
      let ackSeq: bigint | undefined;
      for (;;) {
        const batch = await streams.fetch(STREAMS_DRAW_STREAM, consumer, {
          maxMessages: STREAMS_REPLAY_MAX_MESSAGES,
          ackSeq,
          expiresMs: 0,
          timeoutMs: STREAMS_REPLAY_TIMEOUT_MS,
        });
        for (const rec of batch.records) this.parseReplayEvent(rec.payload);
        if (batch.records.length === 0) break;
        ackSeq = batch.leaseTo;
      }
      return true;
    } catch (err) {
      if (this.closedByUs) return false;
      if (client.state !== 'open') throw err;
      return false;
    } finally {
      if (streams !== null && consumer !== null) {
        try {
          await streams.deleteConsumer(STREAMS_DRAW_STREAM, consumer, 1000);
        } catch {
          // best effort — server also reaps leaked ephemeral consumers on inactivity
        }
      }
    }
  }

  private async onReconnected(client: BellowsClient): Promise<void> {
    if (this.closedByUs) return;
    // bellows-ts already replayed our subscriptions with the ORIGINAL sids (before this
    // callback) — re-subscribing here would create duplicate sids and duplicate strokes.
    this.h.onBroker(true);
    if (this.everOpen) this.h.onStatus('open');
    this.publishPresence(client, 'join'); // announce again on the fresh session
    try {
      await client.ping(); // proves the replayed SUBs were processed on the new session
    } catch {
      return; // link dropped again — onReconnecting/onReconnected will follow
    }
    await this.requestPeerSnapshot(client);
  }

  // ---------------------------------------------------------------- board events

  private onBoardEvent(msg: BellowsMessage): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(msg.payload));
    } catch {
      return; // not JSON on a valid subject: ignore — do not crash the pump
    }
    const evt: RelayEvent | null = validateRelayEvent(parsed);
    if (evt === null) {
      if (typeof parsed === 'object' && parsed !== null && 's' in parsed) {
        const s = (parsed as { s?: unknown }).s;
        if (!isSession(s)) {
          // Hostile/wrong-session frame riding our subject: loud, non-destructive.
          this.h.onError('invalid session id in board event');
          return;
        }
      }
      return; // malformed payload on a VALID session: drop quietly
    }
    if (evt.s !== this.session) return;
    const eid = this.extractEid(parsed);
    if (this.replaying) {
      this.bufferedEvents.push({ evt, eid });
      return;
    }
    this.applyEvent(evt, eid, true);
    // cursors never ride .events (Phase 2 Streams: draw.*.events is strokes+clear only)
  }

  private onCursorFrame(msg: BellowsMessage): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(msg.payload));
    } catch {
      return;
    }
    const evt = validateRelayEvent(parsed);
    if (evt === null || evt.t !== 'cursor') return; // drop quietly — never toast at 30 Hz
    if (evt.s !== this.session) return;
    this.h.onCursor(evt.d);
  }

  // ---------------------------------------------------------------- presence

  private startPresence(client: BellowsClient): void {
    this.publishPresence(client, 'join');
    if (this.hbTimer !== null) return;
    this.hbTimer = setInterval(() => {
      if (this.closedByUs || this.client === null) return;
      const now = Date.now();
      const before = this.liveMemberCount();
      for (const [id, p] of this.peers) {
        if (now - p.lastSeenMs >= PEER_EXPIRY_MS) this.peers.delete(id);
      }
      if (this.client.state === 'open') this.publishPresence(this.client, 'hb');
      if (this.liveMemberCount() !== before) this.h.onPresence(this.liveMemberCount());
    }, HEARTBEAT_MS);
    unref(this.hbTimer);
  }

  private stopSessionTimers(): void {
    if (this.hbTimer !== null) {
      clearInterval(this.hbTimer);
      this.hbTimer = null;
    }
  }

  private liveMemberCount(): number {
    return this.peers.size + 1; // self counts, so 1 tab → 1 online (never 0)
  }

  private publishPresence(client: BellowsClient, kind: 'join' | 'hb' | 'bye'): void {
    try {
      client.publish(
        presenceSubject(this.session),
        new TextEncoder().encode(
          JSON.stringify({ t: 'presence', s: this.session, m: this.memberId, n: this.name, k: kind }),
        ),
      );
    } catch {
      // presence is best-effort: never surface at 30 Hz or during dial retries
    }
  }

  private onPresenceFrame(msg: BellowsMessage): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(msg.payload));
    } catch {
      return;
    }
    if (typeof parsed !== 'object' || parsed === null) return;
    const o = parsed as Record<string, unknown>;
    if (!isSession(o.s) || o.s !== this.session) return;
    if (typeof o.m !== 'string' || o.m.length === 0 || o.m.length > 64) return;
    if (typeof o.k !== 'string' || !['join', 'hb', 'bye'].includes(o.k)) return;
    const name = typeof o.n === 'string' ? o.n.slice(0, 24) : '';

    if (o.m === this.memberId) return; // own echo: self is always implicit in the count

    const now = Date.now();
    if (o.k === 'bye') {
      const had = this.peers.delete(o.m);
      if (had) this.h.onPresence(this.liveMemberCount());
      return;
    }
    const existing = this.peers.get(o.m);
    this.peers.set(o.m, {
      name: name || existing?.name || '',
      firstSeenMs: existing?.firstSeenMs ?? now,
      lastSeenMs: now,
    });
    this.h.onPresence(this.liveMemberCount());
  }

  // ---------------------------------------------------------------- snapshots

  private async requestPeerSnapshot(client: BellowsClient): Promise<void> {
    try {
      const reply = await client.request(
        snapshotSubject(this.session),
        new TextEncoder().encode(
          JSON.stringify({
            t: 'snapshot-req', s: this.session, m: this.memberId, j: this.joinedAtMs,
          }),
        ),
        SNAPSHOT_TIMEOUT_MS,
      );
      this.mergeSnapshot(reply);
    } catch (err) {
      if (err instanceof RequestTimeoutError) {
        // No peer answered (or only we are here): empty board fallback. Local strokes that
        // already round-tripped live in the store — surface them either way.
        this.h.onSnapshot(this.readBoard());
        return;
      }
      // Connection dropped mid-request: reconnect handling takes over.
    }
  }

  private mergeSnapshot(reply: BellowsMessage): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(reply.payload));
    } catch {
      return;
    }
    if (typeof parsed !== 'object' || parsed === null) return;
    const o = parsed as Record<string, unknown>;
    if (!isSession(o.s) || o.s !== this.session) return;
    if (!Array.isArray(o.strokes)) return;
    // Merge-by-id through the store's upsert: first-seen draw order preserved, capped at
    // MAX_STROKES, broker-confirmed local strokes never lost.
    for (const raw of o.strokes.slice(0, MAX_STROKES)) {
      const s = validateStroke(raw);
      if (s) this.store.addStroke(this.session, s);
    }
    this.h.onSnapshot(this.readBoard());
  }

  /** Deterministic responder: the OLDEST live member (first seen, member-id tiebreak)
   * answers so exactly one peer normally replies; the requester ignores its own echo. */
  private onSnapshotRequest(msg: BellowsMessage): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(msg.payload));
    } catch {
      return;
    }
    if (typeof parsed !== 'object' || parsed === null) return;
    const o = parsed as Record<string, unknown>;
    if (!isSession(o.s) || o.s !== this.session) return;
    if (o.t !== 'snapshot-req') return;
    if (typeof o.m !== 'string' || o.m === this.memberId) return; // own echo
    if (msg.replyTo === undefined) return;
    if (this.client === null) return;

    // Deterministic single responder: the OLDEST live member answers — comparing real join
    // timestamps (self: this.joinedAtMs; peers: first-seen; requester: carried in the frame,
    // unknown → not competing). Divergent peer views converge because everyone's own join
    // time is authoritative, and the requester dedupes by taking the first reply anyway.
    const requesterJoinedAt = typeof o.j === 'number' && Number.isFinite(o.j) ? o.j : Number.MAX_SAFE_INTEGER;
    const candidates: Array<{ id: string; joinedAt: number }> = [
      { id: this.memberId, joinedAt: this.joinedAtMs },
    ];
    for (const [id, p] of this.peers) candidates.push({ id, joinedAt: p.firstSeenMs });
    candidates.push({ id: o.m, joinedAt: requesterJoinedAt });
    candidates.sort((a, b) => a.joinedAt - b.joinedAt || (a.id < b.id ? -1 : 1));
    if (candidates[0]?.id !== this.memberId) return; // an older member's turn

    try {
      this.client.publish(
        msg.replyTo,
        new TextEncoder().encode(
          JSON.stringify({ t: 'snapshot', s: this.session, strokes: this.readBoard() }),
        ),
      );
    } catch {
      // another attempt will come from a reconnect or a later joiner
    }
  }

  // ---------------------------------------------------------------- public surface

  sendStroke(d: Stroke): void {
    const evt: WireEvent = { t: 'stroke', s: this.session, d, eid: this.nextEventId() };
    this.sendBoardEvent(evt, 'stroke');
  }

  sendClear(): void {
    const evt: WireEvent = { t: 'clear', s: this.session, eid: this.nextEventId() };
    this.sendBoardEvent(evt, 'clear');
  }

  private sendBoardEvent(evt: RelayEvent | WireEvent, what: 'stroke' | 'clear'): void {
    if (this.closedByUs) return; // post-close sends are silent no-ops (legacy BoardSync)
    const client = this.client;
    if (client === null || client.state !== 'open') {
      this.h.onError(`broker unreachable — ${what} not sent (reconnecting)`);
      return;
    }
    try {
      client.publish(eventsSubject(this.session), new TextEncoder().encode(JSON.stringify(evt)));
    } catch {
      this.h.onError(`broker unreachable — ${what} not sent (reconnecting)`);
    }
  }

  sendCursor(d: PeerCursor): void {
    if (this.closedByUs) return;
    if (this.name !== d.n) {
      this.name = d.n;
      this.nameDirty = true;
    }
    const client = this.client;
    if (client === null || client.state !== 'open') return; // best-effort ephemeral update
    try {
      client.publish(
        cursorSubject(this.session),
        new TextEncoder().encode(JSON.stringify({ t: 'cursor', s: this.session, d })),
      );
      if (this.nameDirty) {
        this.nameDirty = false;
        this.publishPresence(client, 'hb'); // rename: new name without re-counting
      }
    } catch {
      // link dropping: next cursor update rides the reconnected link
    }
  }

  close(): void {
    this.closedByUs = true;
    if (this.dialTimer !== null) {
      clearTimeout(this.dialTimer);
      this.dialTimer = null;
    }
    this.stopSessionTimers();
    const client = this.client;
    if (client !== null) {
      if (client.state === 'open') this.publishPresence(client, 'bye'); // flushes before close
      void client.close('browser closed board').catch(() => {});
      this.client = null;
    }
    for (const fn of this.disposeFns) fn();
    this.disposeFns = [];
    this.sids.clear();
    this.peers.clear();
    this.replaying = false;
    this.bufferedEvents = [];
    this.streamsMode = false;
  }
}
