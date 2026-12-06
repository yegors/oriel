/**
 * Draws the phone's video track onto a <canvas> WITHOUT a <video> element in the
 * DOM (the Tesla browser blocks <video> playback while driving).
 *
 * Preferred path: MediaStreamTrackProcessor (Chromium, exposed on window)
 *   -> ReadableStream<VideoFrame> -> ctx.drawImage(frame) -> frame.close().
 * Each frame is painted the moment it is decoded (the canvas is `desynchronized`, so the
 * browser may scan it out without waiting for the compositor) instead of waiting up to a
 * whole display refresh for requestAnimationFrame. The processor buffers at most one frame,
 * so a slow paint drops frames rather than building up latency.
 *
 * Fallback: an off-DOM muted <video> + requestVideoFrameCallback -> drawImage.
 * NOTE: the fallback still uses a video element internally, so Tesla may block it
 * while the car is in motion.
 */

export type RenderPath = "track-processor" | "video-fallback" | "none";

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface TrackProcessorCtor {
  new (init: { track: MediaStreamTrack; maxBufferSize?: number }): { readable: ReadableStream<VideoFrame> };
}

type VideoWithRvfc = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: (now: number, meta: { width: number; height: number }) => void) => number;
  cancelVideoFrameCallback?: (id: number) => void;
};

export function trackProcessorAvailable(): boolean {
  return typeof (window as unknown as { MediaStreamTrackProcessor?: unknown }).MediaStreamTrackProcessor === "function";
}

export class Renderer {
  path: RenderPath = "none";
  /** Total frames painted (for the debug fps counter). */
  framesDrawn = 0;
  onFirstFrame: () => void = () => {};
  /** Frames handed to us by the track processor (before painting). */
  framesReceived = 0;
  /** Last rendering error, for the connecting diagnostics. */
  lastError = "";

  private ctx: CanvasRenderingContext2D;
  private gen = 0;
  private srcW = 0;
  private srcH = 0;
  private hintW = 0;
  private hintH = 0;
  private cssW = 0;
  private cssH = 0;
  private rafId = 0;
  private pending: VideoFrame | null = null;
  private current: VideoFrame | null = null;
  private reader: ReadableStreamDefaultReader<VideoFrame> | null = null;
  private video: VideoWithRvfc | null = null;
  private firstFrameSeen = false;
  private track: MediaStreamTrack | null = null;

  constructor(private canvas: HTMLCanvasElement) {
    const ctx = canvas.getContext("2d", { alpha: false, desynchronized: true });
    if (!ctx) throw new Error("2D canvas not available");
    this.ctx = ctx;
    new ResizeObserver(() => this.resize()).observe(canvas);
    window.addEventListener("resize", () => this.resize());
    this.resize();
  }

  /** Source frame size actually being drawn (0x0 before the first frame). */
  get frameSize(): { w: number; h: number } {
    return { w: this.srcW, h: this.srcH };
  }

  get canvasSize(): { w: number; h: number } {
    return { w: this.canvas.width, h: this.canvas.height };
  }

  /** Display size reported by the phone (`screen` message); frames take precedence. */
  setSizeHint(w: number, h: number): void {
    if (!(w > 0 && h > 0)) return;
    this.hintW = w;
    this.hintH = h;
    this.redraw();
  }

  setTrack(track: MediaStreamTrack): void {
    this.stop();
    this.track = track;
    const gen = ++this.gen;
    if (trackProcessorAvailable() && new URLSearchParams(location.search).get("render") !== "video") {
      try {
        this.startProcessor(track, gen);
        return;
      } catch (err) {
        console.warn("MediaStreamTrackProcessor failed, using video fallback", err);
        this.lastError = `track processor: ${errText(err)}`;
      }
    }
    this.startVideoFallback(track, gen);
  }

  /**
   * Switch from the track processor to the hidden-<video> path, keeping the same track.
   * Used when frames are decoded but the processor never delivers them. Returns false if
   * there is nothing to switch.
   */
  fallbackToVideo(): boolean {
    const track = this.track;
    if (!track || this.path !== "track-processor" || track.readyState === "ended") return false;
    const hintW = this.hintW;
    const hintH = this.hintH;
    this.stop();
    this.track = track;
    this.hintW = hintW;
    this.hintH = hintH;
    this.startVideoFallback(track, ++this.gen);
    return true;
  }

  get trackState(): string {
    if (!this.track) return "none";
    return `${this.track.readyState}${this.track.muted ? ", muted" : ""}`;
  }

  stop(): void {
    this.gen++;
    this.track = null;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.rafId = 0;
    this.reader?.cancel().catch(() => {});
    this.reader = null;
    this.pending?.close();
    this.pending = null;
    this.current?.close();
    this.current = null;
    if (this.video) {
      this.video.pause();
      this.video.srcObject = null;
      this.video = null;
    }
    this.path = "none";
    this.srcW = this.srcH = this.hintW = this.hintH = 0;
    this.firstFrameSeen = false;
    this.framesReceived = 0;
    this.lastError = "";
    this.clear();
  }

  /** Letterboxed video content rect in CSS px, relative to the canvas' top-left. */
  contentRect(): Rect | null {
    return this.fit(this.cssW, this.cssH);
  }

  // ------------------------------------------------------------- internals

  private sourceSize(): { w: number; h: number } | null {
    if (this.srcW > 0 && this.srcH > 0) return { w: this.srcW, h: this.srcH };
    if (this.hintW > 0 && this.hintH > 0) return { w: this.hintW, h: this.hintH };
    return null;
  }

  private fit(boxW: number, boxH: number): Rect | null {
    const src = this.sourceSize();
    if (!src || boxW <= 0 || boxH <= 0) return null;
    const scale = Math.min(boxW / src.w, boxH / src.h);
    const w = src.w * scale;
    const h = src.h * scale;
    return { x: (boxW - w) / 2, y: (boxH - h) / 2, w, h };
  }

  private resize(): void {
    const r = this.canvas.getBoundingClientRect();
    this.cssW = r.width;
    this.cssH = r.height;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(r.width * dpr));
    const h = Math.max(1, Math.round(r.height * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.redraw();
    }
  }

  private clear(): void {
    this.ctx.fillStyle = "#000";
    this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
  }

  private paint(src: CanvasImageSource): void {
    this.clear();
    const r = this.fit(this.canvas.width, this.canvas.height);
    if (!r) return;
    this.ctx.imageSmoothingEnabled = true;
    this.ctx.imageSmoothingQuality = "high";
    this.ctx.drawImage(src, Math.round(r.x), Math.round(r.y), Math.round(r.w), Math.round(r.h));
    this.framesDrawn++;
    if (!this.firstFrameSeen) {
      this.firstFrameSeen = true;
      this.onFirstFrame();
    }
  }

  private redraw(): void {
    if (this.current) this.paint(this.current);
    else if (this.video && this.video.readyState >= 2) this.paint(this.video);
    else this.clear();
  }

  // ---- MediaStreamTrackProcessor path

  private startProcessor(track: MediaStreamTrack, gen: number): void {
    const Ctor = (window as unknown as { MediaStreamTrackProcessor: TrackProcessorCtor }).MediaStreamTrackProcessor;
    const processor = new Ctor({ track, maxBufferSize: 1 });
    const reader = processor.readable.getReader();
    this.reader = reader;
    this.path = "track-processor";
    void (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (gen !== this.gen) {
            value.close();
            break;
          }
          this.framesReceived++;
          this.pending?.close();
          this.pending = value;
          this.onAnimationFrame(); // paint now; no rAF wait
        }
        if (gen === this.gen) this.lastError = "track processor stream ended";
      } catch (err) {
        if (gen === this.gen) {
          console.warn("video reader stopped", err);
          this.lastError = `track processor: ${errText(err)}`;
        }
      }
      // The processor died before showing anything: try the <video> path instead.
      if (gen === this.gen && !this.firstFrameSeen) this.fallbackToVideo();
    })();
  }

  private onAnimationFrame(): void {
    this.rafId = 0;
    const f = this.pending;
    if (!f) return;
    this.pending = null;
    this.current?.close();
    this.current = f; // keep the last frame so we can repaint on resize
    this.srcW = f.displayWidth;
    this.srcH = f.displayHeight;
    this.paint(f);
  }

  // ---- <video> fallback path (may be blocked by Tesla while driving)

  private startVideoFallback(track: MediaStreamTrack, gen: number): void {
    const v = document.createElement("video") as VideoWithRvfc; // never attached to the DOM
    v.muted = true;
    v.playsInline = true;
    v.autoplay = true;
    v.srcObject = new MediaStream([track]);
    v.play().catch((err) => {
      console.warn("fallback video play() failed", err);
      if (gen === this.gen) this.lastError = `video play(): ${errText(err)}`;
    });
    this.video = v;
    this.path = "video-fallback";

    const draw = () => {
      if (gen !== this.gen || v.readyState < 2) return;
      this.srcW = v.videoWidth;
      this.srcH = v.videoHeight;
      this.paint(v);
    };
    if (typeof v.requestVideoFrameCallback === "function") {
      const onFrame = () => {
        if (gen !== this.gen) return;
        draw();
        v.requestVideoFrameCallback!(onFrame);
      };
      v.requestVideoFrameCallback(onFrame);
    } else {
      let lastTime = -1;
      const loop = () => {
        if (gen !== this.gen) return;
        if (v.currentTime !== lastTime) {
          lastTime = v.currentTime;
          draw();
        }
        this.rafId = requestAnimationFrame(loop);
      };
      this.rafId = requestAnimationFrame(loop);
    }
  }
}

function errText(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return String(err);
}
