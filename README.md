<div align="center">

# Oriel

**Your phone, on any screen.**

See, touch and hear your Android phone on any screen with a browser:<br />
a car's touchscreen, a TV, a laptop. Nothing to install on the screen.

[**oriel.show**](https://oriel.show) · [Get the app](https://oriel.show/app) · [How it works](#how-it-works) · [Build it yourself](docs/DEVELOPMENT.md)

[![CI](https://github.com/yegors/oriel/actions/workflows/ci.yml/badge.svg)](https://github.com/yegors/oriel/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-f7dcb2.svg)](LICENSE)
![Android 10+](https://img.shields.io/badge/Android-10%2B-9bd3a5.svg)
![iPhone](https://img.shields.io/badge/iPhone-not%20this%20time-555.svg)

<br />

<img src="docs/images/hero.png" alt="A car touchscreen mirroring an Android phone playing a video, with a finger scrubbing the timeline on the car screen. In front, the phone runs the Oriel app, showing Sharing your screen." width="100%" />

</div>

<br />

## What it is

Open **oriel.show** on any screen. Scan the code with the Oriel app on your phone. Your phone appears on that screen, with sound, and you can use it right there: tap, swipe, scroll, type.

No account, no cables, no pairing history. The picture goes straight from your phone to the screen, encrypted end to end. Our server only introduces the two devices and then stays out of the way.

It started as a way to use a phone on a Tesla's touchscreen, whose browser blocks video while the car moves, which is why Oriel never uses a `<video>` element. It works just as well on a TV with a browser, a borrowed laptop or a projector.

<table>
  <tr>
    <td width="50%"><img src="docs/images/screen-pairing.jpg" alt="The pairing screen at oriel.show: a six-digit code, a QR code lit like a window, and the word Oriel carved into the wall." /></td>
    <td width="50%"><img src="docs/images/screen-get-app.jpg" alt="The download page: Android first. For once." /></td>
  </tr>
  <tr>
    <td align="center"><sub>The screen: a code and a QR, nothing else to do</sub></td>
    <td align="center"><sub>The download page at <a href="https://oriel.show/app">oriel.show/app</a></sub></td>
  </tr>
</table>

## Highlights

- **Any screen with a browser.** A car, a TV, a laptop. Nothing to install there, ever.
- **Use it, don't just watch it.** Touch, multi-touch, long press, scrolling that follows your finger, typing with the screen's own keyboard.
- **Sound included.** Whatever your phone is playing, in stereo, with a sync control if a speaker adds delay.
- **Built for cars.** The picture is painted on a canvas instead of a `<video>` element, the thing car browsers block while driving.
- **Private by design.** Peer to peer, end-to-end encrypted, no accounts, nothing stored, no analytics.
- **Open source.** The app, the page and the server are all in this repository.

## Get started

1. **Install the app.** On your Android phone, open [oriel.show/app](https://oriel.show/app) and download Oriel. The page walks you through the one-time setup: allowing the install, and turning on touch control.
2. **Open oriel.show on the screen.** In a car, join the car to your phone's hotspot first for the smoothest picture.
3. **Scan and share.** In the app, tap **Scan the code**, point it at the screen, choose **Entire screen**, then **Start**.

That's it. To finish, tap **Stop** on the phone or **Disconnect** on the screen.

## Where it works

| | |
|---|---|
| **Android 10 or newer** | ✅ The full thing: picture, sound, touch and typing. |
| **iPhone** | ❌ Usually it's Android that waits. Not this time. iOS lets an app broadcast its screen but never lets another device touch it, so there's no iPhone app. A look-but-don't-touch version may come later. |
| **The screen** | ✅ Any modern browser. Tested on Tesla's in-car browser and desktop Chrome. |

## Good to know

- **Some apps stay black or silent.** Banking and streaming apps that block screen capture (Netflix, for example) show black, and apps that opt out of audio capture stay quiet. That's Android protecting them, and it's expected.
- **Fastest on one network.** Put both devices on the same Wi-Fi, or the screen on your phone's hotspot. Over mobile data Oriel relays through Cloudflare when it has to, still encrypted end to end.
- **The toolbar on the screen** has Back, Home, Recents, Notifications, Keyboard, Volume, Sync and Disconnect. Add `?toolbar=right` to the address to move it to the right.
- **Stay safe.** If you're driving, Oriel is for your passengers, or for when you're parked.

## How it works

```
  Phone (Oriel app)  ──── WebRTC, peer to peer, DTLS-SRTP ────  Screen (any browser)
          │                                                            │
          └────── WebSocket ──►  Cloudflare Worker + Durable Object  ◄──┘
                                 (signaling only: a 60 s, one-time code)
```

1. The screen asks the server for a six-digit code. It lives for 60 seconds and works once.
2. The app scans it and joins the same room. The server passes the WebRTC handshake between exactly two devices, then burns the code.
3. The phone captures its screen with the hardware video encoder (H.264, up to 60 fps) and the sound it's playing (Opus stereo). It never sends the microphone.
4. Touches on the screen travel back over a data channel. On the phone, an accessibility service replays them as live strokes.

The full story, with the security model, is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). The wire format is in [docs/PROTOCOL.md](docs/PROTOCOL.md).

## Privacy and security

Oriel holds screen capture and touch control over your phone, so it's built to be boring to attack:

- Media and input flow **peer to peer**, encrypted with DTLS-SRTP. The relay, when it's needed, only ever sees ciphertext.
- Codes are **random, single use and rate limited**, and expire after 60 seconds.
- The app only accepts codes from **its own server**, and **ignores all input unless you're sharing**. Android shows its screen-sharing indicator the whole time.
- The site runs a **strict Content Security Policy**: no third-party code, no inline scripts, no trackers, fonts self-hosted.
- **Nothing is stored.** No accounts, no database. Each pairing room deletes itself when it closes.

Found a problem? Please report it privately; see [SECURITY.md](SECURITY.md).

## FAQ

<details>
<summary><b>Why isn't it on Google Play?</b></summary>
<br />
Play restricts apps that use accessibility services for remote control, which is exactly how Oriel taps and types on your phone. So it's distributed directly, with the SHA-256 of every build published on the download page. You can also <a href="docs/DEVELOPMENT.md#build-the-android-app">build it yourself</a>.
</details>

<details>
<summary><b>Why does it need accessibility access?</b></summary>
<br />
It's the only way stock Android lets an app tap and type on behalf of another device, without root. Oriel uses it only while a session is running, and you can see exactly what it does in <a href="android/app/src/main/java/show/oriel/InputService.kt"><code>InputService.kt</code></a>.
</details>

<details>
<summary><b>Why does it ask for the microphone?</b></summary>
<br />
Android requires the microphone permission to capture the audio other apps are playing. Oriel swaps the microphone recording for playback capture before anything is sent, and stays silent if that swap fails. Your microphone is never transmitted.
</details>

<details>
<summary><b>Does my screen go through your server?</b></summary>
<br />
No. The server only relays the short handshake that lets the two devices find each other. When a direct connection is impossible, the stream goes through Cloudflare's TURN relay, which carries encrypted packets it cannot read.
</details>

<details>
<summary><b>Can I run my own server?</b></summary>
<br />
Yes. It's one Cloudflare Worker on the free plan. <a href="docs/DEVELOPMENT.md">docs/DEVELOPMENT.md</a> covers deploying it and building an app that points at your host.
</details>

## Project status

Oriel is young (v0.2). It's been used with a Samsung Galaxy S25 on a Tesla and on desktop Chrome. In a moving Tesla, video keeps playing, sound stays in sync, it's snappy, and typing through the car's keyboard works. Other phones and screens should work but haven't been tried yet. Reports are very welcome. What's next is in the [roadmap](docs/ROADMAP.md), and what changed is in the [changelog](CHANGELOG.md).

## Contributing

Bug reports, device reports and pull requests are all welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md). Everything about building, running and deploying lives in [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

## License

[MIT](LICENSE). The bundled typefaces, Geist, Geist Mono and Instrument Serif, are under the SIL Open Font License 1.1 ([Geist](web/public/fonts/OFL-Geist.txt), [Instrument Serif](web/public/fonts/OFL.txt)), in `web/public/fonts` and `android/app/src/main/res/font`.

<br />

<div align="center"><sub>An oriel is a window that leans out from a wall.</sub></div>
