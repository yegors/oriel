/** Keeps the screen awake while paired (Screen Wake Lock API, if available). */
export class WakeLock {
  private sentinel: WakeLockSentinel | null = null;
  private wanted = false;

  constructor() {
    document.addEventListener("visibilitychange", () => {
      if (this.wanted && document.visibilityState === "visible" && (!this.sentinel || this.sentinel.released)) {
        void this.acquire();
      }
    });
  }

  async acquire(): Promise<void> {
    this.wanted = true;
    if (!("wakeLock" in navigator)) return;
    try {
      this.sentinel = await navigator.wakeLock.request("screen");
      if (!this.wanted) await this.release();
    } catch {
      /* denied or unsupported */
    }
  }

  async release(): Promise<void> {
    this.wanted = false;
    const s = this.sentinel;
    this.sentinel = null;
    try {
      await s?.release();
    } catch {
      /* ignore */
    }
  }
}
