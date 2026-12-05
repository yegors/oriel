/**
 * Touch + keyboard input -> control data channel (docs/PROTOCOL.md §5).
 */
import type { Msg } from "./signaling";
import type { Rect } from "./renderer";

const MOVE_INTERVAL_MS = 1000 / 60;

interface ActivePointer {
  id: number;
  x: number;
  y: number;
  ts: number;
  sentX: number;
  sentY: number;
  lastSentAt: number;
  timer: number;
}

const round = (v: number) => Math.round(v * 100_000) / 100_000;
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

export class TouchInput {
  private active = new Map<number, ActivePointer>();

  constructor(
    private canvas: HTMLCanvasElement,
    private contentRect: () => Rect | null,
    private send: (m: Msg, droppable?: boolean) => void,
    private enabled: () => boolean,
    private beforePointer: () => void,
  ) {
    canvas.addEventListener("pointerdown", (e) => this.onDown(e));
    canvas.addEventListener("pointermove", (e) => this.onMove(e));
    canvas.addEventListener("pointerup", (e) => this.onUp(e));
    canvas.addEventListener("pointercancel", (e) => this.onCancel(e.pointerId));
    canvas.addEventListener("lostpointercapture", (e) => this.onCancel(e.pointerId));
    canvas.addEventListener("contextmenu", (e) => e.preventDefault());
    // Keep focus where it is (the hidden keyboard input) when tapping the canvas.
    canvas.addEventListener("mousedown", (e) => e.preventDefault());
  }

  /** Forget all pointers (session ended). */
  reset(): void {
    for (const p of this.active.values()) clearTimeout(p.timer);
    this.active.clear();
  }

  private normalize(e: PointerEvent): { x: number; y: number; inside: boolean } | null {
    const r = this.contentRect();
    if (!r || r.w <= 0 || r.h <= 0) return null;
    const box = this.canvas.getBoundingClientRect();
    const px = e.clientX - box.left - r.x;
    const py = e.clientY - box.top - r.y;
    const inside = px >= 0 && py >= 0 && px <= r.w && py <= r.h;
    return { x: round(clamp01(px / r.w)), y: round(clamp01(py / r.h)), inside };
  }

  private freeId(): number {
    const used = new Set([...this.active.values()].map((p) => p.id));
    let id = 0;
    while (used.has(id)) id++;
    return id;
  }

  private onDown(e: PointerEvent): void {
    e.preventDefault();
    this.beforePointer();
    if (!this.enabled()) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (this.active.has(e.pointerId)) return;
    const n = this.normalize(e);
    if (!n || !n.inside) return; // started in the letterbox bars: ignore
    try {
      this.canvas.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    const p: ActivePointer = {
      id: this.freeId(),
      x: n.x,
      y: n.y,
      ts: e.timeStamp,
      sentX: n.x,
      sentY: n.y,
      lastSentAt: performance.now(),
      timer: 0,
    };
    this.active.set(e.pointerId, p);
    this.send({ t: "touch", a: "down", id: p.id, x: p.x, y: p.y, ts: round3(e.timeStamp) });
  }

  private onMove(e: PointerEvent): void {
    const p = this.active.get(e.pointerId);
    if (!p) return;
    const n = this.normalize(e);
    if (!n) return;
    p.x = n.x;
    p.y = n.y;
    p.ts = e.timeStamp;
    const since = performance.now() - p.lastSentAt;
    if (since >= MOVE_INTERVAL_MS) this.flush(p);
    else if (!p.timer) p.timer = window.setTimeout(() => this.flush(p), MOVE_INTERVAL_MS - since);
  }

  private flush(p: ActivePointer): void {
    clearTimeout(p.timer);
    p.timer = 0;
    if (p.x === p.sentX && p.y === p.sentY) return;
    this.send({ t: "touch", a: "move", id: p.id, x: p.x, y: p.y, ts: round3(p.ts) }, true);
    p.sentX = p.x;
    p.sentY = p.y;
    p.lastSentAt = performance.now();
  }

  private onUp(e: PointerEvent): void {
    const p = this.active.get(e.pointerId);
    if (!p) return;
    this.active.delete(e.pointerId);
    const n = this.normalize(e);
    if (n) {
      p.x = n.x;
      p.y = n.y;
    }
    p.ts = e.timeStamp;
    this.flush(p); // final position always precedes "up"
    this.send({ t: "touch", a: "up", id: p.id, x: p.x, y: p.y, ts: round3(e.timeStamp) });
  }

  private onCancel(pointerId: number): void {
    const p = this.active.get(pointerId);
    if (!p) return;
    this.active.delete(pointerId);
    clearTimeout(p.timer);
    this.send({ t: "touch", a: "cancel", id: p.id, x: p.x, y: p.y, ts: round3(performance.now()) });
  }
}

const round3 = (v: number) => Math.round(v * 1000) / 1000;

/**
 * A hidden-but-focusable <input> that brings up the Tesla on-screen keyboard and
 * forwards what's typed as `text` / `textkey` messages. Its value is cleared after
 * every event so nothing accumulates.
 */
export class Keyboard {
  onFocusChange: (focused: boolean) => void = () => {};
  private wasFocusedAtPointer = false;

  constructor(
    private input: HTMLInputElement,
    private send: (m: Msg) => void,
  ) {
    input.addEventListener("focus", () => this.onFocusChange(true));
    input.addEventListener("blur", () => this.onFocusChange(false));

    input.addEventListener("keydown", (e) => {
      if (e.isComposing) return;
      if (e.key === "Enter") {
        e.preventDefault();
        this.send({ t: "textkey", k: "enter" });
      } else if (e.key === "Backspace") {
        // Handled here because Chromium fires no beforeinput on an empty field.
        e.preventDefault();
        this.send({ t: "textkey", k: "backspace" });
      }
    });

    input.addEventListener("beforeinput", (e) => {
      if (e.isComposing) return;
      switch (e.inputType) {
        case "insertText":
          e.preventDefault();
          if (e.data) this.send({ t: "text", s: e.data });
          break;
        case "deleteContentBackward":
          e.preventDefault();
          this.send({ t: "textkey", k: "backspace" });
          break;
        case "insertLineBreak":
        case "insertParagraph":
          e.preventDefault();
          this.send({ t: "textkey", k: "enter" });
          break;
      }
    });

    // Anything that slipped through (paste, autocomplete, replacement text...).
    input.addEventListener("input", (e) => {
      if ((e as InputEvent).isComposing) return;
      this.flushValue();
    });
    input.addEventListener("compositionend", () => this.flushValue());
  }

  get focused(): boolean {
    return document.activeElement === this.input;
  }

  show(): void {
    this.input.value = "";
    this.input.focus({ preventScroll: true });
  }

  hide(): void {
    this.input.blur();
  }

  toggle(): void {
    if (this.focused) this.hide();
    else this.show();
  }

  /** Call on pointerdown of other controls; pair with restoreFocus(). */
  notePointerDown(): void {
    this.wasFocusedAtPointer = this.focused;
  }

  /** Re-focus if a tap elsewhere stole focus from the keyboard input. */
  restoreFocus(): void {
    if (this.wasFocusedAtPointer && !this.focused) this.show();
    this.wasFocusedAtPointer = false;
  }

  private flushValue(): void {
    const v = this.input.value;
    if (v) this.send({ t: "text", s: v });
    this.input.value = "";
  }
}
