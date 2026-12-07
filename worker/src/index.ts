/**
 * Oriel signaling Worker. See docs/PROTOCOL.md (the contract).
 *
 * Routes handled here (everything else is a static asset, see wrangler.jsonc):
 *   GET /healthz       -> "ok"
 *   GET /ws/screen     -> allocate a code, hand the WebSocket to PairingRoom(code)
 *   GET /ws/phone      -> join PairingRoom(code)
 *   GET /p/:code       -> static "open the app instead" page
 *
 * Never log pairing codes or SDP.
 */
export { PairingRoom } from "./room";

export interface Env {
  ASSETS: Fetcher;
  ROOMS: DurableObjectNamespace;
  JOIN_LIMITER: RateLimit;
  SCREEN_LIMITER: RateLimit;
  TURN_KEY_ID?: string;
  TURN_KEY_API_TOKEN?: string;
}

const CODE_RE = /^\d{6}$/;
const MAX_ALLOC_TRIES = 5;

/**
 * Same policy as web/public/_headers. `_headers` is not applied to responses
 * produced by Worker code, so we add the headers ourselves.
 */
const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; " +
    "connect-src 'self'; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

function withSecurityHeaders(res: Response): Response {
  // 101 (WebSocket) responses must be passed through untouched.
  if (res.status === 101) return res;
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) out.headers.set(k, v);
  return out;
}

function text(status: number, body: string): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/** Uniform 6-digit code 000000-999999 (rejection sampling, no modulo bias). */
function randomCode(): string {
  const buf = new Uint32Array(1);
  const limit = Math.floor(0x1_0000_0000 / 1_000_000) * 1_000_000;
  for (;;) {
    crypto.getRandomValues(buf);
    if (buf[0]! < limit) return (buf[0]! % 1_000_000).toString().padStart(6, "0");
  }
}

/** Trim to 64 chars, strip control characters. */
function sanitizeDevice(raw: string | null): string {
  if (!raw) return "";
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "").trim().slice(0, 64).trim();
}

/**
 * Rate-limit key for a client: the IPv4 address, or the /64 network of an IPv6 address.
 * One IPv6 subscriber usually holds a whole /64 (2^64 addresses), so limiting single
 * IPv6 addresses would limit nothing.
 */
export function clientKey(ip: string | null): string {
  if (!ip) return "unknown";
  if (!ip.includes(":")) return ip;
  const v4 = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (v4) return v4[1]!;
  const [head = "", tail] = ip.toLowerCase().split("::", 2);
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const groups = tail === undefined ? front : [...front, ...Array(Math.max(0, 8 - front.length - back.length)).fill("0"), ...back];
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":") + "::/64";
}

function isWebSocketUpgrade(req: Request): boolean {
  return req.headers.get("Upgrade")?.toLowerCase() === "websocket";
}

async function handleScreen(req: Request, env: Env, url: URL): Promise<Response> {
  if (req.headers.get("Origin") !== url.origin) return text(403, "forbidden");
  if (!isWebSocketUpgrade(req)) return text(426, "websocket upgrade required");

  const { success } = await env.SCREEN_LIMITER.limit({ key: clientKey(req.headers.get("CF-Connecting-IP")) });
  if (!success) return text(429, "too many attempts");

  for (let i = 0; i < MAX_ALLOC_TRIES; i++) {
    const code = randomCode();
    const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
    const inner = new URL("https://room.internal/screen");
    inner.searchParams.set("code", code);
    const res = await stub.fetch(new Request(inner, { headers: req.headers }));
    if (res.status === 409) continue; // room busy, try another code
    return res;
  }
  return text(503, "no free code, try again");
}

async function handlePhone(req: Request, env: Env, url: URL): Promise<Response> {
  const origin = req.headers.get("Origin");
  if (origin !== null && origin !== url.origin) return text(403, "forbidden");

  const code = url.searchParams.get("code") ?? "";
  if (!CODE_RE.test(code)) return text(400, "bad code");
  if (!isWebSocketUpgrade(req)) return text(426, "websocket upgrade required");

  const { success } = await env.JOIN_LIMITER.limit({ key: clientKey(req.headers.get("CF-Connecting-IP")) });
  if (!success) return text(429, "too many attempts");

  const device = sanitizeDevice(url.searchParams.get("device"));
  const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
  const inner = new URL("https://room.internal/phone");
  inner.searchParams.set("device", device);
  const res = await stub.fetch(new Request(inner, { headers: req.headers }));
  if (res.status === 404) return json(404, { error: "invalid_or_expired" });
  return res;
}

async function handlePairPage(env: Env, url: URL): Promise<Response> {
  // Any /p/<anything> shows the same static page (web/public/p/index.html).
  return env.ASSETS.fetch(new Request(new URL("/p/", url.origin)));
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    let res: Response;
    try {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res = text(405, "method not allowed");
      } else if (url.pathname === "/healthz") {
        res = text(200, "ok");
      } else if (url.pathname === "/ws/screen") {
        res = await handleScreen(req, env, url);
      } else if (url.pathname === "/ws/phone") {
        res = await handlePhone(req, env, url);
      } else if (url.pathname === "/p" || url.pathname.startsWith("/p/")) {
        res = await handlePairPage(env, url);
      } else {
        res = await env.ASSETS.fetch(req);
      }
    } catch (err) {
      console.error("unhandled error", (err as Error)?.name, (err as Error)?.message);
      res = text(500, "internal error");
    }
    return withSecurityHeaders(res);
  },
} satisfies ExportedHandler<Env>;
