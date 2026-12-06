# Protocol

The contract between the three components. **Change this file first** when changing any wire format, then update the code on both sides.

Components:

- **screen** — the web page running in the Tesla browser (`web/`)
- **phone** — the Android app (`android/`)
- **server** — Cloudflare Worker + `PairingRoom` Durable Object (`worker/`)

All signaling is JSON text frames over WebSocket (`wss://`). Media and input never touch the server; they flow over a peer-to-peer WebRTC connection (TURN relay as fallback, still end-to-end encrypted).

---

## 1. HTTP routes (server)

| Route | Who | Purpose |
|---|---|---|
| `GET /` | screen | Static page (Workers static assets) |
| `GET /p/:code` | humans scanning the QR with a normal camera | Static page telling them to open the app instead |
| `GET /ws/screen` (WebSocket upgrade) | screen | Allocate a new pairing code and wait for a phone |
| `GET /ws/phone?code=NNNNNN&device=<urlencoded>` (WebSocket upgrade) | phone | Join a waiting screen |
| `GET /healthz` | anyone | `ok` |

### `/ws/screen`
- `Origin` header **must** equal the Worker's own origin, else `403`.
- The Worker picks a 6-digit code with `crypto.getRandomValues` (uniform, `000000`–`999999`), routes to the Durable Object `idFromName(code)`. If that room is busy, the DO answers `409` and the Worker retries with a new code (max 5 tries, then `503`).

### `/ws/phone`
- `code` must match `^\d{6}$`, else `400`.
- `device` optional, trimmed to 64 chars, control characters stripped.
- If an `Origin` header is present it must equal the Worker's own origin (native app sends none), else `403`.
- Rate limited per client IP (`CF-Connecting-IP`) via the Workers rate-limit binding `JOIN_LIMITER` (10 attempts / 60 s). Over limit → `429`.
- If the room is not in `WAITING` state or has expired → `404` (body `{"error":"invalid_or_expired"}`). The app shows "Code invalid or expired".

## 2. Room lifecycle (Durable Object `PairingRoom`)

```
            screen connects            phone joins (valid, < 60s)
 (none) ───────────────────► WAITING ───────────────────────────► PAIRED ──► CLOSED
                               │ 60s alarm, no phone                │ either side sends bye / disconnects
                               ▼                                    ▼
                            CLOSED (screen gets "expired")       CLOSED (other side gets "bye")
```

- A code is valid for **60 s** and **single use**. Once a phone joins, no other phone can join that room.
- After `PAIRED`, the room stays alive only to relay signaling (ICE restarts, renegotiation). When it reaches `CLOSED` it deletes all its storage.
- Uses the WebSocket Hibernation API. Role is stored as the WebSocket tag (`"screen"` / `"phone"`).
- Keepalive: clients send `{"t":"ping"}` every 20 s; the DO auto-responds `{"t":"pong"}` (`setWebSocketAutoResponse`).

## 3. Signaling messages

Every message is an object with a string field `t`. Unknown `t` values are ignored by receivers. Messages larger than 64 KiB are dropped by the server.

### server → screen
| Message | When |
|---|---|
| `{"t":"code","code":"123456","expiresAt":1733350000000}` | Right after `/ws/screen` connects. `expiresAt` is epoch ms. QR content is `` `${location.origin}/p/${code}` ``. |
| `{"t":"expired"}` | 60 s passed with no phone. Server closes the socket. Screen reconnects to get a new code. |
| `{"t":"paired","device":"samsung SM-S931U","iceServers":[...]}` | Phone joined. |
| `{"t":"bye","reason":"peer-left"}` | Phone sent `bye` (session ended on purpose). |
| `{"t":"bye","reason":"signal-lost"}` | Phone's signaling socket dropped. **Not fatal if the P2P link is connected** — see §3.1. |

### server → phone
| Message | When |
|---|---|
| `{"t":"paired","iceServers":[...]}` | Immediately after a successful join. |
| `{"t":"bye","reason":"peer-left"}` | Screen sent `bye`. |
| `{"t":"bye","reason":"signal-lost"}` | Screen's signaling socket dropped. Not fatal if P2P is connected — see §3.1. |

`iceServers` is a standard `RTCIceServer[]` array (`{urls: string \| string[], username?, credential?}`). If the Worker secrets `TURN_KEY_ID` + `TURN_KEY_API_TOKEN` are set, it contains short-lived (24 h) Cloudflare TURN credentials, minted **only** at pairing time. Otherwise it is `[{"urls":"stun:stun.cloudflare.com:3478"}]`.

### relayed peer ↔ peer (server forwards verbatim, only in `PAIRED` state)
| Message | Direction |
|---|---|
| `{"t":"offer","sdp":"..."}` | phone → screen (the phone is always the offerer; it owns the media tracks) |
| `{"t":"answer","sdp":"..."}` | screen → phone |
| `{"t":"ice","candidate":{"candidate":"...","sdpMid":"0","sdpMLineIndex":0}}` | both ways |
| `{"t":"bye"}` | either; server forwards it as `{"t":"bye","reason":"peer-left"}` and closes both sockets |

ICE restart = the phone sends a new `offer` (created with `IceRestart`); the screen answers as usual.

### 3.1 Session liveness (signaling is not the authority once media flows)
The signaling socket goes over the internet even when the media path is local (car on the phone's hotspot), so a cellular blip must not kill a working stream.
- Once the PeerConnection has reached `connected`, **the P2P link is the authority**. Losing the signaling socket (own socket closes, or `bye` with `reason:"signal-lost"`) is ignored while the PC is `connected`. The only cost is that ICE restarts are no longer possible for the rest of the session.
- A session ends when: either side sends `{"t":"bye"}` **on the data channel** (both sides send it before closing on purpose), the data channel closes, the PC goes `closed`, or the PC stays `disconnected`/`failed` beyond the recovery window (screen 10 s; phone tries ICE restart up to 30 s if signaling is still up).
- Before the PC has ever connected, any signaling loss or `bye` ends the attempt.

## 4. WebRTC media

- Phone adds one **video** track (screen capture) and one **audio** track (internal playback audio), `sendonly`.
- **Separate stream ids** (`phone-video`, `phone-audio`), so the receiver does **not** lip-sync them. Each plays as early as possible, and the screen corrects the remaining skew with a user-set A/V offset (positive = delay audio by that many ms through the audio receiver's `jitterBufferTarget`, negative = delay video). See DECISIONS D14.
- Video: not marked as screencast (realtime mode). Up to 60 fps, long edge ≤ 1920 px. Degradation preference `MAINTAIN_FRAMERATE`. Bitrate min/start/max 1 / 5 / 10 Mbps. Codec preference **H.264** (hardware), then VP8. The screen may answer with **VP8 only** (`?codec=vp8`, or automatically after H.264 failed to decode), which makes the phone encode VP8. No app change is needed.
- Audio: the phone munges the Opus fmtp to `stereo=1;sprop-stereo=1;maxaveragebitrate=128000;minptime=10` and adds `a=ptime:10` (10 ms frames). The screen's answer also asks for stereo.
- The screen renders video **without a `<video>` element** (see `docs/ARCHITECTURE.md`): `MediaStreamTrackProcessor` → `VideoFrame` → `<canvas>`, painted as soon as each frame is decoded. Audio plays through an off-DOM `Audio()` element (native WebRTC path, lowest latency). It falls back to Web Audio if that element is refused or paused, or when forced with `?audio=webaudio`. Both receivers start with `jitterBufferTarget = 0`.

## 5. Control data channel

A single data channel created on **both** sides with `negotiated: true, id: 0, label: "control"`, ordered and reliable. Payloads are JSON text.

### screen → phone
| Message | Meaning |
|---|---|
| `{"t":"touch","a":"down"\|"move"\|"up"\|"cancel","id":0,"x":0.5,"y":0.25,"ts":1234.5}` | Pointer event. `x`,`y` are normalized 0..1 relative to the **video frame** (= the full phone display, including status/nav bars, in its current rotation). `id` is the pointer id (multi-touch). `ts` is `performance.now()` ms on the screen, used to replay gesture timing. Moves are throttled to ≤ 60 Hz per pointer. |
| `{"t":"key","k":"back"\|"home"\|"recents"\|"notifications"\|"quick_settings"\|"volume_up"\|"volume_down"\|"lock"}` | Global action. |
| `{"t":"text","s":"hello"}` | Insert text at the end of the focused editable field. |
| `{"t":"textkey","k":"backspace"\|"enter"}` | Edit key for the focused editable field. |
| `{"t":"bye"}` | Screen is ending the session (Disconnect). |

### phone → screen
| Message | Meaning |
|---|---|
| `{"t":"screen","w":1080,"h":2340,"rotation":0}` | Sent on channel open and whenever the display size/rotation changes. `w`/`h` are the current display size in pixels (as captured). |
| `{"t":"bye"}` | Phone is ending the session (Stop). |
| `{"t":"ime","show":true}` | An editable field gained (`true`) or lost (`false`) focus on the phone. The screen focuses/blurs a hidden `<input>` so the Tesla keyboard appears. |

### Gesture semantics (phone, v2)
No wire change from v1. The phone streams the touch **live** using continued accessibility strokes (`StrokeDescription.continueStroke`, `willContinue = true`), so the phone's app sees a real-time finger and decides tap / long press / drag / fling itself:
- `down` → immediately inject a 1 ms stroke at the point that "will continue" (ACTION_DOWN; the pointer stays down).
- `move` → coalesced. At most one dispatch is in flight; when it completes, the next one continues every held pointer from the exact pixel where the previous segment ended through all pending points, lasting the real elapsed time between them (`ts` delta, clamped to 8–50 ms). Pointers without new moves get a zero-movement continuation (a dispatch that omits a held stroke cancels it).
- `up` → final continuation to the up point with `willContinue = false` (ACTION_UP); a quick tap is kept ≥ 10 ms long.
- Held without moves → nothing is sent; the injected pointer stays down with no timeout, so long press and long-press-drag happen naturally.
- Multi-touch: a finger joining held ones starts 1 ms into the dispatch (ACTION_POINTER_DOWN); lifting one finger continues the others.
- `cancel` → lifts the pointer at its last injected point (an injected pointer can't be cancelled on its own); a pointer not yet injected is dropped.
- Session start/end (or input disabled) → any finger still down is lifted where it is; nothing else is injected.

**Fallback (v1 replay).** If a dispatch is rejected, cancelled (e.g. someone touches the phone, which cancels injected input), or its callback doesn't arrive in time, the rest of that gesture group is recorded and replayed as one gesture when all its pointers are up, starting from the last point the phone actually reached:
- moved < 1.5% of screen and held < 450 ms → **tap**
- moved < 1.5% and held ≥ 450 ms → **long press** (held duration)
- otherwise → **swipe/drag** along the recorded path with the recorded timing (capped at 10 s); multiple pointers → multi-stroke gesture (pinch)
- `cancel` discards the pointer.
