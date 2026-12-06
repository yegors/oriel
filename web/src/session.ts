/**
 * One WebRTC session with the phone (docs/PROTOCOL.md §3–5).
 * The phone is always the offerer; we answer, trickle ICE both ways, and talk
 * over the negotiated "control" data channel (id 0).
 */
import type { Msg } from "./signaling";

export interface SessionCallbacks {
  /** Send a signaling message to the phone via the server. */
  signal(m: Msg): void;
  onVideoTrack(track: MediaStreamTrack): void;
  onAudioTrack(track: MediaStreamTrack): void;
  onControlMessage(m: Msg): void;
  onControlOpen(): void;
  onEnd(reason: string): void;
}

/** How long we tolerate `disconnected`/`failed` (phone may ICE-restart). */
const RECOVERY_GRACE_MS = 10_000;
/** How long after the first offer we wait for ICE to connect at all. */
const CONNECT_TIMEOUT_MS = 30_000;
/** Don't queue more than this on the data channel (drop moves instead). */
const MAX_DC_BUFFER = 256 * 1024;

type LowLatencyReceiver = RTCRtpReceiver & { jitterBufferTarget?: number | null; playoutDelayHint?: number };

/** Video codec the screen asks for in its answer. "auto" keeps the phone's order (H.264 first). */
export type CodecPref = "auto" | "vp8" | "h264";

export class Session {
  readonly pc: RTCPeerConnection;
  readonly dc: RTCDataChannel;

  private pendingIce: RTCIceCandidateInit[] = [];
  private chain: Promise<void> = Promise.resolve();
  private graceTimer = 0;
  private connectTimer = 0;
  private everConnected = false;
  private ended = false;
  private audioReceiver: RTCRtpReceiver | null = null;
  private videoReceiver: RTCRtpReceiver | null = null;
  private avOffsetMs = 0;
  /** True once the phone's first offer arrived (it only sends one after screen-share consent). */
  offerReceived = false;
  /** True once a remote video track was added. */
  hasVideoTrack = false;

  constructor(
    iceServers: RTCIceServer[],
    private cb: SessionCallbacks,
    private codecPref: CodecPref = "auto",
  ) {
    this.pc = new RTCPeerConnection({ iceServers, bundlePolicy: "max-bundle" });
    this.dc = this.pc.createDataChannel("control", { negotiated: true, id: 0, ordered: true });

    this.dc.onopen = () => this.cb.onControlOpen();
    // Once media is up, the data channel is the authority on session liveness:
    // the phone sends {"t":"bye"} on it, and it closes when the phone tears down.
    this.dc.onclose = () => {
      if (this.everConnected) this.end("Phone disconnected");
    };
    this.dc.onmessage = (e) => {
      if (typeof e.data !== "string") return;
      try {
        const m = JSON.parse(e.data) as Msg;
        if (!m || typeof m.t !== "string") return;
        if (m.t === "bye") this.end("Phone disconnected");
        else this.cb.onControlMessage(m);
      } catch {
        /* ignore malformed */
      }
    };

    this.pc.ontrack = (e) => {
      if (e.track.kind === "video") {
        this.hasVideoTrack = true;
        this.videoReceiver = e.receiver;
        this.applyAvOffset();
        this.cb.onVideoTrack(e.track);
      } else if (e.track.kind === "audio") {
        this.audioReceiver = e.receiver;
        this.applyAvOffset();
        this.cb.onAudioTrack(e.track);
      }
    };
    this.pc.onicecandidate = (e) => {
      if (e.candidate && e.candidate.candidate) this.cb.signal({ t: "ice", candidate: e.candidate.toJSON() });
    };
    this.pc.onconnectionstatechange = () => this.onConnectionState();
  }

  /** Handle relayed signaling (offer / ice). */
  onSignal(m: Msg): void {
    if (this.ended) return;
    if (m.t === "offer" && typeof m.sdp === "string") {
      const sdp = m.sdp;
      this.enqueue(() => this.handleOffer(sdp));
    } else if (m.t === "ice" && m.candidate && typeof m.candidate === "object") {
      const cand = m.candidate as RTCIceCandidateInit;
      this.enqueue(async () => {
        if (!this.pc.remoteDescription) this.pendingIce.push(cand);
        else await this.addIce(cand);
      });
    }
  }

  /** Send a control message over the data channel (dropped if not open). */
  send(m: Msg, droppable = false): boolean {
    if (this.dc.readyState !== "open") return false;
    if (droppable && this.dc.bufferedAmount > MAX_DC_BUFFER) return false;
    this.dc.send(JSON.stringify(m));
    return true;
  }

  /**
   * A/V offset in ms. The phone sends audio and video as separate (un-lip-synced) streams so
   * each plays as early as possible; this compensates the remaining skew by delaying one side.
   * Positive = delay audio (audio was early), negative = delay video (video was early).
   */
  setAvOffset(ms: number): void {
    this.avOffsetMs = Number.isFinite(ms) ? Math.max(-1000, Math.min(1000, Math.round(ms))) : 0;
    this.applyAvOffset();
  }

  get avOffset(): number {
    return this.avOffsetMs;
  }

  private applyAvOffset(): void {
    if (this.audioReceiver) setTargetDelay(this.audioReceiver, Math.max(0, this.avOffsetMs));
    if (this.videoReceiver) setTargetDelay(this.videoReceiver, Math.max(0, -this.avOffsetMs));
  }

  /** True while the P2P link is up; the session can then outlive the signaling socket. */
  get connected(): boolean {
    return !this.ended && this.everConnected && this.pc.connectionState === "connected";
  }

  get controlOpen(): boolean {
    return this.dc.readyState === "open";
  }

  close(): void {
    if (!this.ended) this.send({ t: "bye" });
    this.ended = true;
    clearTimeout(this.graceTimer);
    clearTimeout(this.connectTimer);
    try {
      this.dc.close();
    } catch {
      /* ignore */
    }
    try {
      this.pc.close();
    } catch {
      /* ignore */
    }
  }

  // ---------------------------------------------------------------- internals

  private enqueue(job: () => Promise<void>): void {
    this.chain = this.chain.then(job).catch((err) => console.warn("signaling step failed", err));
  }

  private async handleOffer(sdp: string): Promise<void> {
    if (this.ended) return;
    if (!this.connectTimer && !this.everConnected) {
      this.connectTimer = window.setTimeout(() => {
        if (!this.everConnected)
          this.end("Couldn't reach the phone. Put the car on the phone's hotspot, or set up TURN (see README).");
      }, CONNECT_TIMEOUT_MS);
    }
    this.offerReceived = true;
    await this.pc.setRemoteDescription({ type: "offer", sdp });
    this.applyCodecPref();
    const queued = this.pendingIce;
    this.pendingIce = [];
    for (const c of queued) await this.addIce(c);
    const answer = await this.pc.createAnswer();
    answer.sdp = enableOpusStereo(answer.sdp ?? "");
    await this.pc.setLocalDescription(answer);
    this.cb.signal({ t: "answer", sdp: this.pc.localDescription?.sdp ?? answer.sdp });
  }

  /**
   * The answer's codec list decides what the phone encodes. With a preference set, answer with
   * only that codec (plus its rtx/red/fec helpers) so the phone has to use it.
   */
  private applyCodecPref(): void {
    if (this.codecPref === "auto") return;
    const want = this.codecPref === "vp8" ? "video/vp8" : "video/h264";
    try {
      const caps = RTCRtpReceiver.getCapabilities?.("video")?.codecs ?? [];
      const helper = (m: string) => /\/(rtx|red|ulpfec|flexfec)/i.test(m);
      const picked = caps.filter((c) => c.mimeType.toLowerCase() === want || helper(c.mimeType));
      if (!picked.some((c) => c.mimeType.toLowerCase() === want)) return; // not supported here: keep defaults
      for (const t of this.pc.getTransceivers()) {
        if (t.receiver.track.kind === "video" && typeof t.setCodecPreferences === "function") t.setCodecPreferences(picked);
      }
    } catch (err) {
      console.warn("setCodecPreferences failed; keeping the phone's codec order", err);
    }
  }

  private async addIce(c: RTCIceCandidateInit): Promise<void> {
    try {
      await this.pc.addIceCandidate(c);
    } catch (err) {
      console.warn("addIceCandidate failed", err);
    }
  }

  private onConnectionState(): void {
    switch (this.pc.connectionState) {
      case "connected":
        this.everConnected = true;
        clearTimeout(this.connectTimer);
        clearTimeout(this.graceTimer);
        this.graceTimer = 0;
        break;
      case "disconnected":
      case "failed":
        // Give the phone a chance to ICE-restart (it sends a fresh offer).
        if (!this.graceTimer && this.everConnected) {
          this.graceTimer = window.setTimeout(() => this.end("Phone disconnected"), RECOVERY_GRACE_MS);
        }
        break;
      case "closed":
        this.end("Phone disconnected");
        break;
    }
  }

  private end(reason: string): void {
    if (this.ended) return;
    this.ended = true;
    this.cb.onEnd(reason);
  }
}

/** Ask the receiver's jitter buffer for a target delay (0 = as low as possible). */
function setTargetDelay(receiver: RTCRtpReceiver, ms: number): void {
  const r = receiver as LowLatencyReceiver;
  if ("jitterBufferTarget" in r) {
    try {
      r.jitterBufferTarget = ms; // standard (Chromium 114+), milliseconds
      return;
    } catch {
      /* fall through to the legacy knob */
    }
  }
  try {
    r.playoutDelayHint = ms / 1000; // legacy Chromium, seconds
  } catch {
    /* unsupported */
  }
}

/**
 * Chromium only decodes Opus in stereo if *our* (the receiver's) SDP asks for it,
 * so mirror the phone's stereo fmtp in the answer.
 */
export function enableOpusStereo(sdp: string): string {
  const m = /a=rtpmap:(\d+) opus\/48000\/2/i.exec(sdp);
  if (!m) return sdp;
  const pt = m[1];
  const fmtpRe = new RegExp(`a=fmtp:${pt} ([^\\r\\n]*)`);
  const want: Record<string, string> = { stereo: "1", "sprop-stereo": "1" };
  if (fmtpRe.test(sdp)) {
    return sdp.replace(fmtpRe, (_all, params: string) => {
      const kv = params
        .split(";")
        .map((p) => p.trim())
        .filter(Boolean)
        .filter((p) => !(p.split("=")[0]! in want));
      for (const [k, v] of Object.entries(want)) kv.push(`${k}=${v}`);
      return `a=fmtp:${pt} ${kv.join(";")}`;
    });
  }
  return sdp.replace(m[0], `${m[0]}\r\na=fmtp:${pt} stereo=1;sprop-stereo=1`);
}
