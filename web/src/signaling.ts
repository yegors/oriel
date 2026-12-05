/** Thin wrapper around the /ws/screen signaling socket (docs/PROTOCOL.md §1, §3). */

export interface Msg {
  t: string;
  [k: string]: unknown;
}

const PING_MS = 20_000;
const OPEN_TIMEOUT_MS = 10_000;

export class ScreenSocket {
  onMessage: (m: Msg) => void = () => {};
  onClose: () => void = () => {};

  private ws: WebSocket;
  private pingTimer = 0;
  private openTimer = 0;
  private done = false;

  constructor(path: string) {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    this.ws = new WebSocket(`${proto}//${location.host}${path}`);
    this.openTimer = window.setTimeout(() => this.ws.close(), OPEN_TIMEOUT_MS);
    this.ws.onopen = () => {
      clearTimeout(this.openTimer);
      this.pingTimer = window.setInterval(() => this.send({ t: "ping" }), PING_MS);
    };
    this.ws.onmessage = (e) => {
      if (typeof e.data !== "string") return;
      let m: unknown;
      try {
        m = JSON.parse(e.data);
      } catch {
        return;
      }
      if (m && typeof m === "object" && typeof (m as Msg).t === "string") this.onMessage(m as Msg);
    };
    this.ws.onclose = () => this.finish(true);
    this.ws.onerror = () => {
      /* a close event always follows */
    };
  }

  get isOpen(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }

  get stateName(): string {
    return ["connecting", "open", "closing", "closed"][this.ws.readyState] ?? "?";
  }

  send(m: Msg): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  /** Close without firing onClose (caller already moved on). */
  close(): void {
    this.finish(false);
    try {
      this.ws.close(1000);
    } catch {
      /* ignore */
    }
  }

  private finish(notify: boolean): void {
    if (this.done) return;
    this.done = true;
    clearTimeout(this.openTimer);
    clearInterval(this.pingTimer);
    if (notify) this.onClose();
  }
}
