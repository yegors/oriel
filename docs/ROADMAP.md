# Roadmap

Where Oriel is, and where it's going. Ideas and votes are welcome in [issues](https://github.com/yegors/oriel/issues).

✅ done · 🧪 built, needs more real-world testing · 🔜 next · ⏸ later

## Now: pair, see, touch, hear (v0.1–v0.2)

| | |
|---|---|
| Pairing with a 60-second, single-use code and QR, rate limited | ✅ |
| Signaling on a Cloudflare Worker + Durable Object, no storage | ✅ |
| Cloudflare TURN relay for networks that need it | ✅ |
| Phone screen to any browser over WebRTC, hardware H.264 up to 60 fps | ✅ |
| Canvas rendering with no `<video>` element, for car browsers: plays in a moving Tesla | ✅ |
| Internal audio in stereo, with a manual A/V sync control | ✅ |
| Live touch: strokes follow the finger, multi-touch, long press | 🧪 |
| Back, Home, Recents, Notifications and volume from the screen | 🧪 |
| Typing through the screen's own keyboard | ✅ |
| Survives signaling drops while the direct link is up | 🧪 |
| A connecting screen that diagnoses itself when something fails | ✅ |
| Rotation, including fullscreen video | 🧪 |
| The Oriel identity: site, download page, app | ✅ |

## Next

| | |
|---|---|
| Fixes from wider real-world testing, more phones and screens in the field log | 🔜 |
| A proper release signing key and APKs on GitHub Releases | 🔜 |
| Automatic reconnect after a short network drop | 🔜 |
| Quality presets for hotspot vs mobile data | ⏸ |

## Later

| | |
|---|---|
| A short verification code on both screens, derived from the DTLS fingerprints, so even a compromised signaling server can't sit in the middle | ⏸ |
| A plan B renderer (H.264 over the data channel, decoded with WebCodecs), only if a car browser blocks the canvas path | ⏸ |
| A custom keyboard on the phone for more reliable text input | ⏸ |
| An optional Shizuku/ADB input backend for true input injection | ⏸ |

## iPhone

| | |
|---|---|
| View-only mirroring with a ReplayKit broadcast extension. iOS lets no app control another, so touch isn't possible. | ⏸ |
