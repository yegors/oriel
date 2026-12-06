/**
 * Connecting screen diagnostics. From pairing until the first frame is drawn it:
 *  - shows a checklist of the connection steps (offer → ICE → DTLS → video → decode → draw)
 *    and a block of live stats, so a photo of the car screen says where it got stuck;
 *  - fixes what the page can fix by itself: if frames decode but the track processor never
 *    delivers them, it switches the renderer to the hidden-<video> path;
 *  - gives up with a specific reason when a step stalls (onGiveUp), instead of spinning forever.
 */
import { trackProcessorAvailable, type Renderer } from "./renderer";
import type { AudioOut } from "./audio";
import type { CodecPref, Session } from "./session";

export interface WatchSources {
  renderer: Renderer;
  audio: AudioOut;
  socketState(): string;
  codecPref: CodecPref;
}

export interface GiveUp {
  reason: string;
  /** Set when the next attempt should ask for this codec instead. */
  switchCodec?: CodecPref;
}

type Stat = Record<string, unknown> & { id: string; type: string; timestamp: number };
type StepState = "done" | "active" | "pending" | "failed";

interface Step {
  label: string;
  state: StepState;
  note: string;
}

/** How long each stall may last before we give up (ms). */
const NO_OFFER_MS = 60_000;
const NO_PACKETS_MS = 10_000;
const NO_DECODE_MS = 8_000;
const PROCESSOR_GRACE_MS = 3_000;
const NO_DRAW_MS = 6_000;

/** Errors seen anywhere on the page, newest last (shown in the diagnostics). */
const pageErrors: string[] = [];
function noteError(msg: string): void {
  pageErrors.push(`${new Date().toISOString().slice(11, 19)} ${msg}`.slice(0, 200));
  if (pageErrors.length > 4) pageErrors.shift();
}
window.addEventListener("error", (e) => noteError(`error: ${e.message}`));
window.addEventListener("unhandledrejection", (e) => {
  const r = e.reason as { name?: string; message?: string } | undefined;
  noteError(`rejection: ${r?.name ?? ""} ${r?.message ?? String(e.reason)}`);
});
for (const level of ["warn", "error"] as const) {
  const orig = console[level].bind(console);
  console[level] = (...args: unknown[]) => {
    noteError(`${level}: ${args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : String(a))).join(" ")}`);
    orig(...args);
  };
}

export class ConnectWatch {
  onGiveUp: (g: GiveUp) => void = () => {};

  private timer = 0;
  private session: Session | null = null;
  private iceServers: RTCIceServer[] = [];
  private t0 = performance.now();
  private connectedAt = 0;
  private firstBytesAt = 0;
  private firstDecodedAt = 0;
  private fallbackAt = 0;
  private lastStats: string[] = [];
  private steps: Step[] = [];
  private failed = false;
  private notes: string[] = [];

  constructor(
    private src: WatchSources,
    private stepsEl: HTMLElement,
    private diagEl: HTMLElement,
    private detailEl: HTMLElement,
  ) {}

  start(device: string, iceServers: RTCIceServer[]): void {
    this.stop();
    this.t0 = performance.now();
    this.connectedAt = this.firstBytesAt = this.firstDecodedAt = this.fallbackAt = 0;
    this.iceServers = iceServers;
    this.session = null;
    this.failed = false;
    this.notes = [];
    this.lastStats = [];
    pageErrors.length = 0;
    this.steps = [
      { label: `Paired with ${device}`, state: "done", note: "" },
      { label: "Phone starts sharing", state: "active", note: "" },
      { label: "Network path (ICE)", state: "pending", note: "" },
      { label: "Encrypted link", state: "pending", note: "" },
      { label: "Video packets arrive", state: "pending", note: "" },
      { label: "Video decodes", state: "pending", note: "" },
      { label: "Picture drawn", state: "pending", note: "" },
    ];
    this.detailEl.textContent = "Waiting for the phone. If it asks, choose Entire screen, then Start.";
    this.render();
    this.timer = window.setInterval(() => void this.tick(), 1000);
  }

  attach(session: Session): void {
    this.session = session;
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = 0;
  }

  /** Freeze the screen in its failed state, marking the step that was in progress. */
  fail(reason: string): void {
    if (this.failed) return;
    this.failed = true;
    this.stop();
    const active = this.steps.find((s) => s.state === "active") ?? this.steps.find((s) => s.state === "pending");
    if (active) active.state = "failed";
    this.detailEl.textContent = reason;
    this.render();
  }

  // ---------------------------------------------------------------- internals

  private step(i: number, state: StepState, note = ""): void {
    const s = this.steps[i];
    if (!s) return;
    s.state = state;
    s.note = note;
  }

  private giveUp(g: GiveUp): void {
    if (this.failed) return;
    this.onGiveUp(g); // main tears down and calls fail()
  }

  private async tick(): Promise<void> {
    if (this.failed) return;
    const now = performance.now();
    const session = this.session;
    const r = this.src.renderer;
    const stats: string[] = [];

    if (!session) {
      this.render();
      return;
    }
    const pc = session.pc;

    // 1: offer
    if (!session.offerReceived) {
      this.step(1, "active", `waiting ${secs(now - this.t0)}`);
      if (now - this.t0 > NO_OFFER_MS) {
        this.giveUp({
          reason:
            "The phone never started sharing. On the phone, accept the screen-sharing prompt (Entire screen → Start) and keep the app open.",
        });
      }
      this.render();
      return;
    }
    this.step(1, "done", "offer received, answer sent");

    // 2–3: ICE / DTLS
    const ice = pc.iceConnectionState;
    const conn = pc.connectionState;
    if (ice === "connected" || ice === "completed") this.step(2, "done", ice);
    else if (ice === "failed") this.step(2, "failed", "failed: no route to the phone");
    else this.step(2, "active", `${ice} ${secs(now - this.t0)}`);
    if (conn === "connected") {
      if (!this.connectedAt) this.connectedAt = now;
      this.step(3, "done", "connected");
    } else if (ice === "connected" || ice === "completed") {
      this.step(3, conn === "failed" ? "failed" : "active", conn);
    }

    let report: Map<string, Stat> | null = null;
    try {
      const rep = await pc.getStats();
      report = new Map();
      rep.forEach((s: Stat) => report!.set(s.id, s));
    } catch (err) {
      stats.push(`stats error: ${(err as Error).message}`);
    }
    if (this.failed || this.session !== session) return;

    let video: Stat | undefined;
    let transport: Stat | undefined;
    const local: Record<string, number> = {};
    const remote: Record<string, number> = {};
    const localAddr: Record<string, number> = {};
    const remoteAddr: Record<string, number> = {};
    const checks = { pairs: 0, succeeded: 0, failed: 0, inProgress: 0, reqSent: 0, respRecv: 0, reqRecv: 0 };
    if (report) {
      for (const s of report.values()) {
        if (s.type === "inbound-rtp" && s.kind === "video") video = s;
        else if (s.type === "transport") transport = s;
        else if (s.type === "local-candidate") {
          bump(local, String(s.candidateType));
          bump(localAddr, addrClass(s));
        } else if (s.type === "remote-candidate") {
          bump(remote, String(s.candidateType));
          bump(remoteAddr, addrClass(s));
        } else if (s.type === "candidate-pair") {
          checks.pairs++;
          if (s.state === "succeeded") checks.succeeded++;
          else if (s.state === "failed") checks.failed++;
          else if (s.state === "in-progress") checks.inProgress++;
          checks.reqSent += Number(s.requestsSent ?? 0);
          checks.respRecv += Number(s.responsesReceived ?? 0);
          checks.reqRecv += Number(s.requestsReceived ?? 0);
        }
      }
    }

    // 4–6: video packets / decode / draw
    const bytes = Number(video?.bytesReceived ?? 0);
    const decoded = Number(video?.framesDecoded ?? 0);
    const drawn = r.framesDrawn;
    const codecStat = video && report ? report.get(String(video.codecId)) : undefined;
    const codec = String(codecStat?.mimeType ?? "?").replace(/^video\//, "");
    if (bytes > 0 && !this.firstBytesAt) this.firstBytesAt = now;
    if (decoded > 0 && !this.firstDecodedAt) this.firstDecodedAt = now;

    if (this.connectedAt) {
      if (bytes > 0) this.step(4, "done", `${kb(bytes)}, ${codec}`);
      else this.step(4, "active", session.hasVideoTrack ? "track added, no packets yet" : "no video track yet");
      if (decoded > 0) this.step(5, "done", `${decoded} frames${video?.decoderImplementation ? `, ${String(video.decoderImplementation)}` : ""}`);
      else if (bytes > 0) this.step(5, "active", `0 frames, keyframes ${Number(video?.keyFramesDecoded ?? 0)}`);
      if (decoded > 0) this.step(6, "active", `${r.path}: ${drawn} drawn, ${r.framesReceived} received`);
    }

    // Diagnostics block
    const pairId = transport?.selectedCandidatePairId;
    const pair = pairId && report ? report.get(String(pairId)) : undefined;
    const lc = pair && report ? report.get(String(pair.localCandidateId)) : undefined;
    const rc = pair && report ? report.get(String(pair.remoteCandidateId)) : undefined;
    const servers = this.iceServers
      .flatMap((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]))
      .map((u) => String(u).split(":")[0])
      .join(", ");
    stats.push(
      `time      ${secs(now - this.t0)}   ws ${this.src.socketState()}`,
      `pc        conn ${conn}   ice ${ice}   gather ${pc.iceGatheringState}   sig ${pc.signalingState}`,
      `dtls      ${String(transport?.dtlsState ?? "?")}   dc ${session.dc.readyState}   ice servers: ${servers || "none"}`,
      `cands     local ${fmtCounts(local)}   remote ${fmtCounts(remote)}`,
      `addrs     local ${fmtCounts(localAddr)}   remote ${fmtCounts(remoteAddr)}`,
      `checks    pairs ${checks.pairs} (ok ${checks.succeeded}, failed ${checks.failed}, trying ${checks.inProgress})   sent ${checks.reqSent}  answered ${checks.respRecv}  heard from phone ${checks.reqRecv}`,
      `path      ${lc ? `${String(lc.candidateType)}/${String(lc.protocol)} → ${String(rc?.candidateType ?? "?")}   rtt ${pair?.currentRoundTripTime != null ? `${Math.round(Number(pair.currentRoundTripTime) * 1000)} ms` : "?"}` : "none selected"}`,
      `video     ${video ? `${kb(bytes)}  pkts ${Number(video.packetsReceived ?? 0)} lost ${Number(video.packetsLost ?? 0)}  ${String(video.frameWidth ?? "?")}x${String(video.frameHeight ?? "?")}` : "no inbound stream"}`,
      `codec     ${codec}  pref ${this.src.codecPref}  decoder ${String(video?.decoderImplementation ?? "?")}  decoded ${decoded}  key ${Number(video?.keyFramesDecoded ?? 0)}  dropped ${Number(video?.framesDropped ?? 0)}  pli ${Number(video?.pliCount ?? 0)}  nack ${Number(video?.nackCount ?? 0)}`,
      `render    ${r.path}  track ${r.trackState}  received ${r.framesReceived}  drawn ${drawn}  MSTP ${trackProcessorAvailable() ? "yes" : "NO"}`,
      `audio     ${this.src.audio.mode} ${this.src.audio.state}  track ${this.src.audio.hasTrack ? "yes" : "no"}`,
    );
    if (r.lastError) stats.push(`render err ${r.lastError}`);
    for (const n of this.notes) stats.push(`note      ${n}`);
    for (const e of pageErrors) stats.push(`log       ${e}`);
    stats.push(`screen    ${window.innerWidth}x${window.innerHeight} @${window.devicePixelRatio}`);
    stats.push(`ua        ${navigator.userAgent}`);
    this.lastStats = stats;

    const active = this.steps.find((s) => s.state === "active");
    if (active && !this.failed) this.detailEl.textContent = describe(active, this.steps.indexOf(active));
    this.render();

    // Stall rules (after rendering, so a failure freezes the stats as they were)
    if (this.connectedAt && !this.firstBytesAt && now - this.connectedAt > NO_PACKETS_MS) {
      this.giveUp({
        reason: session.hasVideoTrack
          ? "Connected, but no video is coming from the phone. Check the app on the phone, then try again."
          : "Connected, but the phone didn't send a video track. Try again; if it repeats, restart the app on the phone.",
      });
    } else if (this.firstBytesAt && !this.firstDecodedAt && now - this.firstBytesAt > NO_DECODE_MS) {
      const h264 = /h264/i.test(codec);
      if (h264 && this.src.codecPref !== "vp8") {
        this.giveUp({
          reason: `Video arrives (${kb(bytes)}) but this browser can't decode H.264. The next attempt will ask the phone for VP8: tap Start again and pair once more.`,
          switchCodec: "vp8",
        });
      } else {
        this.giveUp({
          reason: `Video arrives (${kb(bytes)}, ${codec}) but this browser doesn't decode it.${this.src.codecPref === "vp8" ? " The next attempt goes back to H.264." : ""}`,
          switchCodec: this.src.codecPref === "vp8" ? "auto" : undefined,
        });
      }
    } else if (this.firstDecodedAt && drawn === 0) {
      if (r.path === "track-processor" && now - this.firstDecodedAt > PROCESSOR_GRACE_MS) {
        if (r.fallbackToVideo()) {
          this.fallbackAt = now;
          this.notes.push("track processor gave no frames → switched to <video> fallback");
        }
      } else if (now - (this.fallbackAt || this.firstDecodedAt) > NO_DRAW_MS) {
        this.giveUp({
          reason: `Video decodes (${decoded} frames) but the page can't draw it (render path: ${r.path}).`,
        });
      }
    }
  }

  private render(): void {
    const items = this.steps.map((s, i) => {
      const li = document.createElement("li");
      li.className = `step step-${s.state}`;
      const n = document.createElement("span");
      n.className = "step-n";
      n.textContent = s.state === "done" ? "✓" : s.state === "failed" ? "✕" : String(i + 1).padStart(2, "0");
      const l = document.createElement("span");
      l.className = "step-label";
      l.textContent = s.label;
      const note = document.createElement("span");
      note.className = "step-note";
      note.textContent = s.note;
      li.append(n, l, note);
      return li;
    });
    this.stepsEl.replaceChildren(...items);
    const lines = this.lastStats.length
      ? this.lastStats
      : [...pageErrors.map((e) => `log       ${e}`), `ua        ${navigator.userAgent}`];
    this.diagEl.textContent = lines.join("\n");
  }
}

function describe(step: Step, i: number): string {
  switch (i) {
    case 1:
      return "Waiting for the phone. If it asks, choose Entire screen, then Start.";
    case 2:
      return "Finding a network path to the phone. Works best with the car on the phone's hotspot.";
    case 3:
      return "Setting up the encrypted link…";
    case 4:
      return "Connected. Waiting for video from the phone…";
    case 5:
      return "Video is arriving. Waiting for the first decoded frame…";
    case 6:
      return "Video decodes. Drawing it on screen…";
    default:
      return step.label;
  }
}

function secs(ms: number): string {
  return `${Math.floor(ms / 1000)} s`;
}

function kb(bytes: number): string {
  return bytes >= 1_000_000 ? `${(bytes / 1_000_000).toFixed(1)} MB` : `${Math.round(bytes / 1000)} KB`;
}

function bump(c: Record<string, number>, k: string): void {
  c[k] = (c[k] ?? 0) + 1;
}

/** Rough address class of an ICE candidate: mdns, lan, cgnat, public, v6, with /tcp when TCP. */
function addrClass(s: Stat): string {
  const a = String(s.address ?? s.ip ?? "");
  let c: string;
  if (!a) c = "hidden";
  else if (a.endsWith(".local")) c = "mdns";
  else if (a.includes(":")) c = /^f[cd]|^fe80/i.test(a) ? "v6-lan" : "v6";
  else if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(a)) c = "lan";
  else if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a)) c = "cgnat";
  else c = "public";
  return String(s.protocol ?? "udp") === "tcp" ? `${c}/tcp` : c;
}

function fmtCounts(c: Record<string, number>): string {
  const parts = Object.entries(c).map(([k, v]) => `${k}×${v}`);
  return parts.length ? parts.join(" ") : "none";
}
