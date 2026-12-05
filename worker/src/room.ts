/**
 * PairingRoom Durable Object: one instance per 6-digit code.
 *
 *   (none) --screen--> WAITING --phone (< 60 s)--> PAIRED --bye/disconnect--> CLOSED
 *                        \--60 s alarm--> CLOSED (screen gets "expired")
 *
 * Uses the WebSocket Hibernation API, so in-memory fields may be lost at any
 * time between events. All room state lives in ctx.storage; sockets are found
 * again with ctx.getWebSockets(tag). Each WebSocket carries two tags: its role
 * ("screen" / "phone") and "s:<session>", so late events from a previous room
 * that used the same code can never touch the current one.
 *
 * Never log codes or SDP.
 */
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./index";

type Role = "screen" | "phone";

interface RoomState {
  state: "WAITING" | "PAIRED";
  session: string;
  expiresAt: number;
}

const CODE_TTL_MS = 60_000;
const PAIRED_CHECK_MS = 10 * 60_000;
const MAX_FRAME_BYTES = 64 * 1024;
const RELAYED = new Set(["offer", "answer", "ice"]);
const STUN_ONLY: RTCIceServerLike[] = [{ urls: "stun:stun.cloudflare.com:3478" }];
const BYE_PEER_LEFT = JSON.stringify({ t: "bye", reason: "peer-left" });
/** The other side's signaling socket dropped. The P2P link may still be alive (docs/PROTOCOL.md §3). */
const BYE_SIGNAL_LOST = JSON.stringify({ t: "bye", reason: "signal-lost" });

interface RTCIceServerLike {
  urls: string | string[];
  username?: string;
  credential?: string;
}

const encoder = new TextEncoder();

function frameTooBig(msg: string): boolean {
  if (msg.length > MAX_FRAME_BYTES) return true;
  if (msg.length * 3 <= MAX_FRAME_BYTES) return false;
  return encoder.encode(msg).byteLength > MAX_FRAME_BYTES;
}

export class PairingRoom extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Answered by the runtime without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
  }

  // ---------------------------------------------------------------- helpers

  private async load(): Promise<RoomState | undefined> {
    return this.ctx.storage.get<RoomState>("room");
  }

  private tagsOf(ws: WebSocket): { role?: Role; session?: string } {
    const tags = this.ctx.getTags(ws);
    const role = tags.find((t) => t === "screen" || t === "phone") as Role | undefined;
    const session = tags.find((t) => t.startsWith("s:"))?.slice(2);
    return { role, session };
  }

  private sockets(role: Role, session: string): WebSocket[] {
    return this.ctx
      .getWebSockets(role)
      .filter((ws) => this.tagsOf(ws).session === session && ws.readyState === WebSocket.OPEN);
  }

  private static send(ws: WebSocket, msg: string): void {
    try {
      ws.send(msg);
    } catch {
      /* socket already gone */
    }
  }

  private static close(ws: WebSocket, code = 1000, reason = ""): void {
    try {
      ws.close(code, reason);
    } catch {
      /* already closed */
    }
  }

  /** Tear the room down: optionally notify sockets, close them, wipe storage. */
  private async closeRoom(session: string, notify?: { msg: string; except?: WebSocket }): Promise<void> {
    for (const role of ["screen", "phone"] as const) {
      for (const ws of this.ctx.getWebSockets(role)) {
        if (this.tagsOf(ws).session !== session) continue;
        if (notify && ws !== notify.except && ws.readyState === WebSocket.OPEN) {
          PairingRoom.send(ws, notify.msg);
        }
        PairingRoom.close(ws, 1000, "closed");
      }
    }
    const cur = await this.load();
    if (!cur || cur.session === session) {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
    }
  }

  // ------------------------------------------------------------------ fetch

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("websocket upgrade required", { status: 426 });
    }
    if (url.pathname === "/screen") return this.onScreen(url.searchParams.get("code") ?? "");
    if (url.pathname === "/phone") return this.onPhone(url.searchParams.get("device") ?? "");
    return new Response("not found", { status: 404 });
  }

  private async onScreen(code: string): Promise<Response> {
    const cur = await this.load();
    if (cur) {
      const live =
        cur.state === "PAIRED"
          ? this.sockets("screen", cur.session).length + this.sockets("phone", cur.session).length > 0
          : Date.now() < cur.expiresAt && this.sockets("screen", cur.session).length > 0;
      if (live) return new Response("busy", { status: 409 });
      // Stale leftovers (should be rare): clean up and reuse the code.
      await this.closeRoom(cur.session);
    }
    // Close any sockets still lingering from older sessions.
    for (const ws of this.ctx.getWebSockets()) PairingRoom.close(ws, 1000, "closed");

    const session = crypto.randomUUID();
    const expiresAt = Date.now() + CODE_TTL_MS;
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server, ["screen", `s:${session}`]);
    await this.ctx.storage.put<RoomState>("room", { state: "WAITING", session, expiresAt });
    await this.ctx.storage.setAlarm(expiresAt);
    server.send(JSON.stringify({ t: "code", code, expiresAt }));
    return new Response(null, { status: 101, webSocket: client });
  }

  private async onPhone(device: string): Promise<Response> {
    const notFound = () => new Response("invalid_or_expired", { status: 404 });
    const cur = await this.load();
    if (!cur || cur.state !== "WAITING" || Date.now() >= cur.expiresAt) return notFound();
    if (this.sockets("screen", cur.session).length === 0) return notFound();

    // Claim the room before any await that could let another join interleave.
    const session = cur.session;
    await this.ctx.storage.put<RoomState>("room", { ...cur, state: "PAIRED" });
    // Keep an occasional alarm as a safety net to wipe storage if both sockets vanish silently.
    await this.ctx.storage.setAlarm(Date.now() + PAIRED_CHECK_MS);

    const iceServers = await this.mintIceServers();

    // The screen may have left while we were minting credentials.
    const screens = this.sockets("screen", session);
    const after = await this.load();
    if (screens.length === 0 || !after || after.session !== session) {
      await this.closeRoom(session);
      return notFound();
    }

    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server, ["phone", `s:${session}`]);
    server.send(JSON.stringify({ t: "paired", iceServers }));
    const toScreen = JSON.stringify({ t: "paired", device, iceServers });
    for (const ws of screens) PairingRoom.send(ws, toScreen);
    return new Response(null, { status: 101, webSocket: client });
  }

  // ------------------------------------------------------------- TURN creds

  private async mintIceServers(): Promise<RTCIceServerLike[]> {
    const keyId = this.env.TURN_KEY_ID;
    const token = this.env.TURN_KEY_API_TOKEN;
    if (!keyId || !token) return STUN_ONLY;
    try {
      const res = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ ttl: 86400 }),
          signal: AbortSignal.timeout(4000),
        },
      );
      if (!res.ok) {
        console.warn("TURN credential request failed", res.status);
        return STUN_ONLY;
      }
      const body = (await res.json()) as { iceServers?: unknown };
      const raw = Array.isArray(body.iceServers) ? body.iceServers : body.iceServers ? [body.iceServers] : [];
      const servers = raw
        .map((s) => normalizeIceServer(s))
        .filter((s): s is RTCIceServerLike => s !== null);
      return servers.length > 0 ? servers : STUN_ONLY;
    } catch (err) {
      console.warn("TURN credential request error", (err as Error)?.name);
      return STUN_ONLY;
    }
  }

  // ---------------------------------------------------- hibernation events

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return; // text frames only
    if (frameTooBig(message)) return;

    let msg: { t?: unknown };
    try {
      msg = JSON.parse(message) as { t?: unknown };
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object" || typeof msg.t !== "string") return;

    if (msg.t === "ping") {
      // Normally handled by the auto-response; this covers non-identical encodings.
      PairingRoom.send(ws, '{"t":"pong"}');
      return;
    }

    const { role, session } = this.tagsOf(ws);
    const cur = await this.load();
    if (!role || !session || !cur || cur.session !== session) {
      PairingRoom.close(ws, 1000, "closed");
      return;
    }

    if (msg.t === "bye") {
      await this.closeRoom(session, cur.state === "PAIRED" ? { msg: BYE_PEER_LEFT, except: ws } : undefined);
      return;
    }

    if (cur.state !== "PAIRED" || !RELAYED.has(msg.t)) return;
    const other: Role = role === "screen" ? "phone" : "screen";
    for (const peer of this.sockets(other, session)) PairingRoom.send(peer, message);
  }

  async webSocketClose(ws: WebSocket, code: number, _reason: string, _wasClean: boolean): Promise<void> {
    await this.onSocketGone(ws);
    PairingRoom.close(ws, code === 1005 || code === 1006 ? 1000 : code, "closed");
  }

  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    await this.onSocketGone(ws);
  }

  private async onSocketGone(ws: WebSocket): Promise<void> {
    const { session } = this.tagsOf(ws);
    const cur = await this.load();
    if (!session || !cur || cur.session !== session) return;
    await this.closeRoom(session, cur.state === "PAIRED" ? { msg: BYE_SIGNAL_LOST, except: ws } : undefined);
  }

  // ------------------------------------------------------------------ alarm

  async alarm(): Promise<void> {
    const cur = await this.load();
    if (!cur) {
      await this.ctx.storage.deleteAll();
      return;
    }
    if (cur.state === "WAITING") {
      if (Date.now() < cur.expiresAt) {
        await this.ctx.storage.setAlarm(cur.expiresAt);
        return;
      }
      await this.closeRoom(cur.session, { msg: JSON.stringify({ t: "expired" }) });
      return;
    }
    // PAIRED: keep relaying while both sides are connected.
    const both =
      this.sockets("screen", cur.session).length > 0 && this.sockets("phone", cur.session).length > 0;
    if (both) {
      await this.ctx.storage.setAlarm(Date.now() + PAIRED_CHECK_MS);
    } else {
      await this.closeRoom(cur.session, { msg: BYE_SIGNAL_LOST });
    }
  }
}

/** Accept {urls, username?, credential?}; drop port-53 URLs (blocked by browsers, cause ICE timeouts). */
function normalizeIceServer(s: unknown): RTCIceServerLike | null {
  if (!s || typeof s !== "object") return null;
  const o = s as Record<string, unknown>;
  const list = (Array.isArray(o.urls) ? o.urls : [o.urls]).filter(
    (u): u is string => typeof u === "string" && !/:53(\?|$)/.test(u),
  );
  if (list.length === 0) return null;
  const out: RTCIceServerLike = { urls: list.length === 1 ? list[0]! : list };
  if (typeof o.username === "string") out.username = o.username;
  if (typeof o.credential === "string") out.credential = o.credential;
  return out;
}
