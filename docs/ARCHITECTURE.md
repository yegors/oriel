# Architecture

```
┌──────────────┐   WSS (signaling only)    ┌───────────────────────────┐     WSS     ┌──────────────────┐
│ Android app  │ ────────────────────────► │ CF Worker + Durable Object│ ◄────────── │ Screen browser   │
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
- **Worker** (`worker/src/index.ts`): routes `/ws/screen` and `/ws/phone`, checks Origin headers, rate-limits new codes and joins per network (an IPv4 address or an IPv6 /64), allocates random 6-digit codes, and forwards WebSocket upgrades to the Durable Object.
- **Durable Object `PairingRoom`** (`worker/src/room.ts`): one instance per code. Holds the `WAITING → PAIRED → CLOSED` state and a 60 s expiry alarm. It relays offer/answer/ICE messages between exactly two sockets. It uses the WebSocket Hibernation API, so an idle paired session costs nothing. It deletes its storage when it closes.
- **TURN** (optional): Cloudflare Realtime TURN. Credentials are minted by the Worker only at pairing time, with a 24 h TTL.

### Screen page (`web/src`)
- Waiting view: a short explanation, a big code, a QR code (`https://<host>/p/<code>`) and a countdown traced around it. A new code is fetched automatically when it expires. Behind it, a WebGL light field (`lightfield.ts`) draws window light through blinds with the wordmark carved into the wall; it renders at half resolution, caps at 30 fps and stops completely during a session. Below the fold, "How it works".
- Download page (`web/app/`, `/app`): platforms, the APK with its SHA-256, and setup steps.
- Paired view: a full-screen `<canvas>` plus a side toolbar (Back, Home, Recents, Notifications, Keyboard, Vol±, Sync, Disconnect).
- **Video never touches a `<video>` element.** Car browsers (Tesla's, for one) block video playback while driving. The remote video track goes through `MediaStreamTrackProcessor`, which yields `VideoFrame`s that are drawn onto the canvas. A hidden `<video>` → canvas path exists only as a fallback, and Tesla may block it.
- **Audio** plays through an off-DOM `Audio()` element (the native WebRTC path, lowest latency), falling back to Web Audio if that element is refused. Video and audio are deliberately not lip-synced; the Sync control sets the offset (D14).
- **Input**: pointer events on the canvas are mapped to normalized coordinates inside the letterboxed video and sent over the data channel.
- **Keyboard**: a hidden `<input>` gets focus when the phone reports an editable field is focused, which opens the screen's on-screen keyboard. Typed characters are forwarded as text messages.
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

**Recommended: put both devices on one network**, for example the screen on the phone's hotspot. Most browsers then connect directly over the local network: the lowest latency, no relay, and no mobile data spent on the mirror itself.

**Tesla's browser can't reach peers on the local network** (see the field log in [TESTING.md](TESTING.md#field-log)), so with a Tesla the stream always goes through the TURN relay, even on shared Wi-Fi. The hotspot still keeps that path short and avoids carrier NAT.

On mobile data with no shared network, the stream goes phone uplink → internet → screen. That path needs TURN when both sides sit behind carrier-grade NAT, and it's limited by the phone's uplink.

## Security model

| Threat | Mitigation |
|---|---|
| Someone eavesdrops on the stream | WebRTC DTLS-SRTP end to end. Cloudflare and TURN only see ciphertext. |
| Someone guesses a code | 10⁶ space, 60 s lifetime, single use, 10 join attempts/min per network (IPv4 address or IPv6 /64; one IPv6 subscriber holds a whole /64), room locks after the first join. The worst case is a stranger's phone showing up on your screen. They gain nothing on your phone. |
| A malicious QR sends the app to a hostile server | The app accepts only `https://<configured host>/p/<6 digits>`, an exact host match, and blocks cleartext traffic. |
| Remote input when no session is running | `InputService` hard-gates on an active session. A persistent notification with Stop, plus Android's screen-share indicator. |
| XSS on the page leads to phone control | Strict CSP (`script-src 'self'`, no inline code, no third-party JS), `frame-ancestors 'none'`, HSTS, nosniff. |
| Other websites drive the signaling | Origin check on `/ws/screen` and `/ws/phone`. |
| TURN quota abuse | Credentials are minted only after a successful pairing, which is rate-limited per network, with a 24 h TTL (a session can't outlive its credentials, so this can't be much shorter). Partial: the protocol is open, so a script can pair with itself and collect credentials. A billing alert on the TURN key catches abuse. |
| Data retention | None. No accounts, no database. DO state is ephemeral and deleted on close. Invocation logs are off (`wrangler.jsonc`), because request URLs carry the code; only errors are logged, and never codes or SDP. Published APKs are release builds, which don't log them either. |

Residual risk: whoever holds the paired browser tab fully controls the phone. Only pair with screens you can see. A compromised signaling server could in theory man-in-the-middle the connection. Short-code verification of the DTLS fingerprints is a possible later hardening step (see the [roadmap](ROADMAP.md)).
