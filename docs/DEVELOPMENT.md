# Development

Everything needed to run Oriel locally, deploy your own server and build the Android app. For what Oriel is and how to use it, see the [README](../README.md).

- [Repository layout](#repository-layout)
- [Prerequisites](#prerequisites)
- [Run the site locally](#run-the-site-locally)
- [Debug flags](#debug-flags)
- [Deploy to Cloudflare](#deploy-to-cloudflare)
- [Build the Android app](#build-the-android-app)
- [Release checklist](#release-checklist)
- [Where the docs live](#where-the-docs-live)

## Repository layout

```
web/            The site, built by Vite into web/dist and served as static assets
  index.html      The screen page: pairing, "How it works", and the live session
  app/            The download page (/app)
  src/            TypeScript and CSS (no runtime dependencies besides a QR encoder)
  public/         Fonts, headers, the /p fallback page
worker/         Cloudflare Worker + PairingRoom Durable Object (signaling only)
android/        The Android app (Kotlin): MediaProjection + libwebrtc + AccessibilityService
scripts/        Build helpers (bundles the newest APK into the site)
docs/           Architecture, protocol, decisions, roadmap, testing
wrangler.jsonc  Worker, assets, Durable Object, rate limiter and custom domain
```

## Prerequisites

- **Site and server:** Node.js 22.12 or newer. A Cloudflare account (the free Workers plan is enough) only when you deploy.
- **Android app:** JDK 17 and the Android SDK with platform 35 and build-tools 35. Android Studio installs both; the command-line tools work too.

```bash
npm install
```

## Run the site locally

```bash
npm run dev
```

This builds the site and starts `wrangler dev` at <http://localhost:8787>, with the Worker, the Durable Object and the static assets all running locally. Open it in a browser and you get a live pairing code. A phone can pair with it if the app's server setting points at a host the phone can reach.

`wrangler dev` doesn't rebuild the site on change: run `npm run build` again (or restart `npm run dev`) after editing anything under `web/`.

Type-check both the Worker and the site:

```bash
npm run typecheck
```

## Debug flags

Add these to the screen page's address:

| Flag | Effect |
|---|---|
| `?debug=1` | Live stats overlay: fps, bitrate, codec, round-trip time, candidate type, render path, A/V delay |
| `?toolbar=right` | Move the control rail to the right side (for right-hand-drive cars) |
| `?codec=vp8` / `h264` / `auto` | Force the video codec (remembered in the browser; `auto` clears it) |
| `?render=video` | Use the hidden `<video>` fallback instead of the canvas track processor |
| `?audio=webaudio` | Play audio through Web Audio instead of the native element |

On the phone, `adb logcat -s Oriel` shows the app's log.

## Deploy to Cloudflare

```bash
npx wrangler login
```

```bash
npm run deploy
```

That builds the site, bundles the newest APK (see below) and deploys the Worker with its assets.

**Domain.** `wrangler.jsonc` → `routes` serves the Worker on a custom domain (`oriel.show` for the official deployment); Wrangler creates the DNS record and certificate when the zone is on your Cloudflare account. Change the pattern to your own domain, or remove `routes` and use the `*.workers.dev` address (`workers_dev: true`). If you fork, also change `"name"` so you don't collide with an existing Worker.

**TURN relay.** Without it the Worker hands out STUN only, which fails when both sides sit behind strict or carrier-grade NAT. Some car browsers also can't reach devices on the local network at all (Tesla's can't), so they need the relay even on shared Wi-Fi. To enable it:

1. Cloudflare dashboard → Realtime → TURN Server → create a key.
2. Store the key ID and API token as Worker secrets:

```bash
npx wrangler secret put TURN_KEY_ID
```

```bash
npx wrangler secret put TURN_KEY_API_TOKEN
```

Credentials are minted per pairing with a 24-hour lifetime, never before a phone has joined. For local development, put the same two values in a `.dev.vars` file (git-ignored).

## Build the Android app

The app talks to exactly one server, set at build time in `android/gradle.properties`:

```properties
signalHost=oriel.show
```

Set it to your host if you run your own server (it can also be changed in the app). Then build:

```bash
cd android && ./gradlew assembleRelease
```

The APK lands at `android/app/build/outputs/apk/release/app-release.apk`. Install it with `adb install -r <apk>`, or send the file to the phone and open it there.

Use `./gradlew assembleDebug` while developing. **Never publish a debug build:** it is debuggable over USB and logs pairing codes and SDP. Only release builds are bundled into the site.

- **App id:** `show.oriel`, minimum Android 10 (API 29), arm64 only.
- **Signing:** release builds are signed with the debug keystore for now (see [DECISIONS.md](DECISIONS.md), D8). A proper release key is on the [roadmap](ROADMAP.md).
- **Without Android Studio:** point `android/local.properties` at your SDK (`sdk.dir=/path/to/android-sdk`) and set `JAVA_HOME` to a JDK 17.
- **Phone setup:** sideloaded accessibility services need *Allow restricted settings* on Android 13 and newer. The full one-time setup, including Samsung's Auto Blocker, is in [TESTING.md](TESTING.md#0-one-time-phone-setup-samsung-galaxy).

**Bundling the APK into the site.** `npm run build` runs [`scripts/copy-apk.mjs`](../scripts/copy-apk.mjs), which copies the newest of `android/app/build/outputs/apk/release/app-release.apk` and `dist/oriel.apk` into the site as `/oriel.apk`, and writes `/apk.json` with its size, SHA-256 and build time for the download page. With no APK it skips, and the download page says the app isn't available.

## Release checklist

1. Bump `versionCode` and `versionName` in [`android/app/build.gradle.kts`](../android/app/build.gradle.kts) and `version` in [`package.json`](../package.json).
2. Build the APK with `assembleRelease`, run through the desk test in [TESTING.md](TESTING.md), and copy the APK to `dist/oriel.apk`.
3. Update [CHANGELOG.md](../CHANGELOG.md).
4. `npm run deploy`, then check that the SHA-256 on `/app` matches the file you built.
5. Tag the release (`git tag v0.2.0 && git push --tags`) and attach the APK to a GitHub release.

## Where the docs live

| Document | What's in it |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | Components, session flow, networking and the security model |
| [PROTOCOL.md](PROTOCOL.md) | HTTP routes, signaling messages, media settings and the control channel |
| [DECISIONS.md](DECISIONS.md) | Why things are the way they are, one dated entry per decision |
| [ROADMAP.md](ROADMAP.md) | What's done, what's next, what's later |
| [TESTING.md](TESTING.md) | One-time phone setup, the manual test plan, troubleshooting and the field log |
