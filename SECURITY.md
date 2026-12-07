# Security policy

Oriel holds screen capture and touch control over a phone, so security reports get priority over everything else.

## Reporting a vulnerability

**Please don't open a public issue.** Report it privately through GitHub: [**Report a vulnerability**](https://github.com/yegors/oriel/security/advisories/new).

Include what you found, how to reproduce it, and what an attacker could do with it. You'll get an acknowledgement within a few days. Once a fix is out, we'll credit you in the advisory unless you'd rather stay anonymous.

## What's in scope

- The Android app (`android/`): anything that lets someone see or control a phone without its owner pairing it, bypasses the session gate on input, or sends the microphone.
- The signaling server (`worker/`): pairing with a code you weren't given, joining or hijacking a room, reading another session's signaling, or getting TURN credentials without pairing.
- The site (`web/`): XSS or anything else that runs script on the screen page, CSP bypasses, or leaking codes.
- The official deployment at [oriel.show](https://oriel.show).

## Known limits

These are documented trade-offs, not vulnerabilities (see the security model in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#security-model)):

- Whoever holds the paired browser tab controls the phone. Only pair with screens you can see.
- A compromised signaling server could, in theory, sit in the middle of the WebRTC handshake. A short verification code derived from the DTLS fingerprints is on the [roadmap](docs/ROADMAP.md).
- Codes are six digits. Guessing is limited by the 60-second lifetime, single use and rate limits per network (an IPv4 address or an IPv6 /64), and the worst outcome is a stranger's phone appearing on your screen.
- Anyone can script a pairing with themselves, so relay (TURN) credentials can't be restricted to the real app. Rate limits slow this down; a billing alert on the deployment catches the rest.
- APKs are currently signed with a debug key; verify the SHA-256 published on [oriel.show/app](https://oriel.show/app), or build the app yourself.

## Supported versions

Only the latest release and the live deployment get security fixes.
