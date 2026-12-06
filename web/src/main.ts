/**
 * Oriel — screen side. States:
 *   waiting  : /ws/screen open, showing code + QR, auto-renewing on expiry
 *   session  : paired with a phone, WebRTC video/audio + control channel
 * See docs/PROTOCOL.md.
 */
import "./style.css";
import { AudioOut } from "./audio";
import { startDebugOverlay } from "./debug";
import { ICONS } from "./icons";
import { Keyboard, TouchInput } from "./input";
import { LightField } from "./lightfield";
import { qrSvg } from "./qr";
import { Renderer } from "./renderer";
import { ConnectWatch, type GiveUp } from "./connectwatch";
import { Session, type CodecPref } from "./session";
import { ScreenSocket, type Msg } from "./signaling";
import { WakeLock } from "./wakelock";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const els = {
  waiting: $("waiting"),
  session: $("session"),
  code: $("code"),
  qr: $("qr"),
  qrCard: $("qr-card"),
  windowLabel: $("window-label"),
  light: $<HTMLCanvasElement>("light"),
  countdownBar: $("countdown-bar"),
  status: $("status"),
  phoneIntro: $("phone-intro"),
  showPairing: $<HTMLButtonElement>("show-pairing"),
  welcomeMain: $("welcome-main"),
  welcomeFoot: document.querySelector<HTMLElement>(".welcome-foot"),
  getAppToggle: $("get-app-toggle"),
  qrCaption: $("qr-caption"),
  qrUrl: $("qr-url"),
  qrBack: $<HTMLButtonElement>("qr-back"),
  syncPop: $("sync-pop"),
  syncValue: $("sync-value"),
  syncMinus: $<HTMLButtonElement>("sync-minus"),
  syncPlus: $<HTMLButtonElement>("sync-plus"),
  syncReset: $<HTMLButtonElement>("sync-reset"),
  syncClose: $<HTMLButtonElement>("sync-close"),
  toolbar: $("toolbar"),
  canvas: $<HTMLCanvasElement>("screen"),
  connecting: $("connecting"),
  connectingText: $("connecting-text"),
  connectDetail: $("connect-detail"),
  connectSteps: $("connect-steps"),
  connectDiag: $("connect-diag"),
  connectRetry: $<HTMLButtonElement>("connect-retry"),
  soundPill: $<HTMLButtonElement>("sound-pill"),
  kbd: $<HTMLInputElement>("kbd"),
  toast: $("toast"),
  debug: $("debug"),
};

const params = new URLSearchParams(location.search);
// Toolbar sits on the left (driver side in LHD cars); ?toolbar=right moves it.
if (params.get("toolbar") === "right") {
  els.session.classList.add("toolbar-right");
  document.body.classList.add("toolbar-right");
}

// ------------------------------------------------------------------ singletons

const renderer = new Renderer(els.canvas);
const audio = new AudioOut();
const wakeLock = new WakeLock();
const light = new LightField(
  els.light,
  () => ({ window: els.qrCard.offsetParent ? els.qrCard.getBoundingClientRect() : null }),
  { wordmark: "Oriel", wordmarkFont: "Instrument Serif" },
);
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
for (const el of document.querySelectorAll(".site-host")) el.textContent = location.host;

/**
 * waiting: showing a code. session: paired (connecting or live).
 * failed: a connection attempt failed before any video showed; the connecting screen stays up
 * with its diagnostics until the user taps Start again.
 */
let phase: "waiting" | "session" | "failed" = "waiting";
/** True once the phone's picture has been drawn in this session. */
let videoShown = false;
let sock: ScreenSocket | null = null;
let session: Session | null = null;
let failures = 0;
let reconnectTimer = 0;
let countdownTimer = 0;

const sendControl = (m: Msg, droppable = false) => {
  session?.send(m, droppable);
};

const keyboard = new Keyboard(els.kbd, (m) => sendControl(m));
const touch = new TouchInput(
  els.canvas,
  () => renderer.contentRect(),
  sendControl,
  () => phase === "session" && !!session?.controlOpen,
  () => keyboard.notePointerDown(),
);
els.canvas.addEventListener("pointerup", () => keyboard.restoreFocus());

// ------------------------------------------------------------ video codec choice

/**
 * Which video codec the screen asks for. ?codec=vp8|h264|auto sets it (and remembers it);
 * otherwise the remembered value, which the connect watchdog switches to vp8 when H.264
 * arrives but never decodes.
 */
const CODEC_KEY = "videoCodec";
function isCodecPref(v: unknown): v is CodecPref {
  return v === "auto" || v === "vp8" || v === "h264";
}
function saveCodecPref(v: CodecPref): void {
  try {
    if (v === "auto") localStorage.removeItem(CODEC_KEY);
    else localStorage.setItem(CODEC_KEY, v);
  } catch {
    /* storage unavailable */
  }
}
function loadCodecPref(): CodecPref {
  const fromUrl = params.get("codec");
  if (isCodecPref(fromUrl)) {
    saveCodecPref(fromUrl);
    return fromUrl;
  }
  try {
    const v = localStorage.getItem(CODEC_KEY);
    return isCodecPref(v) ? v : "auto";
  } catch {
    return "auto";
  }
}

const watchSrc = {
  renderer,
  audio,
  socketState: () => sock?.stateName ?? "none",
  codecPref: loadCodecPref(),
};
const watch = new ConnectWatch(watchSrc, els.connectSteps, els.connectDiag, els.connectDetail);
watch.onGiveUp = (g: GiveUp) => {
  if (g.switchCodec) {
    watchSrc.codecPref = g.switchCodec;
    saveCodecPref(g.switchCodec);
  }
  failConnect(g.reason);
};
els.connectRetry.addEventListener("click", () => leaveSession());

/** Disconnect / Cancel / Start again: back to a fresh code from any session state. */
function leaveSession(): void {
  if (phase === "failed") {
    els.connecting.classList.add("hidden");
    failures = 0;
    connect();
  } else if (phase === "session") {
    endSession(null, true);
  }
}

renderer.onFirstFrame = () => {
  videoShown = true;
  watch.stop();
  els.connecting.classList.add("hidden");
};
audio.onStateChange = updateSoundPill;
els.soundPill.addEventListener("click", () => {
  audio.unlock();
  updateSoundPill();
});

// --------------------------------------------------------------------- toolbar

interface ToolButton {
  id: string;
  label: string;
  icon: string;
  action: () => void;
  danger?: boolean;
}

const key = (k: string) => () => sendControl({ t: "key", k });
const buttons: ToolButton[] = [
  { id: "back", label: "Back", icon: ICONS.back, action: key("back") },
  { id: "home", label: "Home", icon: ICONS.home, action: key("home") },
  { id: "recents", label: "Recents", icon: ICONS.recents, action: key("recents") },
  { id: "notifications", label: "Notifs", icon: ICONS.notifications, action: key("notifications") },
  { id: "keyboard", label: "Keyboard", icon: ICONS.keyboard, action: () => keyboard.toggle() },
  { id: "voldown", label: "Vol −", icon: ICONS.volumeDown, action: key("volume_down") },
  { id: "volup", label: "Vol +", icon: ICONS.volumeUp, action: key("volume_up") },
  { id: "sync", label: "Sync", icon: ICONS.sync, action: () => toggleSyncPop() },
  { id: "disconnect", label: "Disconnect", icon: ICONS.disconnect, action: () => leaveSession(), danger: true },
];

for (const b of buttons) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = `tool${b.danger ? " tool-danger" : ""}${b.id === "keyboard" ? " tool-gap" : ""}`;
  btn.id = `tool-${b.id}`;
  btn.innerHTML = b.icon; // static trusted SVG
  const label = document.createElement("span");
  label.textContent = b.label;
  btn.append(label);
  btn.addEventListener("pointerdown", () => keyboard.notePointerDown());
  btn.addEventListener("mousedown", (e) => e.preventDefault()); // don't steal focus from the keyboard input
  btn.addEventListener("click", () => {
    b.action();
    if (b.id !== "keyboard" && b.id !== "disconnect" && b.id !== "sync") keyboard.restoreFocus();
  });
  els.toolbar.append(btn);
}
const kbdButton = document.getElementById("tool-keyboard");
keyboard.onFocusChange = (f) => kbdButton?.classList.toggle("active", f);
const syncButton = document.getElementById("tool-sync");
const syncBadge = document.createElement("i");
syncBadge.className = "tool-badge hidden";
syncButton?.append(syncBadge);

// ------------------------------------------------------------ A/V sync

/**
 * Audio/video offset in ms: positive = audio is delayed, negative = video is
 * delayed. Persisted, and pushed to the session whenever it changes and when a
 * session starts.
 */
const AV_KEY = "avOffsetMs";
const AV_STEP = 20;
const AV_MAX = 500;
let avOffsetMs = loadAvOffset();

function clampAv(v: number): number {
  return Math.max(-AV_MAX, Math.min(AV_MAX, Math.round(v / AV_STEP) * AV_STEP));
}

function loadAvOffset(): number {
  try {
    const v = Number(localStorage.getItem(AV_KEY) ?? 0);
    return Number.isFinite(v) ? clampAv(v) : 0;
  } catch {
    return 0;
  }
}

function setAvOffset(v: number): void {
  avOffsetMs = clampAv(v);
  try {
    if (avOffsetMs === 0) localStorage.removeItem(AV_KEY);
    else localStorage.setItem(AV_KEY, String(avOffsetMs));
  } catch {
    /* storage unavailable: keep it for this page only */
  }
  session?.setAvOffset(avOffsetMs);
  renderSync();
}

function renderSync(): void {
  const abs = Math.abs(avOffsetMs);
  const sign = avOffsetMs > 0 ? "+" : avOffsetMs < 0 ? "\u2212" : "\u00b1";
  const main = document.createElement("span");
  main.textContent = avOffsetMs === 0 ? "In sync" : `${sign}${abs} ms`;
  const sub = document.createElement("span");
  sub.className = "sync-sub";
  sub.textContent = avOffsetMs > 0 ? "sound held back" : avOffsetMs < 0 ? "picture held back" : "no delay";
  els.syncValue.replaceChildren(main, sub);
  els.syncMinus.disabled = avOffsetMs <= -AV_MAX;
  els.syncPlus.disabled = avOffsetMs >= AV_MAX;
  els.syncReset.disabled = avOffsetMs === 0;
  syncBadge.classList.toggle("hidden", avOffsetMs === 0);
}

function toggleSyncPop(open = els.syncPop.classList.contains("hidden")): void {
  els.syncPop.classList.toggle("hidden", !open);
  els.syncPop.parentElement?.classList.toggle("sync-open", open);
  syncButton?.classList.toggle("active", open);
}

for (const [btn, fn] of [
  [els.syncMinus, () => setAvOffset(avOffsetMs - AV_STEP)],
  [els.syncPlus, () => setAvOffset(avOffsetMs + AV_STEP)],
  [els.syncReset, () => setAvOffset(0)],
  [els.syncClose, () => toggleSyncPop(false)],
] as const) {
  btn.addEventListener("mousedown", (e) => e.preventDefault()); // keep the keyboard input focused
  btn.addEventListener("click", fn);
}
// A tap on the phone image closes the popover (the tap still goes to the phone).
els.canvas.addEventListener("pointerdown", () => toggleSyncPop(false));
renderSync();

// ------------------------------------------------------------------ helpers

let toastTimer = 0;
function toast(msg: string): void {
  els.toast.textContent = msg;
  els.toast.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => els.toast.classList.add("hidden"), 4000);
}

function updateSoundPill(): void {
  els.soundPill.classList.toggle("hidden", !(phase === "session" && audio.needsGesture));
}

function show(view: "waiting" | "session"): void {
  const returning = view === "waiting" && els.waiting.classList.contains("hidden");
  els.waiting.classList.toggle("hidden", view !== "waiting");
  if (returning) els.waiting.scrollTop = 0;
  els.session.classList.toggle("hidden", view !== "session");
  if (view === "waiting") {
    light.start();
    light.relayout();
  } else {
    light.stop(); // the GPU belongs to the video now
  }
}

/**
 * Pairing transition: the QR window opens out to fill the screen, its light flooding in and
 * dimming to the session's black. Resolves when the screen is covered (or at once, with
 * reduced motion or when the window isn't on screen).
 */
function openWindow(): Promise<void> {
  const rect = els.qrCard.offsetParent ? els.qrCard.getBoundingClientRect() : null;
  if (reducedMotion.matches || !rect || rect.width === 0 || els.waiting.classList.contains("hidden")) {
    return Promise.resolve();
  }
  const portal = document.createElement("div");
  portal.className = "portal";
  portal.setAttribute("aria-hidden", "true");
  const place = (x: number, y: number, w: number, h: number) => {
    portal.style.left = `${x}px`;
    portal.style.top = `${y}px`;
    portal.style.width = `${w}px`;
    portal.style.height = `${h}px`;
  };
  place(rect.left, rect.top, rect.width, rect.height);
  document.body.append(portal);
  void portal.getBoundingClientRect(); // commit the start state before transitioning
  portal.classList.add("open");
  place(0, 0, window.innerWidth, window.innerHeight);
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
      portal.classList.add("gone");
      window.setTimeout(() => portal.remove(), 420);
    };
    portal.addEventListener("transitionend", (e) => {
      if (e.propertyName === "width") finish();
    });
    window.setTimeout(finish, 900);
  });
}

// ------------------------------------------------------------- welcome / QR modes

/**
 * The QR card shows either the pairing QR (for the in-app scanner) or a download
 * QR for /app (for the phone's camera). Never both: the in-app scanner only
 * accepts pairing URLs.
 */
const APP_URL = `${location.origin}/app`;
const DOWNLOAD_QR_MS = 45_000;
let qrMode: "pair" | "download" = "pair";
let qrModeTimer = 0;
let pairUrl: string | null = null;
let codeLive = false;

const ua = navigator.userAgent;
const isPhone =
  !/Tesla/i.test(ua) && (/Android|iPhone|iPod/i.test(ua) || window.matchMedia("(max-width: 600px)").matches);

function renderQr(): void {
  const url = qrMode === "download" ? APP_URL : pairUrl;
  els.qr.classList.add("swap");
  els.qr.replaceChildren(...(url ? [qrSvg(url)] : []));
  els.qr.classList.toggle("faded", qrMode === "pair" && !codeLive);
  requestAnimationFrame(() => els.qr.classList.remove("swap"));
}

function setQrMode(mode: "pair" | "download"): void {
  clearTimeout(qrModeTimer);
  if (mode === "download" && isPhone) {
    // A QR is no use on the phone itself: go straight to the download page.
    location.href = "/app";
    return;
  }
  const changed = mode !== qrMode;
  qrMode = mode;
  const dl = mode === "download";
  els.waiting.dataset.qr = mode;
  els.windowLabel.textContent = dl ? "Scan with your camera" : "Scan with Oriel";
  els.qrCaption.textContent = dl ? "Scan with your phone's camera to download Oriel for Android." : "";
  els.qrCaption.classList.toggle("hidden", !dl);
  els.qr.setAttribute("aria-label", dl ? "QR code: download the Oriel app" : "Pairing QR code");
  els.qrUrl.textContent = dl ? APP_URL.replace(/^https?:\/\//, "") : "";
  els.qrUrl.classList.toggle("hidden", !dl);
  els.qrBack.classList.toggle("hidden", !dl);
  // The "Back to pairing" button sits under the QR; hide the top toggle meanwhile.
  els.getAppToggle.classList.toggle("invisible", dl);
  if (changed) renderQr();
  light.relayout();
  if (dl) qrModeTimer = window.setTimeout(() => setQrMode("pair"), DOWNLOAD_QR_MS);
}

function setPhoneIntro(on: boolean): void {
  els.phoneIntro.classList.toggle("hidden", !on);
  els.welcomeMain.classList.toggle("hidden", on);
  els.welcomeFoot?.classList.toggle("hidden", on);
  els.getAppToggle.classList.toggle("hidden", on);
  els.waiting.classList.toggle("intro", on);
  light.relayout();
}

els.qrBack.addEventListener("click", () => setQrMode("pair"));
els.showPairing.addEventListener("click", () => setPhoneIntro(false));
setPhoneIntro(isPhone);

// ------------------------------------------------------------- waiting state

function connect(): void {
  clearTimeout(reconnectTimer);
  phase = "waiting";
  show("waiting");
  const s = new ScreenSocket("/ws/screen");
  sock = s;
  let gotCode = false;

  s.onMessage = (m) => {
    if (sock !== s) return;
    switch (m.t) {
      case "code":
        if (typeof m.code === "string") {
          gotCode = true;
          failures = 0;
          showCode(m.code, Number(m.expiresAt));
        }
        break;
      case "expired":
        clearCode("Code expired — getting a new one…");
        break;
      case "paired":
        if (phase === "waiting") startSession(s, m);
        break;
      case "offer":
      case "ice":
        session?.onSignal(m);
        break;
      case "bye":
        if (phase !== "session") break;
        // Phone's signaling dropped but the P2P stream may be fine (e.g. a cellular
        // blip while streaming over the hotspot): keep going until the link itself dies.
        if (m.reason === "signal-lost" && session?.connected) {
          detachSignaling(s);
          break;
        }
        endSession("Phone disconnected");
        break;
    }
  };

  s.onClose = () => {
    if (sock !== s) return;
    sock = null;
    if (phase === "session") {
      if (session?.connected) return; // P2P still up; ICE restarts just aren't possible now
      endSession("Connection to server lost");
      return;
    }
    if (!gotCode) failures++;
    scheduleReconnect();
  };
}

/** Drop the signaling socket but keep the live P2P session running. */
function detachSignaling(s: ScreenSocket): void {
  if (sock !== s) return;
  sock = null;
  s.close();
}

function scheduleReconnect(): void {
  clearCode();
  if (failures === 0) {
    els.status.textContent = "Getting a new code…";
    reconnectTimer = window.setTimeout(connect, 250);
    return;
  }
  const delay = Math.min(15_000, 1000 * 2 ** (failures - 1)) * (0.8 + Math.random() * 0.4);
  els.status.textContent = `Can't reach the server. Retrying in ${Math.ceil(delay / 1000)} s…`;
  reconnectTimer = window.setTimeout(connect, delay);
}

function renderCode(a: string, b: string, live: boolean): void {
  // Each digit sits in its own mask (.d) so it can rise into place, staggered by --i.
  let i = 0;
  const half = (t: string) => {
    const el = document.createElement("span");
    el.className = "code-half";
    for (const ch of t) {
      const mask = document.createElement("span");
      mask.className = "d";
      const glyph = document.createElement("span");
      glyph.textContent = ch;
      glyph.style.setProperty("--i", String(i++));
      mask.append(glyph);
      el.append(mask);
    }
    return el;
  };
  els.code.replaceChildren(half(a), half(b));
  els.code.classList.toggle("live", live);
  if (live) {
    // Re-trigger the arrival animation for each new code.
    els.code.classList.remove("arrive");
    void els.code.offsetWidth;
    els.code.classList.add("arrive");
  }
}

function showCode(code: string, expiresAt: number): void {
  renderCode(code.slice(0, 3), code.slice(3), true);
  els.code.setAttribute("aria-label", `Pairing code ${code.split("").join(" ")}`);
  light.setLit(true);
  pairUrl = `${location.origin}/p/${code}`;
  codeLive = true;
  if (qrMode === "pair") renderQr();

  // Trust the server's expiry unless the car's clock is clearly off.
  let remaining = expiresAt - Date.now();
  if (!(remaining > 0 && remaining <= 61_000)) remaining = 60_000;
  const deadline = performance.now() + remaining;
  const total = remaining;
  clearInterval(countdownTimer);
  const tick = () => {
    const left = Math.max(0, deadline - performance.now());
    els.countdownBar.style.strokeDasharray = `${(left / total).toFixed(4)} 1`;
    light.setProgress(1 - left / total);
    els.status.textContent = left > 0 ? `Code expires in ${Math.ceil(left / 1000)} s` : "Getting a new code…";
    if (left <= 0) clearInterval(countdownTimer);
  };
  tick();
  countdownTimer = window.setInterval(tick, 250);
}

function clearCode(status?: string): void {
  clearInterval(countdownTimer);
  renderCode("–––", "–––", false);
  els.code.removeAttribute("aria-label");
  light.setLit(false);
  light.setProgress(0);
  codeLive = false;
  if (qrMode === "pair") els.qr.classList.add("faded");
  els.countdownBar.style.strokeDasharray = "0 1";
  if (status) els.status.textContent = status;
}

// ------------------------------------------------------------- session state

function startSession(s: ScreenSocket, m: Msg): void {
  phase = "session";
  clearInterval(countdownTimer);
  setQrMode("pair");
  const device = typeof m.device === "string" && m.device.trim() ? m.device.trim() : "your phone";
  const iceServers = Array.isArray(m.iceServers) ? (m.iceServers as RTCIceServer[]) : [];

  videoShown = false;
  els.connectingText.textContent = `Connecting to ${device}…`;
  els.connecting.classList.remove("hidden", "failed");
  els.connectRetry.textContent = "Cancel";
  // The window opens first; the connecting screen is waiting behind it. If the session already
  // ended by then, connect() has put the welcome screen back and this does nothing.
  void openWindow().then(() => {
    if (phase !== "waiting") show("session");
  });
  watch.start(device, iceServers);

  try {
    session = new Session(
      iceServers,
      {
        signal: (msg) => s.send(msg),
        onVideoTrack: (track) => renderer.setTrack(track),
        onAudioTrack: (track) => {
          audio.setTrack(track);
          updateSoundPill();
        },
        onControlOpen: () => {},
        onControlMessage: handleControlMessage,
        onEnd: (reason) => endSession(reason),
      },
      watchSrc.codecPref,
    );
  } catch (err) {
    session = null;
    const e = err as Error;
    console.error("RTCPeerConnection failed", err);
    failConnect(`This browser couldn't open a WebRTC connection (${e?.name ?? "Error"}: ${e?.message ?? String(err)}).`);
    return;
  }
  watch.attach(session);
  session.setAvOffset(avOffsetMs);
  audio.unlock(); // works if the page already has user activation
  void wakeLock.acquire();
  updateSoundPill();
}

function handleControlMessage(m: Msg): void {
  switch (m.t) {
    case "screen":
      renderer.setSizeHint(Number(m.w), Number(m.h));
      break;
    case "ime":
      if (m.show === true) keyboard.show();
      else if (m.show === false) keyboard.hide();
      break;
  }
}

/**
 * A connection attempt failed before any video showed: tear everything down but keep the
 * connecting screen, frozen with its diagnostics, until the user taps Start again.
 */
function failConnect(reason: string): void {
  if (phase !== "session") return;
  phase = "failed";
  watch.fail(reason);
  els.connectingText.textContent = "Couldn't show the phone's screen";
  els.connecting.classList.add("failed");
  els.connecting.classList.remove("hidden");
  els.connectRetry.textContent = "Start again";
  teardown(true);
}

/** Close the session, media, and signaling socket (no UI changes). */
function teardown(sendBye: boolean): void {
  if (sendBye) sock?.send({ t: "bye" });
  session?.close(); // also says bye on the data channel if it is open
  session = null;
  renderer.stop();
  audio.stop();
  touch.reset();
  keyboard.hide();
  toggleSyncPop(false);
  void wakeLock.release();
  const old = sock;
  sock = null;
  old?.close();
  updateSoundPill();
}

/** Tear down the session and go back to waiting for a new code. */
function endSession(message: string | null, sendBye = false): void {
  if (phase !== "session") return;
  // Failed before the picture ever showed: stay on the connecting screen with the details.
  if (!videoShown && message) {
    failConnect(message);
    return;
  }
  phase = "waiting";
  watch.stop();
  teardown(sendBye);
  if (message) toast(message);
  failures = 0;
  connect();
}

// ----------------------------------------------------------------------- boot

if (params.get("debug") === "1") {
  startDebugOverlay(els.debug, {
    renderer,
    audio,
    session: () => session,
    phase: () => phase,
    socketState: () => sock?.stateName ?? "none",
  });
}

// ------------------------------------------------------------- scrolling

/**
 * The welcome view scrolls down into "How it works". The light belongs to the first screen:
 * it follows the tile as it scrolls away, fades out, and stops drawing once it is gone.
 */
let scrollQueued = false;
els.waiting.addEventListener(
  "scroll",
  () => {
    if (scrollQueued) return;
    scrollQueued = true;
    requestAnimationFrame(() => {
      scrollQueued = false;
      const o = Math.max(0, 1 - els.waiting.scrollTop / (els.waiting.clientHeight * 0.7));
      els.light.style.setProperty("--light", o.toFixed(3));
      light.setVisible(o > 0.002);
      light.setScroll(els.waiting.scrollTop);
      light.relayout();
    });
  },
  { passive: true },
);

// Blocks below the fold rise in once; the diagram animates only while it is on screen.
if ("IntersectionObserver" in window) {
  els.waiting.classList.add("reveal-ready");
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (e.target.classList.contains("diagram")) e.target.classList.toggle("playing", e.isIntersecting);
        if (e.isIntersecting) e.target.classList.add("in");
      }
    },
    { root: els.waiting, threshold: 0.12 },
  );
  for (const el of els.waiting.querySelectorAll(".reveal")) io.observe(el);
}

document.fonts?.ready.then(() => light.relayout()).catch(() => {});
// The carved wordmark needs its typeface before it is drawn into the wall.
document.fonts?.load('400 100px "Instrument Serif"').then(() => light.relayout()).catch(() => {});
connect();
