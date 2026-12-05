/**
 * Tesla Phone — screen side. States:
 *   waiting  : /ws/screen open, showing code + QR, auto-renewing on expiry
 *   session  : paired with a phone, WebRTC video/audio + control channel
 * See docs/PROTOCOL.md.
 */
import "./style.css";
import { AudioOut } from "./audio";
import { startDebugOverlay } from "./debug";
import { ICONS } from "./icons";
import { Keyboard, TouchInput } from "./input";
import { qrSvg } from "./qr";
import { Renderer } from "./renderer";
import { Session } from "./session";
import { ScreenSocket, type Msg } from "./signaling";
import { WakeLock } from "./wakelock";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const els = {
  waiting: $("waiting"),
  session: $("session"),
  code: $("code"),
  qr: $("qr"),
  countdownBar: $("countdown-bar"),
  status: $("status"),
  phoneIntro: $("phone-intro"),
  showPairing: $<HTMLButtonElement>("show-pairing"),
  welcomeMain: $("welcome-main"),
  welcomeFoot: document.querySelector<HTMLElement>(".welcome-foot"),
  getAppToggle: $<HTMLButtonElement>("get-app-toggle"),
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

let phase: "waiting" | "session" = "waiting";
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

renderer.onFirstFrame = () => els.connecting.classList.add("hidden");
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
  { id: "disconnect", label: "Disconnect", icon: ICONS.disconnect, action: () => endSession(null, true), danger: true },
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
  els.waiting.classList.toggle("hidden", view !== "waiting");
  els.session.classList.toggle("hidden", view !== "session");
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
  els.qrCaption.replaceChildren();
  if (dl) {
    els.qrCaption.textContent = "Scan with your phone's camera to download";
  } else {
    const b = document.createElement("b");
    b.textContent = "Tesla Phone";
    els.qrCaption.append("Scan in the ", b, " app");
  }
  els.qr.setAttribute("aria-label", dl ? "QR code: download the Tesla Phone app" : "Pairing QR code");
  els.qrUrl.textContent = dl ? APP_URL.replace(/^https?:\/\//, "") : "";
  els.qrUrl.classList.toggle("hidden", !dl);
  els.qrBack.classList.toggle("hidden", !dl);
  // The "Back to pairing" button sits under the QR; hide the top toggle meanwhile.
  els.getAppToggle.classList.toggle("invisible", dl);
  if (changed) renderQr();
  if (dl) qrModeTimer = window.setTimeout(() => setQrMode("pair"), DOWNLOAD_QR_MS);
}

function setPhoneIntro(on: boolean): void {
  els.phoneIntro.classList.toggle("hidden", !on);
  els.welcomeMain.classList.toggle("hidden", on);
  els.welcomeFoot?.classList.toggle("hidden", on);
  els.getAppToggle.classList.toggle("hidden", on);
}

els.getAppToggle.addEventListener("click", () => setQrMode(qrMode === "pair" ? "download" : "pair"));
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

function showCode(code: string, expiresAt: number): void {
  els.code.textContent = `${code.slice(0, 3)} ${code.slice(3)}`;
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
    els.countdownBar.style.transform = `scaleX(${(left / total).toFixed(4)})`;
    els.status.textContent = left > 0 ? `Code expires in ${Math.ceil(left / 1000)} s` : "Getting a new code…";
    if (left <= 0) clearInterval(countdownTimer);
  };
  tick();
  countdownTimer = window.setInterval(tick, 250);
}

function clearCode(status?: string): void {
  clearInterval(countdownTimer);
  els.code.textContent = "––– –––";
  codeLive = false;
  if (qrMode === "pair") els.qr.classList.add("faded");
  els.countdownBar.style.transform = "scaleX(0)";
  if (status) els.status.textContent = status;
}

// ------------------------------------------------------------- session state

function startSession(s: ScreenSocket, m: Msg): void {
  phase = "session";
  clearInterval(countdownTimer);
  setQrMode("pair");
  const device = typeof m.device === "string" && m.device.trim() ? m.device.trim() : "your phone";
  const iceServers = Array.isArray(m.iceServers) ? (m.iceServers as RTCIceServer[]) : [];

  els.connectingText.textContent = `Connecting to ${device}…`;
  els.connecting.classList.remove("hidden");
  show("session");

  session = new Session(iceServers, {
    signal: (msg) => s.send(msg),
    onVideoTrack: (track) => renderer.setTrack(track),
    onAudioTrack: (track) => {
      audio.setTrack(track);
      updateSoundPill();
    },
    onControlOpen: () => {},
    onControlMessage: handleControlMessage,
    onEnd: (reason) => endSession(reason),
  });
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

/** Tear down the session and go back to waiting for a new code. */
function endSession(message: string | null, sendBye = false): void {
  if (phase !== "session") return;
  phase = "waiting";
  if (sendBye) sock?.send({ t: "bye" });
  session?.close();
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

connect();
