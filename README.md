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
  <a href="https://github.com/vectolith/blud/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/vectolith/blud?style=for-the-badge&logo=github&color=0b0b0c"></a>
</p>

## What is blud

blud is a personal AI assistant you talk to like a friend. Ask it anything — homework, a message you need to send, a recipe, a question about your phone — and it answers as it writes, a few words at a time.

There is nothing to set up. No API key, no model to pick, no settings to learn. You open it, you sign in, and you chat.

## How to use it

1. **Open blud.** Use the web link below, or the phone app.
2. **Sign in with your email.** The first time, this creates your account. New accounts confirm a six-digit code sent to that email before the session starts.
3. **Type what you want and send.** The answer streams in as blud writes it, and you can stop it mid-reply.

That's the whole app. The home screen has a few starter prompts and topic pills if you don't know what to ask — tapping one fills the message box, it doesn't send anything. Your recent chats are one tap away.

## Get blud

- **On the web:** <https://ganiyusail101--blud-ash-prime-serve.us-east.modal.run> — open it, sign in, chat. Add it to your Home Screen and it opens like a normal app.
- **On your phone:** the iPhone and Android app lives in [apps/blud-mobile](./apps/blud-mobile), with the same sign-in and chat.

Both are the same assistant in two shapes:

- **The web console** is a thin client: every reply streams from the runtime you signed in to. Sign-in also supports Google.
- **The phone app** runs the model on the device. It asks before downloading the model once (Qwen3-1.7B Q6_K, about 1.4 GB from Hugging Face, pinned to an immutable revision); after that replies are generated locally, token by token, and work offline. Transcripts stay on the phone and are never sent to the server — the runtime is only used for your account (and an empty session record associating each chat with it), so chatting costs the server nothing per message.

## What's in the app

- **Chat** — streamed replies, a list of your conversations, delete, and a stop control while blud is writing.
- **Settings** — account and data (password, sessions, export, account deletion), the chat-sharing switch (below), the on-device model, and the server URL for self-hosting.
- **Connections** — a GitHub connection. Connecting uses GitHub's device flow: blud shows a short code, you approve it on github.com, and no token is ever typed in. Once connected, blud can act on your repos, issues and pull requests. Disconnect removes the connection.
- **Tools** — the web console sidebar lists the tools blud can use in web chats.
- **Appearance** — system, light or dark theme.
- **Popular topics and starters** — shortcuts on the home screen that fill the composer.

## Your data

- No ads, no analytics, no trackers. The third parties involved are the ones you choose: Hugging Face for the one-time phone model download, Supabase/Google for Google sign-in, and GitHub if you connect it.
- Web conversations are kept on the blud server you signed in to. Phone-app replies and transcripts live on the device and are never sent to the server.
- Your sign-in is kept in the iOS Keychain or the Android Keystore (the browser's localStorage on web). Your password is never stored on the device. Signing out revokes the session token and deletes local data (on the phone, that includes transcripts).
- **Share my web chats to help improve blud** is opt-in (off by default for new accounts; older accounts keep their setting and see a one-time notice). It affects web chats only — phone chats are never shared. Turning it off deletes your previously shared turns. Shared turns store the prompt, the answer, a random id, a time, and your account id (for deletion; excluded from training exports, and your email is never stored).
- The full policy is in [PRIVACY.md](./PRIVACY.md) and at `/privacy.html` on your blud server.

## Support and releases

blud is pre-release (version 0.0.0, no tagged releases yet); the web
deployment above is the current build. Questions and bug reports go
through the [GitHub repository](https://github.com/vectolith/blud) —
check `CHANGELOG.md` for what changed and `docs/RELEASING.md` for how
releases will be cut. Self-hosters: `docs/GO-LIVE.md` is the runbook,
and `docs/FREE-DEPLOY.md` covers deploying on free, no-card hosting
(Render + Groq) via the `render.yaml` blueprint.

## License

[MIT](./LICENSE) © 2026 vectolith
