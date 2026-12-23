/**
 * Browser ⇄ relay WebSocket client. JSON messages per the relay protocol:
 *   out: {t:'join',s} {t:'stroke',s,d} {t:'clear',s}
 *   in:  {t:'snapshot',s,strokes} {t:'stroke',s,d} {t:'clear',s}
 *        {t:'presence',s,n} {t:'error',msg}
 *
 * Reconnects with capped exponential backoff (the bellows-ts auto-reconnect
 * TODO applies to the relay's broker leg; this side is plain WS).
 */
import type { Stroke } from './strokes.js';

export type SyncStatus = 'connecting' | 'open' | 'closed';

export interface SyncHandlers {
  onSnapshot(strokes: Stroke[]): void;
  onStroke(s: Stroke): void;
  onClear(): void;
  onPresence(n: number): void;
  onError(msg: string): void;
  onStatus(st: SyncStatus): void;
}

export class BoardSync {
  private ws: WebSocket | null = null;
  private closedByUs = false;
  private attempt = 0;

  constructor(
    private readonly session: string,
    private readonly h: SyncHandlers,
  ) {}

  connect(): void {
    this.closedByUs = false;
    this.dial();
  }

  private dial(): void {
    const url = new URL('/ws', location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    this.h.onStatus(this.attempt === 0 ? 'connecting' : 'closed');
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      this.attempt = 0;
      this.h.onStatus('open');
      this.send({ t: 'join', s: this.session });
    };

    ws.onmessage = (ev) => {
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
        case 'presence':
          this.h.onPresence((m.n as number) ?? 0);
          break;
        case 'error':
          this.h.onError(String(m.msg));
          break;
      }
    };

    ws.onclose = () => {
      this.h.onStatus('closed');
      if (this.closedByUs) return;
      const delay = Math.min(1000 * 2 ** this.attempt, 10_000);
      this.attempt += 1;
      setTimeout(() => {
        if (!this.closedByUs) this.dial();
      }, delay);
    };

    ws.onerror = () => ws.close();
  }

  sendStroke(d: Stroke): void {
    this.send({ t: 'stroke', s: this.session, d });
  }

  sendClear(): void {
    this.send({ t: 'clear', s: this.session });
  }

  close(): void {
    this.closedByUs = true;
    this.ws?.close();
  }

  private send(obj: Record<string, unknown>): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(obj));
    }
  }
}
