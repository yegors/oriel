# Phases

Status key: ✅ done · 🧪 built, needs on-device / in-car verification · 🔜 next · ⏸ later

## Phase 1 — MVP: pair, see, touch, hear (current)
| Item | Status |
|---|---|
| Protocol contract (`docs/PROTOCOL.md`) | ✅ |
| Worker: code allocation, origin checks, join rate limit | ✅ (local integration test, 32 checks) |
| Durable Object: 60 s expiry, single-use, relay, hibernation, cleanup | ✅ (local integration test) |
| Optional Cloudflare TURN credentials | 🧪 |
| Screen page: code + QR + countdown, auto-refresh | 🧪 |
| Screen page: canvas rendering via MediaStreamTrackProcessor | 🧪 |
| Screen page: Web Audio playback | 🧪 |
| Screen page: touch → data channel, toolbar, keyboard bridge | 🧪 |
| Screen page: `?debug=1` stats overlay | 🧪 |
| Security headers / CSP | 🧪 |
| Android: setup checklist, QR scan (host-pinned), code entry | 🧪 |
| Android: foreground service, MediaProjection, WebRTC H.264 | 🧪 |
| Android: internal audio (AudioPlaybackCapture swapped into WebRTC, D11) | 🧪 |
| Android: AccessibilityService gestures, keys, text | 🧪 |
| Android: rotation handling | 🧪 |
| Session survives signaling loss while P2P is up (PROTOCOL §3.1) | 🧪 |
| Android APK builds (debug + release, arm64) | ✅ |
| First in-car test (parked, then moving with a passenger) | 🔜 |

## Phase 2 — Make it feel native
| Item | Status |
|---|---|
| Fix-ups from the first on-device test | 🔜 |
| Live touch: continued strokes follow the finger, with replay as fallback (D16) | 🧪 |
| Realtime video: 60 fps, no screencast mode, fast bitrate start, immediate paint (D15) | 🧪 |
| Unsynced A/V + adjustable offset, native audio path (D14) | 🧪 |
| Welcome screen redesign, APK download at `/app` | 🧪 |
| Adaptive quality presets (hotspot vs LTE), 60 fps option | ⏸ |
| Plan B renderer: raw H.264 over data channel + WebCodecs (only if Tesla blocks plan A) | ⏸ |
| Auto-reconnect after a signaling drop (resume an existing session) | ⏸ |
| Custom IME on the phone for reliable text input (instead of ACTION_SET_TEXT) | ⏸ |
| Landscape-first layout polish for fullscreen video | ⏸ |
| Serve the APK from the site (`/app.apk`) for easy install | ⏸ |

## Phase 3 — Hardening
| Item | Status |
|---|---|
| Short code shown on both screens from DTLS fingerprints (defeats a compromised signaling server) | ⏸ |
| Proper release keystore, GitHub Releases | ⏸ |
| Shizuku/ADB input backend (true injection, live touch) as an optional mode | ⏸ |

## Phase 4 — iOS
| Item | Status |
|---|---|
| View-only mirroring with a ReplayKit broadcast extension. iOS lets no app inject input into other apps, so control is not possible. | ⏸ |
