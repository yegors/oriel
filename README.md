# Tesla Phone

Mirror and fully control an Android phone from the Tesla touchscreen, including YouTube and X with audio, even while the car is moving.

Open the site in the car's browser, then scan the QR code with the app. The phone's screen appears on the car screen, and touches on the car screen drive the phone. No accounts and no stored data. A session lasts as long as the app is streaming.

> **Living document.** Update the status table and the test log whenever something lands or gets verified. Details: [phases](docs/PHASES.md) · [decisions](docs/DECISIONS.md) · [architecture & security](docs/ARCHITECTURE.md) · [protocol](docs/PROTOCOL.md) · [testing](docs/TESTING.md)

## Status

**Phase 1 (MVP): deployed at https://tesla-phone.moist-gerbil.workers.dev. Awaiting the first on-device and in-car test.**

| Area | State | Notes |
|---|---|---|
| Pairing (60 s single-use code, QR, rate limit) | ✅ local | 32-check integration test against `wrangler dev` |
| Signaling (Worker + Durable Object) | ✅ deployed | Live smoke test passed: headers, Origin 403, pair, relay, bye, no code reuse |
| Screen page: canvas video (no `<video>`) | ✅ works | Confirmed on the phone. v2: painted on arrival, 60 fps, no screencast mode (D15) |
| Screen page: audio | ✅ works | v2: native element path, unsynced streams + **Sync** offset in the toolbar (D14) |
| Screen page: touch / toolbar / keyboard bridge | 🧪 | Touch verified with a fake phone; keyboard untested |
| Session survives signaling drops while P2P is up | 🧪 | [PROTOCOL §3.1](docs/PROTOCOL.md) |
| Android APK (debug + release, arm64) | ✅ works | Download at `/app` on the site |
| Welcome screen, `/app`, `/p`, session rail | 🧪 | Minimalist redesign (D17). Checked from 360 to 1920 px wide |
| Android: screen capture → WebRTC (H.264, 864×1872 on S25) | 🧪 | Own capturer, rotation-safe (D10) |
| Android: internal audio | 🧪 | Reflection swap into WebRTC (D11). Riskiest piece |
| Android: touch / keys / text via AccessibilityService | 🧪 | Live strokes follow the finger (v2, D16) |
| TURN relay (only needed off-hotspot) | 🧪 optional | Needs a Cloudflare TURN key |
| iOS | ⏸ later | View-only is the realistic target |

Legend: ✅ verified · 🧪 built, not yet verified on device · 🔜 next · ⏸ later

### Known risks to check first
- Internal audio on the S25 (YouTube, X). If it's silent, check `adb logcat -s TeslaPhone`.
- The "Lock" key may end the session if Android stops screen sharing on lock.
- A keyboard opened automatically when the phone focuses a field may not pop up on Tesla. The Keyboard button always works.

### What's next
1. First real test: desk, then car parked, then moving (see [TESTING.md](docs/TESTING.md))
2. Fix whatever that test turns up
3. Phase 2: live dragging, quality presets, auto-reconnect ([PHASES.md](docs/PHASES.md))

### Test log
| Date | Setup | Result |
|---|---|---|
| 2026-12-04 | Live deploy, scripted smoke test (no phone) | ✅ Pairing, relay, expiry, security headers |
| 2026-12-04 | First real use with the S25 | ✅ Works. Video laggy, A/V out of sync, welcome screen overlapped → fixed in v2 (D14–D16), needs retest |

## Repo layout

```
web/          Screen page (vanilla TS + Vite) → web/dist, served as static assets
worker/       Cloudflare Worker + PairingRoom Durable Object (signaling only)
android/      Android app (Kotlin): MediaProjection + libwebrtc + AccessibilityService
docs/         Phases, decisions, architecture, protocol, testing
wrangler.jsonc
```

## Deploy the site (Cloudflare)

Requires Node 20+ and a Cloudflare account. The Workers free plan is enough.

```bash
npm install
```

```bash
npx wrangler login
```

```bash
npm run deploy
```

Wrangler prints your URL, e.g. `https://tesla-phone.<your-subdomain>.workers.dev`. That host goes into the app.

**Optional TURN relay**, needed only when the car and phone are on different networks (car LTE + phone cellular) and can't connect directly:
1. Cloudflare dashboard → Realtime → TURN Server → create a key.
2. Store the key ID and API token as secrets:

```bash
npx wrangler secret put TURN_KEY_ID
```

```bash
npx wrangler secret put TURN_KEY_API_TOKEN
```

Local development: `npm run dev` (http://localhost:8787).

## Build the Android app

Requires JDK 17 and an Android SDK (platform 35). On this Mac they're installed via Homebrew:
`JAVA_HOME=/opt/homebrew/opt/openjdk@17`, SDK at `/opt/homebrew/share/android-commandlinetools`.

A prebuilt APK is at `dist/tesla-phone.apk`, with `tesla-phone.moist-gerbil.workers.dev` already set as its server. To point it at a different host:

1. Put your deployed host in `android/gradle.properties` → `signalHost=tesla-phone.<your-subdomain>.workers.dev`.
2. Build:

```bash
cd android && JAVA_HOME=/opt/homebrew/opt/openjdk@17 ./gradlew assembleDebug
```

The APK lands at `android/app/build/outputs/apk/debug/app-debug.apk`.

Install it on the phone with any of:
- Quick Share, Google Drive or email: open the file on the phone.
- USB with USB debugging on: `/opt/homebrew/share/android-commandlinetools/platform-tools/adb install -r android/app/build/outputs/apk/debug/app-debug.apk`

Samsung-specific setup (Auto Blocker, restricted settings for accessibility, battery) is in [TESTING.md](docs/TESTING.md#0-one-time-phone-setup-samsung-galaxy-s25).

## Using it

1. Tesla: connect to your phone's hotspot (recommended), then open the browser at your site.
2. Phone: open **Tesla Phone** → **Scan QR** (or type the code) → choose **Entire screen** → Start.
3. Use the car screen like the phone. The side toolbar has Back / Home / Recents / Notifications / Keyboard / Volume / Disconnect.
4. To end the session, tap Stop in the phone notification or Disconnect on the car screen.

Add `?debug=1` to the URL for live stats, and `?toolbar=right` to move the toolbar to the right side.

## Security in one paragraph

Media and input go peer to peer over WebRTC (DTLS-SRTP, end-to-end encrypted). Cloudflare only brokers the handshake and never sees the stream. Pairing codes are random, valid for 60 s, single use, and rate limited. The app accepts QR codes only for its configured server. Remote input is ignored unless a session is active. The page ships a strict CSP with no third-party scripts. Full threat table: [ARCHITECTURE.md](docs/ARCHITECTURE.md#security-model).

## Safety

The in-motion video block exists to protect the driver. This project is for passengers, or for use while parked.
