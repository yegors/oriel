# Architecture

```
┌──────────────┐   WSS (signaling only)    ┌───────────────────────────┐     WSS     ┌──────────────────┐
│ Android app  │ ────────────────────────► │ CF Worker + Durable Object│ ◄────────── │ Tesla browser    │
│ (android/)   │                           │ PairingRoom (worker/)     │             │ page (web/)      │
└──────┬───────┘                           └───────────────────────────┘             └────────┬─────────┘
       │                                                                                       │
       └──────── WebRTC peer-to-peer, DTLS-SRTP (end-to-end encrypted) ───────────────────────┘
                 • video track: screen capture (H.264 HW, VP8 fallback)
                 • audio track: internal playback audio (Opus stereo 128 kbps)
                 • data channel "control": touch / keys / text  ⇄  screen size / keyboard state
                 Fallback path: Cloudflare TURN relay (still end-to-end encrypted)
```

Wire formats live in [PROTOCOL.md](PROTOCOL.md). Why things are the way they are lives in [DECISIONS.md](DECISIONS.md).

## Components

### Cloudflare (`worker/`, `web/`, `wrangler.jsonc`)
- **Static assets**: the screen page (`web/`, built by Vite into `web/dist`), served by Workers static assets with strict security headers (`web/public/_headers`).
- **Worker** (`worker/src/index.ts`): routes `/ws/screen` and `/ws/phone`, checks Origin headers, rate-limits joins per IP, allocates random 6-digit codes, and forwards WebSocket upgrades to the Durable Object.
- **Durable Object `PairingRoom`** (`worker/src/room.ts`): one instance per code. Holds the `WAITING → PAIRED → CLOSED` state and a 60 s expiry alarm. It relays offer/answer/ICE messages between exactly two sockets. It uses the WebSocket Hibernation API, so an idle paired session costs nothing. It deletes its storage when it closes.
- **TURN** (optional): Cloudflare Realtime TURN. Credentials are minted by the Worker only at pairing time, with a 24 h TTL.

### Screen page (`web/src`)
- Waiting view: a big code, a QR code (`https://<host>/p/<code>`) and a countdown. A new code is fetched automatically when it expires.
- Paired view: a full-screen `<canvas>` plus a side toolbar (Back, Home, Recents, Notifications, Keyboard, Vol±, Disconnect).
- **Video never touches a `<video>` element.** The Tesla browser blocks video playback while driving. The remote video track goes through `MediaStreamTrackProcessor`, which yields `VideoFrame`s that are drawn onto the canvas. A hidden `<video>` → canvas path exists only as a fallback, and Tesla may block it.
- **Audio** goes through `AudioContext` (Web Audio), plus a muted detached `Audio()` sink to work around a Chromium quirk.
- **Input**: pointer events on the canvas are mapped to normalized coordinates inside the letterboxed video and sent over the data channel.
- **Keyboard**: a hidden `<input>` gets focus when the phone reports an editable field is focused, which opens the Tesla's on-screen keyboard. Typed characters are forwarded as text messages.
- `?debug=1` shows a stats overlay: fps, bitrate, codec, RTT, candidate type and render path.

### Android app (`android/`)
- `MainActivity`: server host setting, setup checklist (accessibility, mic and notification permissions), QR scan (Google code scanner) or manual code entry, status and Stop.
- `StreamService`: a foreground service (`mediaProjection|microphone`). It owns the signaling WebSocket, the MediaProjection, and the WebRTC session.
- Video: our own `ScreenCapturer` (one MediaProjection, VirtualDisplay resized on rotation; see D10), long edge ≤ 1920 px (S25: 864×1872), 30 fps, hardware H.264.
- Audio: `AudioPlaybackCapture` (Android 10+) records what apps are playing. It is swapped in for WebRTC's mic `AudioRecord` via reflection (D11), so mic audio is never sent. Apps that opt out of capture, or that use `FLAG_SECURE`, are silent or black.
- `InputService` (AccessibilityService): turns touch messages into `dispatchGesture` calls (live continued strokes that follow the remote finger, multi-touch included, falling back to replay-on-lift if Android rejects a segment). Keys use `performGlobalAction`. Text goes in via `ACTION_SET_TEXT`. It ignores all input unless a session is active.

## Session flow

1. The screen opens `/ws/screen`. The Worker allocates a code, and the DO sends `code` with a 60 s expiry.
2. The phone scans the QR or types the code. The app accepts a QR only if it points at the configured server host.
3. The phone asks for screen-capture consent (the Android system dialog; choose **Entire screen**), starts the foreground service, and opens `/ws/phone?code=…`.
4. The DO sends `paired` (with ICE servers) to both sides. From then on the code is burned.
5. The phone sends an offer, and both sides exchange ICE candidates. A direct connection is preferred; the TURN relay is the fallback.
6. Media and control flow peer to peer. The signaling socket stays open (hibernated) only for ICE restarts.
7. Stop on the phone, Disconnect on the screen, or killing the app ends the session (`bye`). The screen goes back to a fresh code.

## Networking

**Recommended: join the Tesla to the phone's hotspot.** The WebRTC path is then local Wi-Fi: lowest latency, no TURN, and no mobile data spent on the mirror itself. Only YouTube's own download uses data.

On the car's own LTE, the stream goes phone uplink → internet → car. That path needs TURN when both sides sit behind carrier-grade NAT, and it is subject to uplink limits.

## Security model

| Threat | Mitigation |
|---|---|
| Someone eavesdrops on the stream | WebRTC DTLS-SRTP end to end. Cloudflare and TURN only see ciphertext. |
| Someone guesses a code | 10⁶ space, 60 s lifetime, single use, 10 join attempts/min per IP, room locks after the first join. The worst case is a stranger's phone showing up on your screen. They gain nothing on your phone. |
| A malicious QR sends the app to a hostile server | The app accepts only `https://<configured host>/p/<6 digits>`, an exact host match, and blocks cleartext traffic. |
| Remote input when no session is running | `InputService` hard-gates on an active session. A persistent notification with Stop, plus Android's screen-share indicator. |
| XSS on the page leads to phone control | Strict CSP (`script-src 'self'`, no inline code, no third-party JS), `frame-ancestors 'none'`, HSTS, nosniff. |
| Other websites drive the signaling | Origin check on `/ws/screen` and `/ws/phone`. |
| TURN quota abuse | Credentials are minted only after a successful pairing, with a 24 h TTL. |
| Data retention | None. No accounts, no database. DO state is ephemeral and deleted on close, and codes and SDP are never logged. |

Residual risk: whoever holds the paired browser tab fully controls the phone. Only pair with screens you can see. A compromised signaling server could in theory man-in-the-middle the connection. Short-code verification of the DTLS fingerprints is a possible later hardening step (see PHASES.md).
