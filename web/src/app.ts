/**
 * /app — the download page.
 *   - Fills in size, date and SHA-256 from /apk.json (written by scripts/copy-apk.mjs).
 *   - On a computer or a car, shows a lit QR tile that opens this page on a phone.
 *   - On an iPhone, says so (politely, mostly).
 *   - The same light field as the pairing screen, with the wordmark carved into the wall.
 */
import "./app.css";
import { LightField } from "./lightfield";
import { qrSvg } from "./qr";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const ua = navigator.userAgent;
const isIOS = /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1);
const isPhone = isIOS || (/Android/i.test(ua) && /Mobile/i.test(ua)) || window.matchMedia("(max-width: 600px)").matches;

for (const el of document.querySelectorAll(".site-host")) el.textContent = location.host;

// ------------------------------------------------------------------ QR / phone

const qrPanel = $("qr-panel");
const qrCard = $("qr-card");
if (isPhone) {
  // A QR is no use on the phone itself.
  qrPanel.classList.add("hidden");
  document.body.classList.add("on-phone");
} else {
  $("qr").replaceChildren(qrSvg(`${location.origin}/app`));
}

const download = $<HTMLAnchorElement>("download");
function disableDownload(label: string): void {
  download.classList.add("is-disabled");
  download.removeAttribute("href");
  download.setAttribute("aria-disabled", "true");
  $("download-label").textContent = label;
}

if (isIOS) {
  disableDownload("Not on iPhone");
  $("meta").classList.add("hidden");
  $("ios-note").classList.remove("hidden");
} else if (!isPhone) {
  $("download-label").textContent = "Download APK";
}

// ------------------------------------------------------------------ APK info

interface ApkInfo {
  size: number;
  sha256: string;
  builtAt?: string;
}

fetch("/apk.json", { cache: "no-cache" })
  .then((r) => {
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json() as Promise<ApkInfo>;
  })
  .then((info) => {
    if (!info || typeof info.size !== "number" || typeof info.sha256 !== "string") throw new Error("bad apk.json");
    const parts = ["Android 10+", `${(info.size / 1048576).toFixed(1)} MB`];
    const d = new Date(info.builtAt ?? "");
    if (!Number.isNaN(d.getTime())) {
      parts.push(`updated ${d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })}`);
    }
    if (!isIOS) $("meta").textContent = parts.join(" · ");
    // Group the hash in 8-character blocks so it wraps cleanly on a phone.
    $("sha").textContent = info.sha256.toLowerCase().replace(/(.{8})(?!$)/g, "$1 ");
    $("hash").classList.remove("hidden");
  })
  .catch(() => {
    if (isIOS) return;
    disableDownload("Not available");
    $("meta").classList.add("hidden");
    $("unavailable").classList.remove("hidden");
  });

// ------------------------------------------------------------------ light

const canvas = $<HTMLCanvasElement>("light");
const light = new LightField(
  canvas,
  () => ({ window: qrCard.offsetParent ? qrCard.getBoundingClientRect() : null }),
  { wordmark: "Oriel", wordmarkFont: "Instrument Serif" },
);
light.setLit(true);
light.setProgress(0.25);
light.start();

let queued = false;
window.addEventListener(
  "scroll",
  () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      const o = Math.max(0, 1 - window.scrollY / (window.innerHeight * 0.7));
      canvas.style.setProperty("--light", o.toFixed(3));
      light.setVisible(o > 0.002);
      light.setScroll(window.scrollY);
      light.relayout();
    });
  },
  { passive: true },
);

document.fonts?.ready.then(() => light.relayout()).catch(() => {});
document.fonts?.load('400 100px "Instrument Serif"').then(() => light.relayout()).catch(() => {});

// ------------------------------------------------------------------ reveal

if ("IntersectionObserver" in window) {
  document.body.classList.add("reveal-ready");
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        e.target.classList.add("in");
        io.unobserve(e.target);
      }
    },
    { threshold: 0.1 },
  );
  for (const el of document.querySelectorAll(".reveal")) io.observe(el);
}
