/**
 * Plays the phone's audio track with the lowest possible latency.
 *
 * Mode "element" (default): an off-DOM, unmuted Audio() element plays the WebRTC track directly.
 * This is Chromium's native WebRTC audio path: NetEq jitter buffer → audio device, nothing else.
 * Its delay is controlled by the receiver's jitterBufferTarget (see Session.setAvOffset).
 *
 * Mode "webaudio" (fallback): AudioContext + createMediaStreamSource. It adds a FIFO between the
 * WebRTC renderer and the AudioContext clock (extra latency that can drift), so it is only used
 * if the element path is refused or paused behind our back (e.g. if the Tesla browser ever
 * blocks media elements while driving), or when forced with `?audio=webaudio`.
 * A muted element still "pumps" the track in that mode (Chromium quirk).
 *
 * Both need a user gesture to start: we retry on the first pointerdown / keydown anywhere, and
 * the UI shows a "Tap to enable sound" pill meanwhile (needsGesture).
 */
export type AudioMode = "element" | "webaudio";

export class AudioOut {
  onStateChange: () => void = () => {};

  private modeValue: AudioMode;
  private ctx: AudioContext | null = null;
  private el: HTMLAudioElement | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private stream: MediaStream | null = null;
  /** Set while we pause the element ourselves, so the pause listener ignores it. */
  private selfPause = false;

  constructor() {
    const forced = new URLSearchParams(location.search).get("audio");
    this.modeValue = forced === "webaudio" ? "webaudio" : "element";
    const unlock = () => this.unlock();
    window.addEventListener("pointerdown", unlock, { capture: true });
    window.addEventListener("keydown", unlock, { capture: true });
  }

  get mode(): AudioMode {
    return this.modeValue;
  }

  get state(): string {
    if (this.modeValue === "element") return this.el ? (this.el.paused ? "paused" : "playing") : "idle";
    return this.ctx?.state ?? "not-created";
  }

  get hasTrack(): boolean {
    return this.stream !== null;
  }

  /** True if audio is attached but not audible yet (needs a tap). */
  get needsGesture(): boolean {
    if (!this.hasTrack) return false;
    if (this.modeValue === "element") return !!this.el?.paused;
    return this.ctx?.state !== "running";
  }

  /** Call from a user gesture (or opportunistically; harmless if it fails). */
  unlock(): void {
    if (!this.hasTrack) {
      // Create/resume the context early so a later fallback starts unlocked.
      if (this.modeValue === "webaudio") this.ensureContext()?.resume().catch(() => {});
      return;
    }
    if (this.modeValue === "webaudio") this.ensureContext()?.resume().catch(() => {});
    this.playElement();
  }

  setTrack(track: MediaStreamTrack): void {
    this.stop();
    this.stream = new MediaStream([track]);
    const el = new Audio();
    el.autoplay = true;
    el.srcObject = this.stream;
    el.addEventListener("pause", () => {
      // Paused by someone other than us while in element mode → fall back to Web Audio.
      if (!this.selfPause && this.el === el && this.modeValue === "element" && this.hasTrack) {
        console.warn("audio element paused externally; switching to Web Audio");
        this.switchToWebAudio();
      }
      this.onStateChange();
    });
    el.addEventListener("playing", () => this.onStateChange());
    this.el = el;
    if (this.modeValue === "webaudio") this.attachWebAudio();
    else el.muted = false;
    this.playElement();
    this.onStateChange();
  }

  /** Detach the current track; the AudioContext (if any) is kept unlocked. */
  stop(): void {
    this.source?.disconnect();
    this.source = null;
    if (this.el) {
      this.selfPause = true;
      this.el.pause();
      this.selfPause = false;
      this.el.srcObject = null;
      this.el = null;
    }
    this.stream = null;
    this.onStateChange();
  }

  // ---------------------------------------------------------------- internals

  private playElement(): void {
    const el = this.el;
    if (!el) return;
    el.play().then(
      () => this.onStateChange(),
      (err: DOMException) => {
        // NotAllowedError = no user activation yet: wait for a tap (needsGesture shows the pill).
        // Anything else means the element path is unusable here.
        if (err?.name !== "NotAllowedError" && this.modeValue === "element" && this.el === el) {
          console.warn("audio element refused to play; switching to Web Audio", err);
          this.switchToWebAudio();
        }
        this.onStateChange();
      },
    );
  }

  private switchToWebAudio(): void {
    this.modeValue = "webaudio";
    if (this.el) this.el.muted = true;
    this.attachWebAudio();
    this.playElement();
  }

  private attachWebAudio(): void {
    const ctx = this.ensureContext();
    if (!ctx || !this.stream || this.source) return;
    if (this.el) this.el.muted = true;
    this.source = ctx.createMediaStreamSource(this.stream);
    this.source.connect(ctx.destination);
    if (ctx.state !== "running") ctx.resume().catch(() => {});
  }

  private ensureContext(): AudioContext | null {
    if (this.ctx) return this.ctx;
    try {
      this.ctx = new AudioContext({ latencyHint: "interactive" });
      this.ctx.onstatechange = () => this.onStateChange();
    } catch (err) {
      console.warn("AudioContext unavailable", err);
      this.ctx = null;
    }
    return this.ctx;
  }
}
