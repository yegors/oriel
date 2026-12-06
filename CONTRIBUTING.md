# Contributing to Oriel

Thanks for wanting to help. Oriel is small, and every report matters: a phone or a screen we haven't tried, a bug, a sentence in the docs that confused you.

## Ways to help

- **Tell us where it works, or doesn't.** Open a [device report](https://github.com/yegors/oriel/issues/new?template=bug_report.yml) with your phone, Android version, screen, browser and network. Real-world runs are the most useful thing anyone can contribute right now.
- **Report a bug.** Include what you did, what you expected and what happened. A photo of the connecting screen, or the `?debug=1` overlay, usually pins it down.
- **Suggest something.** Open a [feature request](https://github.com/yegors/oriel/issues/new?template=feature_request.yml). Check the [roadmap](docs/ROADMAP.md) first, it may already be planned.
- **Send a pull request.** For anything bigger than a fix, open an issue first so we can agree on the approach before you spend the time.

Security problems are the exception: please don't open a public issue. See [SECURITY.md](SECURITY.md).

## Getting set up

[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) has everything: running the site and the server locally, debug flags, building the Android app, and deploying your own copy. The short version:

```bash
npm install
npm run dev          # the site + Worker at http://localhost:8787
npm run typecheck    # the Worker and the site
cd android && ./gradlew assembleDebug
```

## How the code is written

- **TypeScript is strict**, and the site has **no runtime dependencies** beyond the small QR encoder. Please keep it that way; a few lines of our own beat a package.
- **The Content Security Policy is strict** (`web/public/_headers`): no inline scripts, no inline `style` attributes, no third-party origins. Set styles from code with `element.style.setProperty`, and self-host anything you add.
- **Car browsers are the hardest target.** Never put the remote video in a visible `<video>` element, keep the build target at `chrome87`, and keep anything that runs during a session cheap.
- **The visual system lives in `web/src/base.css`.** Reuse its tokens and components rather than adding new colors or fonts.
- **Kotlin follows the official style.** The app talks to exactly one server and ignores input outside a session; changes must preserve both.
- **Small, focused commits** with messages that say why, not only what.

## When your change touches...

| Area | Also update |
|---|---|
| A design or architecture choice | Add an entry to [docs/DECISIONS.md](docs/DECISIONS.md). Don't rewrite old entries, supersede them. |
| Signaling messages, routes or the control channel | [docs/PROTOCOL.md](docs/PROTOCOL.md), on both the Worker/site and the app side |
| Capture, WebRTC, input or audio | Run the desk test in [docs/TESTING.md](docs/TESTING.md), and add your run to the field log |
| Anything user-visible | [CHANGELOG.md](CHANGELOG.md), under *Unreleased* |

## Pull request checklist

- [ ] `npm run typecheck` and `npm run build` pass
- [ ] `./gradlew assembleDebug` passes, if you touched `android/`
- [ ] Tested on a real phone and screen, if you touched capture, WebRTC, input or audio (say which in the PR)
- [ ] Docs and changelog updated where the table above says so

## Code of conduct

Be kind. This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md).

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
