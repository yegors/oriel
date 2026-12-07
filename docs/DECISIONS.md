# Decision log

Newest at the bottom. Format: context → decision → consequences. Don't rewrite old entries; supersede them with a new one.

---

### D1 — Cloudflare Workers + one Durable Object class for signaling (2026-12-04)
**Context:** We need a public site that issues short-lived pairing codes and brokers a WebRTC handshake. No accounts, no persistence.
**Decision:** Workers static assets serve the page. A `PairingRoom` Durable Object per code handles signaling with the Hibernation API. No KV, no D1, no code registry: the DO is named after the code itself (`idFromName(code)`), and a busy code makes the Worker pick another.
**Consequences:** One deployable, free-tier friendly, strongly consistent per code. The code space is effectively shared with live sessions, which doesn't matter at this scale.

### D2 — WebRTC peer-to-peer for media and input (2026-12-04)
**Context:** We need low-latency video, audio and input through NAT, encrypted end to end.
**Decision:** Native libwebrtc on Android (`io.getstream:stream-webrtc-android`) and the browser's RTCPeerConnection. The phone is always the offerer. Input travels on a negotiated data channel (id 0).
**Consequences:** Congestion control, packet-loss recovery and codec negotiation come for free. Media never transits our server.

### D3 — Render video on a canvas via `MediaStreamTrackProcessor`, never `<video>` (2026-12-04)
**Context:** The Tesla browser blocks video playback while driving.
**Decision:** Pull `VideoFrame`s from the WebRTC track and draw them on a `<canvas>`. Play audio through Web Audio. A hidden `<video>` → canvas path is kept only as a fallback.
**Consequences:** No media element is visible to Tesla's block. Plan B, if this also gets blocked: send raw H.264 over the data channel and decode with WebCodecs `VideoDecoder`.

### D4 — Input via AccessibilityService, not root/ADB (2026-12-04)
**Context:** Android doesn't let normal apps inject input into other apps.
**Decision:** Use an `AccessibilityService` with `dispatchGesture`. v1 replays each gesture when the finger lifts: tap, long press, swipe/drag along the recorded path, and multi-touch.
**Consequences:** Works sideloaded on stock Android, including the S25. Drags show up only on release, not live; see PHASES for live strokes. Android 13+ requires "Allow restricted settings" for sideloaded accessibility services.

### D5 — Internal audio by overwriting WebRTC's mic buffer with AudioPlaybackCapture samples (2026-12-04)
**Context:** libwebrtc's Android audio device module only opens the microphone, and `AudioPlaybackCapture` can't be selected as its source.
**Decision:** Stream's libwebrtc fork exposes an audio buffer callback. We open the mic as a clock and overwrite its samples with playback-capture audio. Hardware AEC/NS is off, and Opus runs in stereo at 128 kbps.
**Consequences:** Needs the `RECORD_AUDIO` permission and a `microphone` foreground-service type, and Android shows the green mic dot while streaming. The mic content itself is never sent.

### D6 — No "accept this phone?" prompt on the screen (2026-12-04)
**Context:** I originally proposed a confirm prompt on the screen to stop strangers who guess codes.
**Decision:** Dropped. Guessing needs about 10⁶/2 attempts against 10 per minute per IP within 60 s, and the only harm would be a stranger's phone appearing on your screen. Every extra tap in a car costs more.
**Consequences:** Pairing is one action on the phone. Revisit if the site ever sees real traffic.

### D7 — The app pins the signaling host (2026-12-04)
**Context:** An app holding screen capture plus accessibility rights is effectively a remote-access tool.
**Decision:** The server host is a build-time default (`signalHost` in `android/gradle.properties`) that can be edited in the app. QR codes for any other host are rejected. Cleartext traffic is disabled.
**Consequences:** After deploying, set the real `*.workers.dev` or custom domain once, either in the app or in `gradle.properties`.

### D8 — Sideload only; debug-keystore signing; no minification (2026-12-04)
**Context:** Personal use. Play Store policy restricts accessibility-based remote control.
**Decision:** Distribute the APK directly. Release builds use the debug signing config, with R8 off to avoid JNI/reflection breakage in libwebrtc.
**Consequences:** If this is ever distributed publicly, set up a proper release keystore and publish through GitHub Releases or F-Droid.

### D9 — Skip the in-car feasibility spike (2026-12-04)
**Context:** The owner chose to build the whole thing directly.
**Decision:** Build end to end. The first in-car test doubles as the spike, and the `?debug=1` overlay reports which render path ran.
**Consequences:** If Tesla blocks the canvas path while moving, switch to plan B from D3.

### D10 — Own screen capturer instead of `ScreenCapturerAndroid` (2026-12-04)
**Context:** libwebrtc's `ScreenCapturerAndroid` creates its own MediaProjection and builds a new VirtualDisplay on every format change. Android 14+ allows one virtual display per projection, so the first rotation would crash.
**Decision:** `ScreenCapturer.kt` uses the service's single MediaProjection and resizes the existing VirtualDisplay on rotation. It re-sends the last frame every 500 ms on static screens so the encoder sharpens the picture.
**Consequences:** Rotation works on the S25 (Android 15/16). We own a small piece of capture code.

### D11 — Internal audio by swapping WebRTC's AudioRecord (supersedes D5's mechanism) (2026-12-04)
**Context:** In `stream-webrtc-android` 1.3.10 the audio buffer callback that D5 relied on is stored but never invoked.
**Decision:** When WebRTC starts recording, reflection replaces its private `audioRecord` with an `AudioPlaybackCapture` recorder of the same format (48 kHz stereo), and the mic recorder is released. The track stays muted until the swap succeeds, so a failure sends silence, never mic audio. Echo cancellation and noise processing are off.
**Consequences:** Depends on a private field name, so pin the library version and keep R8 off (D8). Still needs `RECORD_AUDIO` and the `microphone` foreground-service type.

### D12 — The P2P link, not signaling, decides session liveness (2026-12-04)
**Context:** With the car on the phone's hotspot, media is local but signaling goes over cellular. A tunnel would drop signaling and used to tear down a healthy stream.
**Decision:** After the PeerConnection connects, losing signaling is ignored (`bye` with `reason:"signal-lost"`, or the local socket closing). Sessions end on a data-channel `bye`, a data-channel close, the PC closing, or the PC failing past its recovery window. Spec: PROTOCOL.md §3.1.
**Consequences:** No ICE restart after signaling is lost. Fine for hotspot use, where the network path doesn't change.

### D13 — Password fields use an in-memory shadow buffer (2026-12-04)
**Context:** Accessibility reports password text masked, so "append to current text" corrupts passwords.
**Decision:** For `isPassword` nodes, keep a shadow buffer of what was typed remotely. It resets when the field changes or is emptied, and on session end.
**Consequences:** Text typed into the same password field directly on the phone isn't known to the buffer. The next remote edit starts from empty.

### D14 — Unsynced A/V streams + a user-set offset instead of lip-sync (2026-12-04)
**Context:** The first real test showed the video lagging and out of sync with the audio. WebRTC lip-sync can only delay the earlier stream, and it aligns by *capture* time. The skew we see starts on the phone: apps like YouTube delay their video to match the phone's own audio-output latency, especially over Bluetooth, while playback capture taps audio before that latency. Lip-sync therefore keeps that skew, and it also adds delay.
**Decision:** The phone sends video and audio with different stream ids, so the browser doesn't lip-sync them and each plays as soon as possible. The screen exposes an A/V offset (−500…+500 ms, saved in the car browser's localStorage) applied through `jitterBufferTarget` on the audio or video receiver. Audio plays through the native element path, with Web Audio only as a fallback.
**Consequences:** Lowest possible latency for each stream. Sync is calibrated by hand, once per setup. The `?debug=1` overlay shows the receive-side delay of both streams to help with that.

### D15 — Realtime video settings (2026-12-04)
**Context:** The video was sluggish. libwebrtc's screencast mode prefers sharpness over frame rate, ramps bitrate up slowly from about 300 kbps, and we capped at 30 fps. The page also waited for requestAnimationFrame before painting.
**Decision:** Video source not marked as screencast. `MAINTAIN_FRAMERATE`. 60 fps. Bitrate 1 / 5 / 10 Mbps (min / start / max) via `PeerConnection.setBitrate`. Opus 10 ms frames. On the page: paint each frame on arrival into a `desynchronized` canvas, keep at most one buffered frame, and set jitter-buffer targets to 0.
**Consequences:** Under congestion (LTE/TURN), resolution drops before frame rate does. Higher bandwidth use, which is fine on the hotspot.

### D16 — Live touch via continued strokes (supersedes D4's replay-on-lift) (2026-12-04)
**Context:** Replaying the whole gesture when the finger lifted made scrolling and dragging feel laggy.
**Decision:** `down` dispatches a 1 ms stroke that stays down (`willContinue`). Moves are coalesced into one in-flight continuation at a time, each starting at the exact previous end pixel and lasting the real time gap (8–50 ms). `up` lifts the finger. Every dispatch continues all held fingers, so multi-touch works live. AOSP's `MotionEventInjector` has no hold timeout, so long press needs no keep-alive. If a segment is rejected or cancelled, the rest of the gesture falls back to v1 replay.
**Consequences:** Touch now feels close to live, with a few ms per segment for the callback round trip. `cancel` lifts the finger instead of discarding it, because Android has no "cancel this injected finger". Samsung's injector may behave differently than AOSP; verify on the S25.

### D17 — Quiet, editorial visual language (2026-12-04)
**Context:** The owner asked for a UI that feels pensive, considered and minimalist at every screen size. The first redesign still felt busy: a red brand, boxed cards, bold weights.
**Decision:** One system across the screen page, `/app` and `/p`:
- warm near-black (`#0e0e0f`) with off-white text and two muted greys
- hairline rules instead of cards
- light (200–300) display weights for big numbers and headlines
- letter-spaced small-caps eyebrows and monospaced step numbers (01, 02, 03)
- one accent (`#e0624a`), used only for the breathing "live" dot, the Sync badge and the "then pair" marker
- system fonts only (CSP)

Sizes come from `clamp()` and container units. Narrow or portrait screens stack into one column with a horizontal rule.
**Consequences:** Restrained by default. Any new UI should reuse the tokens at the top of `web/src/style.css` / `web/public/site.css` rather than add colors.

### D18 — The connecting screen diagnoses itself and stays up on failure (2026-12-04)
**Context:** The first in-car test paired, then sat on "Connecting to samsung SM-S931W…" forever. The overlay only cleared on the first painted frame, so nothing said which step stalled, and there's no devtools in the car.
**Decision:** From pairing to the first frame, the screen shows a 7-step checklist (paired → phone starts sharing → ICE → encrypted link → video packets → decode → draw) and a block of live stats: PC/ICE/DTLS states, candidate types, selected path, codec, decode counts, render path, page errors and the UA. Stalls end the attempt with a specific reason: no offer in 60 s, no video packets 10 s after connecting, packets but no decoded frame for 8 s, decoded but never drawn. A failed attempt keeps that screen, frozen, until **Start again** is tapped. Mid-session drops still return to a fresh code with a toast. Two automatic fixes: if frames decode but `MediaStreamTrackProcessor` never delivers them, the renderer switches to the hidden-`<video>` path; if H.264 arrives but never decodes, the next attempt answers with VP8 only (remembered in localStorage). `?codec=vp8|h264|auto` and `?render=video` force either choice.
**Consequences:** A single photo of the car screen identifies the failing step. The screen can choose the codec without an app update, because the answer's codec list decides what the phone encodes.

### D19 — Rename to Oriel; "a lit window at night" (supersedes D17's palette and type) (2026-12-05)
**Context:** The project outgrew Tesla: any screen with a browser works (cars, TVs, laptops), and "Tesla" is someone else's trademark. The owner registered `oriel.show` as the production domain and asked for a rebrand of the site and app that is a work of art, easy to use, and technically impressive.
**Decision:** The product is **Oriel** (an oriel is a window that leans out from a wall). App id `show.oriel`, APK `/oriel.apk`, log tag `Oriel`. One visual idea runs through everything:
- **Mark:** an arched window of four lit panes; the mullion and transom are the gaps. Used for the favicon, launcher icon (with a monochrome variant), notification icon and wordmark.
- **The pairing screen is a dark wall; the QR card is the window.** The card is an arched pane of paper. A WebGL1 shader (`web/src/lightfield.ts`) casts that window's light across the wall: a sheared, mullioned patch with a penumbra that softens with distance, old-glass shimmer, a beam with drifting dust, film grain. The patch falls toward the open side of the screen. Over each code's 60 s life the light swings and warms (a small sunset per code), so time passing is felt as well as shown.
- **Pairing opens the window:** the card expands to fill the screen, flooding light, then dims into the session.
- **Type:** Instrument Serif (SIL OFL, self-hosted in `web/public/fonts` and `android/app/src/main/res/font`) for the wordmark, the pairing code, headlines and the connecting title. System sans for everything else; mono for step numbers.
- **Palette:** warm near-black `#0d0c0b`, off-white `#efeae2`, paper `#f5efe4`, window light `#f6d3a1`, lamplight accent `#eaa75e` (live dot, Sync badge, active states). The site and the Android `colors.xml` share these values.
Cost rules for the light field, because the car's GPU also decodes the video: half-resolution render, 30 fps cap, paused when hidden, **fully stopped during a session**, a single still frame under `prefers-reduced-motion`, and a CSS gradient when WebGL is missing.
**Consequences:** D17's restraint (hairlines, small caps, one accent) stays; its terracotta accent and light sans display weights are replaced. The old app (`app.teslaphone`) and the new one install side by side, so the old one should be uninstalled and accessibility re-enabled. The Worker script keeps its name `tesla-phone` for now, so the `workers.dev` URL used by old APKs keeps working; renaming it would create a new Worker and move the custom domain.

### D20 — Light through blinds, a page that explains itself, and open source (2026-12-06)
**Context:** Feedback on D19: the mullioned window's shadow read as a church tombstone, the header and tiny logo looked odd, the pairing code was a mystery to anyone who hadn't heard of Oriel, and "Get the app" deserved its own page. The repository was then renamed to `yegors/oriel` to go public.
**Decision:**
- **Light:** the window shadow becomes sunlight through horizontal blinds (slats with a soft penumbra) with leaf shadows moving across it. The wordmark is no longer a logo in a header: it's carved into the wall, lit by the same sun (a mask texture whose blurred gradient gives the relief). The header is gone.
- **The pairing screen explains itself:** a one-line headline and lead ("Your phone, on this screen."), then the code, the three steps, and links to the app and to "How it works". Below the fold, "How it works" ends with a link to the source.
- **`/app` is a dedicated page** (a second Vite entry): platform support with a deliberately cheeky note about the missing iPhone app, the APK's SHA-256, setup steps, and a QR for desktop visitors.
- **Type:** Geist and Geist Mono (SIL OFL, self-hosted) replace the system fonts on the site and in the app; Instrument Serif stays for the wordmark and accents. Tokens move to `web/src/base.css`, shared by both pages.
- **Open source under MIT.** The README is for people; building, deploying and debugging live in `docs/DEVELOPMENT.md`. Community files (CONTRIBUTING, SECURITY, CODE_OF_CONDUCT, CHANGELOG), issue templates and CI (typecheck, site build, Worker dry run, APK build) are in place. `docs/PHASES.md` becomes `docs/ROADMAP.md`.
**Consequences:** D19's palette is refined (bg `#0a0a0a`, text `#f3f1ed`, glow `#f7dcb2`, accent `#f1b46e`, paper `#f4f2ee`) and its arched-window mark stays for icons. Security reports go through GitHub private advisories. The Worker is still named `tesla-phone` (see D19).

### D21 — Security review before going public (2026-12-06)
**Context:** A review before the repository went public found four problems: the published APK was a debug build; Workers invocation logs stored every request URL, and `/ws/phone` URLs carry the pairing code and phone model; the join rate limit was keyed on single IP addresses, which IPv6 makes free to rotate, and new screen codes had no limit at all; and the threat model called TURN abuse mitigated when anyone can script a pairing.
**Decision:**
- Publish only release builds (`assembleRelease`, still signed with the D8 key so installs update in place). `scripts/copy-apk.mjs` no longer bundles debug APKs.
- `observability.logs.invocation_logs: false`. Errors and warnings are still logged, and they never contain codes or SDP.
- Rate limits are keyed per network: the IPv4 address, or the IPv6 /64. Joins: 10 a minute. New screen codes: 30 a minute.
- TURN credentials keep their 24 h TTL. A session can't outlive its credentials, and a shorter TTL wouldn't stop an attacker who just pairs again. The rate limits and a billing alert are the controls, and the docs now say so.
**Consequences:** Many people behind one carrier NAT address share a limit, but 10 joins and 30 codes a minute leave plenty of room. Release builds keep logging at info level and above, which never includes codes or SDP.
