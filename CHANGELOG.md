# Changelog

All notable changes to Oriel. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- A social card: links to oriel.show now show a preview image in Slack, X, iMessage and other apps.

## [0.2.1] - 2026-12-06

Security fixes from a review before the repository went public.

### Security
- The published APK is now a release build. 0.2.0 was a debug build: debuggable over USB, and it wrote pairing codes and connection details to the phone's log.
- Rate limits now apply per network (an IPv4 address or an IPv6 /64) instead of per single address, which IPv6 made trivial to rotate. Requests for new pairing codes are limited too.
- The server no longer keeps request logs, which contained pairing codes and phone models. Only errors are logged.

## [0.2.0] - 2026-12-06

The project is now **Oriel**, at [oriel.show](https://oriel.show), and open source.

### Added
- A redesigned pairing screen that explains itself: a short introduction, the code, a QR whose countdown traces its edge, and a WebGL light field with the wordmark carved into the wall.
- "How it works" on the home page: a diagram, the four steps of a session, the technical specs, and a link to the source.
- A dedicated download page at `/app`, with platform support, the build's SHA-256 and setup steps.
- A connecting screen that names the step that failed and shows live stats, with automatic fallbacks (VP8, the `<video>` render path).
- Cloudflare TURN support for networks that need a relay.

### Changed
- New name, app id (`show.oriel`) and production domain. The old app (`app.teslaphone`) installs alongside it: uninstall it.
- One visual system across the site and the app: Geist, Geist Mono and Instrument Serif, self-hosted.
- Realtime video (60 fps, no screencast mode), live touch that follows the finger, and audio that plays as early as possible with a manual sync control.

### Fixed
- Sessions no longer drop when signaling blips while the direct link is healthy.

## [0.1.0] - 2026-12-04

First working version, as **Tesla Phone**: pair with a code or QR, mirror the phone's screen and sound to the Tesla browser, and control it by touch.

[Unreleased]: https://github.com/yegors/oriel/compare/v0.2.1...HEAD
[0.2.1]: https://github.com/yegors/oriel/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/yegors/oriel/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/yegors/oriel/releases/tag/v0.1.0
