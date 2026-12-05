/**
 * ?debug=1 overlay: render fps, inbound video bitrate, frame size, codec, RTT,
 * selected candidate pair type, render path, audio state. Polls getStats every 1 s.
 */
import { trackProcessorAvailable, type Renderer } from "./renderer";
import type { AudioOut } from "./audio";
import type { Session } from "./session";

export interface DebugSources {
  renderer: Renderer;
  audio: AudioOut;
  session(): Session | null;
  phase(): string;
  socketState(): string;
}

type Stat = Record<string, unknown> & { id: string; type: string; timestamp: number };

export function startDebugOverlay(el: HTMLElement, src: DebugSources): void {
  el.classList.remove("hidden");
  let lastFrames = src.renderer.framesDrawn;
  let lastT = performance.now();
  let lastVideoBytes = 0;
  let lastVideoTs = 0;
  let lastAudioBytes = 0;
  let lastAudioTs = 0;
  let lastPc: RTCPeerConnection | null = null;
  // Previous cumulative counters, for per-second (windowed) delays.
  const prev = new Map<string, number>();
  /** Windowed average of cumulative `sum / count` stats over the last tick (ms). */
  const windowed = (key: string, sumSec: number, count: number): number => {
    const ps = prev.get(`${key}:sum`) ?? 0;
    const pc = prev.get(`${key}:count`) ?? 0;
    prev.set(`${key}:sum`, sumSec);
    prev.set(`${key}:count`, count);
    const dc = count - pc;
    return dc > 0 ? ((sumSec - ps) / dc) * 1000 : NaN;
  };
  const ms = (v: number) => (Number.isFinite(v) ? `${v.toFixed(0)} ms` : "–");

  const tick = async () => {
    const now = performance.now();
    const fps = ((src.renderer.framesDrawn - lastFrames) * 1000) / (now - lastT);
    lastFrames = src.renderer.framesDrawn;
    lastT = now;

    const fs = src.renderer.frameSize;
    const cs = src.renderer.canvasSize;
    const lines: string[] = [
      `phase      ${src.phase()}   ws ${src.socketState()}`,
      `render     ${src.renderer.path}   ${fps.toFixed(1)} fps   (MSTP ${trackProcessorAvailable() ? "yes" : "NO"})`,
      `frame      ${fs.w}x${fs.h}   canvas ${cs.w}x${cs.h}   dpr ${window.devicePixelRatio}`,
      `viewport   ${window.innerWidth}x${window.innerHeight}`,
      `audio      ${src.audio.mode}   ctx ${src.audio.state}   track ${src.audio.hasTrack ? "yes" : "no"}`,
    ];

    const session = src.session();
    if (session) {
      const pc = session.pc;
      if (pc !== lastPc) {
        lastPc = pc;
        lastVideoBytes = lastVideoTs = lastAudioBytes = lastAudioTs = 0;
        prev.clear();
      }
      lines.push(
        `pc         ${pc.connectionState}   ice ${pc.iceConnectionState}   dc ${session.dc.readyState}`,
      );
      try {
        const report = await pc.getStats();
        const all = new Map<string, Stat>();
        report.forEach((s: Stat) => all.set(s.id, s));
        let videoDelay = NaN;
        let audioDelay = NaN;
        let video: Stat | undefined;
        let audio: Stat | undefined;
        let transport: Stat | undefined;
        let nominated: Stat | undefined;
        for (const s of all.values()) {
          if (s.type === "inbound-rtp" && s.kind === "video") video = s;
          else if (s.type === "inbound-rtp" && s.kind === "audio") audio = s;
          else if (s.type === "transport") transport = s;
          else if (s.type === "candidate-pair" && s.nominated && s.state === "succeeded") nominated = s;
        }
        if (video) {
          const bytes = Number(video.bytesReceived ?? 0);
          const kbps = lastVideoTs ? ((bytes - lastVideoBytes) * 8) / (video.timestamp - lastVideoTs) : 0;
          lastVideoBytes = bytes;
          lastVideoTs = video.timestamp;
          const codec = all.get(String(video.codecId));
          const vJb = windowed("vjb", Number(video.jitterBufferDelay ?? 0), Number(video.jitterBufferEmittedCount ?? 0));
          const vDec = windowed("vdec", Number(video.totalDecodeTime ?? 0), Number(video.framesDecoded ?? 0));
          const vProc = windowed("vproc", Number(video.totalProcessingDelay ?? 0), Number(video.framesDecoded ?? 0));
          videoDelay = vProc;
          lines.push(
            `video in   ${(kbps / 1000).toFixed(2)} Mbps   ${video.frameWidth ?? "?"}x${video.frameHeight ?? "?"}   decode ${Number(video.framesPerSecond ?? 0).toFixed(0)} fps`,
            `codec      ${codec?.mimeType ?? "?"} ${codec?.sdpFmtpLine ? `(${String(codec.sdpFmtpLine).slice(0, 60)})` : ""}`,
            `decoder    ${video.decoderImplementation ?? "?"}   powerEfficient ${video.powerEfficientDecoder ?? "?"}`,
            `quality    lost ${video.packetsLost ?? 0}   dropped ${video.framesDropped ?? 0}   nack ${video.nackCount ?? 0} pli ${video.pliCount ?? 0}`,
            `v delay    jb ${ms(vJb)}   decode ${ms(vDec)}   receive→decoded ${ms(vProc)}   target ${ms(Number(video.jitterBufferTargetDelay ?? NaN) * 1000 / Math.max(1, Number(video.jitterBufferEmittedCount ?? 1)))}`,
          );
        } else {
          lines.push("video in   (no inbound video yet)");
        }
        if (audio) {
          const bytes = Number(audio.bytesReceived ?? 0);
          const kbps = lastAudioTs ? ((bytes - lastAudioBytes) * 8) / (audio.timestamp - lastAudioTs) : 0;
          lastAudioBytes = bytes;
          lastAudioTs = audio.timestamp;
          const codec = all.get(String(audio.codecId));
          const aJb = windowed("ajb", Number(audio.jitterBufferDelay ?? 0), Number(audio.jitterBufferEmittedCount ?? 0));
          audioDelay = aJb;
          lines.push(
            `audio in   ${kbps.toFixed(0)} kbps   ${codec?.mimeType ?? "?"} ch ${codec?.channels ?? "?"}   level ${Number(audio.audioLevel ?? 0).toFixed(2)}`,
            `a delay    jb ${ms(aJb)}   concealed ${Number(audio.concealedSamples ?? 0)}   (+ output ≈10–40 ms)`,
          );
        }
        lines.push(
          `a/v        offset ${session.avOffset} ms   receive-side skew (audio − video) ≈ ${ms(audioDelay - videoDelay)}`,
        );
        const selectedId = transport?.selectedCandidatePairId;
        const pair: Stat | undefined = (selectedId ? all.get(String(selectedId)) : undefined) ?? nominated;
        if (pair) {
          const local = all.get(String(pair.localCandidateId));
          const remote = all.get(String(pair.remoteCandidateId));
          const rtt = pair.currentRoundTripTime != null ? `${(Number(pair.currentRoundTripTime) * 1000).toFixed(0)} ms` : "?";
          const relay = local?.relayProtocol ? ` via ${local.relayProtocol}` : "";
          lines.push(
            `path       local ${local?.candidateType ?? "?"}/${local?.protocol ?? "?"}${relay}  ->  remote ${remote?.candidateType ?? "?"}   rtt ${rtt}`,
          );
        } else {
          lines.push("path       (no selected candidate pair)");
        }
      } catch (err) {
        lines.push(`stats error: ${(err as Error).message}`);
      }
    }
    lines.push(`ua         ${navigator.userAgent}`);
    el.textContent = lines.join("\n");
  };

  window.setInterval(() => void tick(), 1000);
  void tick();
}
