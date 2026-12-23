/**
 * Browser ⇄ relay WebSocket client. JSON messages per the relay protocol:
 *   out: {t:'join',s} {t:'stroke',s,d} {t:'clear',s} {t:'cursor',s,d}
 *   in:  {t:'snapshot',s,strokes} {t:'stroke',s,d} {t:'clear',s}
 *        {t:'cursor',s,d} {t:'presence',s,n} {t:'broker',up} {t:'error',msg}
 *
 * Reconnects with capped exponential backoff (the relay also reconnects its
 * broker leg and reports it via {t:'broker',up}). Each attempt has a connect
 * timeout so a stalled handshake can never wedge the UI in 'connecting'.
 */
import type { PeerCursor, Stroke } from './strokes.js';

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

const CONNECT_TIMEOUT_MS = 4000;

export class BoardSync {
  private ws: WebSocket | null = null;
  private closedByUs = false;
  private attempt = 0;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly session: string,
    private readonly h: SyncHandlers,
  ) {}

  connect(): void {
    this.closedByUs = false;
    this.dial();
  }

  private dial(): void {
    if (this.closedByUs) return;
    this.clearTimers();
    this.h.onStatus('connecting');

    let ws: WebSocket;
    try {
      const url = new URL('/ws', location.href);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(url);
    } catch {
      this.scheduleRetry();
      return;
    }
    this.ws = ws;

    this.connectTimer = setTimeout(() => {
      if (this.ws === ws && ws.readyState !== WebSocket.OPEN) {
        try { ws.close(); } catch { /* ignore */ }
        this.finishSocket(ws);
      }
    }, CONNECT_TIMEOUT_MS);

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.clearConnectTimer();
      this.attempt = 0;
      this.h.onStatus('open');
      this.send({ t: 'join', s: this.session });
    };

    ws.onmessage = (ev) => {
      if (this.ws !== ws) return; // ignore events from a superseded socket
      let m: Record<string, unknown>;
      try {
        m = JSON.parse(String(ev.data)) as Record<string, unknown>;
      } catch {
        return; // relay only speaks valid JSON; ignore anything else
      }
      switch (m.t) {
        case 'snapshot':
          this.h.onSnapshot((m.strokes as Stroke[]) ?? []);
          break;
        case 'stroke':
          if (m.d) this.h.onStroke(m.d as Stroke);
          break;
        case 'clear':
          this.h.onClear();
          break;
        case 'cursor':
          if (m.d) this.h.onCursor(m.d as PeerCursor);
          break;
        case 'presence':
          this.h.onPresence((m.n as number) ?? 0);
          break;
        case 'broker':
          this.h.onBroker(Boolean(m.up));
          break;
        case 'error':
          this.h.onError(String(m.msg));
          break;
      }
    };

    ws.onclose = () => this.finishSocket(ws);
    ws.onerror = () => {
      try { ws.close(); } catch { this.finishSocket(ws); }
    };
  }

  private finishSocket(ws: WebSocket): void {
    if (this.ws !== ws) return;
    this.clearConnectTimer();
    this.ws = null;
    this.scheduleRetry();
  }

  private scheduleRetry(): void {
    if (this.closedByUs) return;
    this.h.onStatus('closed');
    const delay = Math.min(1000 * 2 ** this.attempt, 10_000);
    this.attempt += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.closedByUs) this.dial();
    }, delay);
  }

  private clearConnectTimer(): void {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearConnectTimer();
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  sendStroke(d: Stroke): void {
    this.send({ t: 'stroke', s: this.session, d });
  }

  sendClear(): void {
    this.send({ t: 'clear', s: this.session });
  }

  sendCursor(d: PeerCursor): void {
    this.send({ t: 'cursor', s: this.session, d });
  }

  close(): void {
    this.closedByUs = true;
    this.clearTimers();
    this.ws?.close();
    this.ws = null;
  }

  private send(obj: Record<string, unknown>): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(obj));
    }
  }
}
