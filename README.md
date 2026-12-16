<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/branding/mascot-blink-dark.gif">
    <img src="assets/branding/mascot-blink.gif" alt="blud, the mascot, peeking out and blinking" width="256">
  </picture>
</p>

<h1 align="center">blud</h1>

<p align="center">Your personal AI assistant.<br>Open it, sign in, and chat.</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-2563eb?style=for-the-badge"></a>
  <img alt="Platforms: iOS, Android, Web" src="https://img.shields.io/badge/platform-iOS%20%7C%20Android%20%7C%20Web-0b0b0c?style=for-the-badge">
  <img alt="Version 0.3.0" src="https://img.shields.io/badge/version-0.3.0-2563eb?style=for-the-badge">
  <a href="https://github.com/vectolith/blud/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/vectolith/blud?style=for-the-badge&logo=github&color=0b0b0c"></a>
</p>

## What is blud

blud is a personal AI assistant that lives on your phone and in your browser.
You open the app, sign in, and talk to **Ash Prime**. The answer streams back
as it is written.

There is nothing to configure: no API key to paste, no model to pick, no
command line. Install, sign in, chat.

## What you can do

- **Chat with Ash Prime.** Replies stream in, word by word.
- **Start from a topic.** The home screen offers starter topics to get going.
- **Pick up where you left off.** Your recent conversations are one tap away.
- **Sign in with your email.** A six-digit code confirms it is you.
- **Light or dark.** blud follows your system theme, or you pick one.
- **Phone and web.** The same account and the same conversations, wherever
  you are.

## Get blud

- **Web:** <https://ganiyusail101--blud-ash-prime-serve.us-east.modal.run> —
  open it, sign in, chat. Add it to your Home Screen for a full-screen app
  window.
- **Android and iOS:** the phone app is in [apps/blud-mobile](./apps/blud-mobile)
  (Expo, with the same sign-in and chat).

The first time you sign in, you create an account with your email address and
a password. A six-digit code is sent to your email to confirm the address.

## Your data

- No ads, no analytics, no trackers.
- Your session token is kept in the iOS Keychain or the Android Keystore.
- Your conversations live on the runtime you are signed in to.
- The full policy is in [PRIVACY.md](./PRIVACY.md).

## For developers

blud also ships its own assistant runtime: one process, no platform framework
underneath it, with an HTTP/SSE API, web and phone clients, and adapters for
the chat channels you run it on. Build, run and architecture notes are in
[docs/DEVELOPMENT.md](./docs/DEVELOPMENT.md).

The mascot, the app icon and the rules for using them are in
[assets/branding/README.md](./assets/branding/README.md).

## License

[MIT](./LICENSE) © 2026 vectolith
