# Testing guide

## 0. One-time phone setup (Samsung Galaxy S25)

1. **Turn off Auto Blocker**, or Samsung refuses to install sideloaded APKs. Go to Settings → Security and privacy → Auto Blocker → Off. You can turn it back on after installing.
2. Install the APK. Send `dist/tesla-phone.apk` (also at `android/app/build/outputs/apk/debug/app-debug.apk`) to the phone (Quick Share, Google Drive, email or USB), open it, and allow "Install unknown apps" for whatever app you opened it with.
3. Open **Tesla Phone**. The **Server** field should show `tesla-phone.moist-gerbil.workers.dev`. QR codes for any other host are rejected.
4. **Enable the accessibility service.** Android blocks this for sideloaded apps at first:
   - Tap *Enable accessibility*. If the switch is greyed out ("Restricted setting"), do the rest of this step.
   - Go to Settings → Apps → Tesla Phone → ⋮ (top right) → **Allow restricted settings**, and confirm.
   - Go back to Settings → Accessibility → Installed apps → Tesla Phone → On.
5. Grant **Microphone** and **Notifications** when asked. Android needs the mic permission to capture internal audio. The mic content itself is never sent.
6. Set the battery mode to *Unrestricted* so One UI doesn't kill the stream: Settings → Apps → Tesla Phone → Battery → Unrestricted.

## 1. Desk test (no car)

1. Open `https://<your host>/?debug=1` in desktop Chrome.
2. In the app, tap **Scan QR** and scan the screen, or type the code.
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
   - Record the debug overlay values (render path, fps, RTT, candidate type) in the README's test log.
3. If video stops while moving but keeps working when parked, Tesla is blocking the canvas path. Log it and move on to the Phase 2 plan-B renderer.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| App says "Code invalid or expired" | The code is older than 60 s, or another phone already used it. Refresh the page. |
| "Too many attempts" | Over the per-IP join rate limit (10/min). Wait a minute. |
| Pairs, but no video ever arrives | ICE failed. Both sides are on LTE behind carrier NAT. Configure TURN (see README) or use the hotspot. |
| Video is black for one app only | That app sets `FLAG_SECURE` (Netflix, banking). Expected. |
| No audio for one app only | That app opts out of playback capture. Expected. |
| "QR is not for your configured server" | The Server field doesn't exactly match the host in the QR. Fix the field. |
| Touches do nothing | The accessibility service is off. One UI sometimes turns it off after an app update, so re-enable it. |
| Stream dies when the screen locks or after a while | Battery optimization. Set the app to *Unrestricted*. |
