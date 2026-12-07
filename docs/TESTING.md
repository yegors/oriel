# Testing guide

Oriel has no automated end-to-end test yet: a phone, a screen and a network are the test rig. This is the manual plan, run before every release and after anything that touches capture, WebRTC or input. New devices and screens are especially welcome: add a line to the [field log](#field-log) in your pull request.

## 0. One-time phone setup (Samsung Galaxy)

1. **Turn off Auto Blocker**, or Samsung refuses to install sideloaded APKs. Go to Settings → Security and privacy → Auto Blocker → Off. You can turn it back on after installing.
2. Install the APK. Send `dist/oriel.apk` or the download from `/app` (also at `android/app/build/outputs/apk/release/app-release.apk` after a release build) to the phone (Quick Share, Google Drive, email or USB), open it, and allow "Install unknown apps" for whatever app you opened it with.
3. Open **Oriel**. The **Server** field should show `oriel.show` (or your own host). QR codes for any other host are rejected. If the pre-rename **Tesla Phone** app is installed, uninstall it (different app id, `app.teslaphone`).
4. **Enable the accessibility service.** Android blocks this for sideloaded apps at first:
   - Tap *Enable accessibility*. If the switch is greyed out ("Restricted setting"), do the rest of this step.
   - Go to Settings → Apps → Oriel → ⋮ (top right) → **Allow restricted settings**, and confirm.
   - Go back to Settings → Accessibility → Installed apps → Oriel → On.
5. Grant **Microphone** and **Notifications** when asked. Android needs the mic permission to capture internal audio. The mic content itself is never sent.
6. Set the battery mode to *Unrestricted* so One UI doesn't kill the stream: Settings → Apps → Oriel → Battery → Unrestricted.

## 1. Desk test (no car)

1. Open `https://<your host>/?debug=1` in desktop Chrome.
2. In the app, tap **Scan the code** and scan the screen, or type the code.
3. When the system dialog appears, choose **Entire screen** (not "A single app") → Start.
4. Expected: your phone's screen shows up in Chrome within a few seconds. Then check each of these:
   - [ ] Video is smooth, and the debug overlay shows `render: track-processor` and a codec (H264)
   - [ ] Clicking taps on the phone; dragging scrolls live, following your finger
   - [ ] A long press opens context menus
   - [ ] Back / Home / Recents / Notifications buttons work
   - [ ] Play a YouTube video and you hear the audio in Chrome (tap the page once if it says "Tap to enable sound")
   - [ ] Rotate the phone (YouTube fullscreen) and the canvas re-letterboxes
   - [ ] Tap a text field on the phone; Keyboard focuses the hidden input; typed text appears on the phone; Backspace and Enter work
   - [ ] Vol± changes the phone's media volume
   - [ ] Disconnect on the page brings the app back to idle and shows a fresh code
   - [ ] Stop in the notification ends the session, and the page shows a fresh code
   - [ ] Wait 60 s without pairing: the code refreshes automatically, and the old code is rejected in the app ("invalid or expired")

## 2. Car test

**Preferred network:** connect the Tesla to the phone's hotspot (Controls → Wi-Fi). The debug overlay should then show the candidate type `host`. Over the car's LTE it shows `srflx` or `relay`.

1. Parked: open the browser and go to `https://<your host>/?debug=1`. Pair. Run the full desk checklist on the touch screen.
2. **Moving, with a passenger operating it:** play a YouTube video in the phone's YouTube app and shift into Drive.
   - [ ] Video keeps playing on the canvas
   - [ ] Audio keeps playing
   - Record the debug overlay values (render path, fps, RTT, candidate type) in the field log below.
3. If video stops while moving but keeps working when parked, Tesla is blocking the canvas path. Log it in the field log: the plan-B renderer on the [roadmap](ROADMAP.md) exists for exactly this case.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| App says "Code invalid or expired" | The code is older than 60 s, or another phone already used it. Refresh the page. |
| "Too many attempts" | Over the join rate limit (10 a minute per network). Wait a minute. |
| Pairs, but no video ever arrives | Read the connecting screen: the red step is where it stopped, and the stats block shows why. **Network path (ICE)** failing means both sides are on LTE behind carrier NAT: configure TURN (see [DEVELOPMENT.md](DEVELOPMENT.md#deploy-to-cloudflare)) or use the hotspot. **Video decodes** failing on H.264 switches the next try to VP8 automatically (`?codec=auto` resets it). **Picture drawn** failing means the page can't paint decoded frames: try `?render=video`. |
| Video is black for one app only | That app sets `FLAG_SECURE` (Netflix, banking). Expected. |
| No audio for one app only | That app opts out of playback capture. Expected. |
| "QR is not for your configured server" | The Server field doesn't exactly match the host in the QR. Fix the field. |
| Touches do nothing | The accessibility service is off. One UI sometimes turns it off after an app update, so re-enable it. |
| Stream dies when the screen locks or after a while | Battery optimization. Set the app to *Unrestricted*. |

## Field log

Real-world runs, newest last. Add yours: phone, Android version, screen, network, result.

| Date | Setup | Result |
|---|---|---|
| 2026-12-04 | Live deploy, scripted smoke test (no phone) | ✅ Pairing, relay, expiry, security headers |
| 2026-12-04 | Samsung Galaxy S25 → desktop Chrome | ✅ Works. Video laggy and A/V out of sync at first → realtime video settings, unsynced streams with a sync control (D14–D16) |
| 2026-12-04 | S25 → Tesla browser | ❌ Paired, then stuck connecting with no video → the connecting screen now shows the failing step and live stats (D18) |
| 2026-12-05 | S25 → Tesla, with the D18 screen | ❌ ICE stuck in `checking` for 30 s with STUN only → enabled Cloudflare TURN |
| 2026-12-05 | S25 → Tesla, with TURN | ✅ Works. The Tesla browser can't reach peers on the local network even on shared Wi-Fi, so TURN is required there in every setup |
| 2026-12-07 | S25 → Tesla, car moving | ✅ Video keeps playing on the canvas while driving, audio in sync, responsive. Typing through the Tesla keyboard works |
