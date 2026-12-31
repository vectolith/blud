<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/branding/mascot-blink-dark.gif">
    <img src="assets/branding/mascot-blink.gif" alt="blud, the mascot, peeking out and blinking" width="256">
  </picture>
</p>

<h1 align="center">blud</h1>

<p align="center">Your personal AI assistant.<br>Open it, sign in, and chat — it can also act.</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-262624?style=for-the-badge"></a>
  <a href="https://github.com/vectolith/blud/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/vectolith/blud?style=for-the-badge&logo=github&color=262624"></a>
</p>

![blud](assets/branding/social-preview.png)

## What is blud

blud is a personal AI assistant you talk to like a friend — and one
that does things, not just answers. Ask it a question and it replies
as it writes; ask it to search the web, remember something, set a
reminder, write a document, build something, or look at your GitHub
repos, and it gets to work.

There is nothing to set up as a user: no API key, no model to pick,
no settings to learn. You open it, you sign in, and you chat.

## Get blud

Current release: **1.1.0** (2026-12-27) — see
[CHANGELOG.md](./CHANGELOG.md).

- **On the web:** <https://blud.up.railway.app> — open it, sign
  in, chat. Add it to your Home Screen and it opens like a normal
  app (it's an installable PWA). It runs on free shared capacity
  with fair-use daily quotas shared equally between everyone, so
  it can be slow to wake after idle and heavy use may be asked to
  wait. About blud: <https://blud.up.railway.app/about>.
- **On your phone:** the phone app in
  [apps/blud-mobile](./apps/blud-mobile) is built from source — it
  is not in an app store yet. On Android, the free EAS `preview`
  profile builds a sideloadable APK (see the app's README). It chats with a model that runs on
  the device (downloaded once, with your permission), so replies
  work offline and transcripts stay on the phone; the server is
  used for your account. It does not have the web version's tools
  yet.

## Sign-in

Sign in with email and password (registering sends a verification
code to your email; a code may occasionally land in spam), with
Google, or with GitHub. Connecting services afterwards (GitHub,
Gmail, Calendar, Drive, Notion, Slack and more) is optional,
one-tap OAuth, and disconnecting removes blud's access.

## What blud can do

- **Chat** — a calm, flat chat layout with a slim composer that
  grows as you type; streamed replies with markdown, attachments and
  images, voice input and read-aloud where your browser supports
  them, searchable chat history, projects and custom instructions.
- **Research and the web** — web search and page reading, deep
  research with cited sources, weather, places, news, translation
  and currency conversion.
- **Browser** — a real headless browser for sites that need
  JavaScript or interaction: open pages, click, fill forms, take
  screenshots. It runs separately from your own browser — never your
  logged-in sessions — and pauses for you at sign-in, codes and
  payment.
- **Memory and personal** — durable memory, notes, todos, goals and
  tracking for plans and commitments, kept per account.
- **Scheduling** — reminders and recurring schedules, with results
  delivered by email and web push.
- **Documents and data** — create documents, spreadsheets, charts
  and images, and analyze uploaded data.
- **Coding** — ask blud to map, edit, test and iterate on code with
  you; its computer (files, terminal, git) works behind the scenes
  and results land in chat.
- **Computer** — its own workspace for files and sandboxed code
  runs, isolated per account.
- **Connectors** — connect services like GitHub with one-tap OAuth
  sign-in (no API keys to paste); only services set up on the server
  appear, and you can disconnect any time. Destructive or
  money-moving actions ask for your approval first.
- **Channels** — optional chat adapters (such as Slack and
  Telegram) for talking to blud from elsewhere.

## Privacy and security

Your chats, memory and files are isolated to your account. Phone
chats never leave the phone; web chats are stored on the server
under your account. Sharing chats to help improve blud is opt-in
and off by default, and you can export or delete your data from
Settings. There are no ads, analytics or trackers. The full policy
is in [PRIVACY.md](./PRIVACY.md); the web app also serves a plain
[terms page](https://blud.up.railway.app/terms).

## Repository layout

- `packages/`: the npm workspaces that make up the runtime and SDK: `core`, `skills`, `computer`, `transport`, `transports`, `runtime` and `sdk`.
- `console/`: the web app served by the runtime (HTML, service worker, manifest, icons, mascot frames).
- `apps/blud-mobile/`: the React Native phone app (on-device model, offline chats).
- `skills/`: the markdown skill definitions the skill registry loads.
- `deploy/`: service files and hosting notes (Oracle, Modal, systemd).
- `scripts/`: maintenance helpers: stack, backups, tests, console and script checks.
- `tools/native/`: the native engine smoke check.
- `docs/`: developer, hosting and release documentation.
- `assets/branding/`: mascot, app icon and share image.

## Run it yourself

You need Node 26 or newer.

```sh
git clone https://github.com/vectolith/blud.git
cd blud
npm ci
cp .env.example .env   # set an operator key and a model provider
npm run build
npm start              # http://127.0.0.1:8080
```

`.env.example` documents every option. For deploying your own
instance, see [docs/FREE-DEPLOY.md](./docs/FREE-DEPLOY.md) for a
free hosted route, [deploy/oracle.md](./deploy/oracle.md) for an
always-on free-tier server, and [docs/GO-LIVE.md](./docs/GO-LIVE.md)
for a production checklist. Developer notes are in
[docs/DEVELOPMENT.md](./docs/DEVELOPMENT.md).

## Support

blud 1.1.0 is out and still changing quickly. Questions and bug
reports go through the
[GitHub repository](https://github.com/vectolith/blud); see
[CHANGELOG.md](./CHANGELOG.md) for what has changed.

## License

[MIT](./LICENSE) © 2026 Vectolith
