<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/branding/mascot-blink-dark.gif">
    <img src="assets/branding/mascot-blink.gif" alt="blud, the mascot, peeking out and blinking" width="256">
  </picture>
</p>

<h1 align="center">blud</h1>

<p align="center">Your personal AI assistant.<br>Open it, sign in, and chat — it can also act.</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-2563eb?style=for-the-badge"></a>
  <img alt="Platforms: iOS, Android, Web" src="https://img.shields.io/badge/platform-iOS%20%7C%20Android%20%7C%20Web-0b0b0c?style=for-the-badge">
  <a href="https://github.com/vectolith/blud/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/vectolith/blud?style=for-the-badge&logo=github&color=0b0b0c"></a>
</p>

## What is blud

blud is a personal AI assistant you talk to like a friend — and one
that does things, not just answers. Ask it a question and it replies
as it writes; ask it to search the web, check the weather, remember
something, set a reminder, write a document, run code, or look at
your GitHub repos, and it uses tools to do that (tool activity stays
hidden behind a subtle working indicator unless you turn it on).

There is nothing to set up as a user. No API key, no model to pick,
no settings to learn. You open it, you sign in, and you chat.

## Get blud

- **On the web:** <https://blud-yzae.onrender.com> — open it, sign
  in, chat. Add it to your Home Screen and it opens like a normal
  app (it's an installable PWA). This is the live deployment: a free
  Render service running this repo, so after ~15 minutes idle the
  first load can take up to a minute while it wakes (see
  [free-tier limits](#free-tier-limits-honestly)).
- **On your phone:** the iPhone and Android app lives in
  [apps/blud-mobile](./apps/blud-mobile), pointed at the same server
  for sign-in.

The two are the same assistant in two shapes:

- **The web console** is a compact, mobile-first client: every reply
  streams from the runtime you signed in to, with the full tool set
  below. Sign-in supports email + password and Google.
- **The phone app** runs a model on the device. It asks before
  downloading the model once (Qwen3-1.7B Q6_K, about 1.4 GB from
  Hugging Face, pinned to an immutable revision); after that replies
  are generated locally, token by token, and work offline.
  Transcripts stay on the phone and are never sent to the server —
  the runtime is only used for your account (and an empty session
  record associating each chat with it). The app does not have the
  web console's tools yet; that gap is tracked in
  [docs/CAPABILITY-PARITY.md](./docs/CAPABILITY-PARITY.md).

## Sign-in

- **Email + password.** Registering sends a six-digit verification
  code to your email (the live deployment sends via Brevo's free
  SMTP tier; freemail senders can't do DKIM/DMARC, so a code may
  occasionally land in spam). Forgot-password uses the same route.
- **Continue with Google**, via Supabase Auth.
- **GitHub** is a connection, not a sign-in: once signed in, connect
  GitHub from Settings using the device flow (blud shows a short
  code, you approve it on github.com, no token is typed in) and blud
  can act on your repos, issues and pull requests. Disconnect
  removes it.

## What blud can do

82 tools, loaded lazily by group so tool schemas don't eat the
context budget (`tool_search` activates more mid-turn). The full
ledger — including what blud *cannot* do and why — is
[docs/CAPABILITY-PARITY.md](./docs/CAPABILITY-PARITY.md).

- **Chat** — streamed replies with markdown (code blocks with copy,
  tables, images), a subtle working indicator (tool activity is
  hidden unless you turn it on in Settings), stop mid-reply, retry on
  error, dictation, read-aloud and a full-screen voice mode where the
  browser supports Web Speech, light/dark themes. Chats can be
  renamed, pinned, archived, exported (md/json), regenerated, and
  your own messages edited + resent; full-text search across chats
  (⌘K), keyboard shortcuts, slash commands, follow-up suggestions.
- **Attachments & vision** — attach, drag-drop or paste images and
  files (text/csv/code/pdf); images go to the vision-capable model in
  the chain, text is extracted into context, files stay in your
  per-account workspace.
- **Artifacts** — documents, code, HTML previews (sandboxed), charts
  and spreadsheets open in a side panel (bottom sheet on mobile) with
  copy/download/fullscreen.
- **Projects & custom instructions** — group chats under projects
  with their own instructions; per-user custom instructions/persona;
  relevant memories are auto-injected; memory/todos/goals/people have
  management panels.
- **Deep research** — a composer toggle: blud plans, searches and
  reads multiple sources (delegating in parallel), and returns a
  cited report.
- **Data analysis** — upload a CSV and blud computes stats, group-by
  aggregations and chart specs (`data_analyze`).
- **Web & world** — web search and page reading, weather, places,
  news, translation, currency conversion, a safe calculator,
  date/time, and reading a calendar from an ICS URL/file.
- **Browser** — a real headless Chromium for sites that need
  JavaScript or interaction (`browser_open/snapshot/click/type/
  screenshot/eval/close`). On the 512 MB free host the browser is
  remote: a failover chain of free CDP lanes
  (`BLUD_BROWSER_CHAIN` — Browserless, Kernel, Cloudflare,
  Hyperbrowser, Steel; quotas in `.env.example`). On a bigger host
  it is a local Chromium (`BLUD_CHROMIUM_PATH`; the Oracle
  deployment below builds one in). No browser configured = the
  tools say so honestly instead of pretending.
- **Memory & personal** — durable memory (save/search/list/forget),
  notes, todos, goals, tracking (commitments, bookings, plans),
  people notes, and searching your past conversations. All
  per-account isolated.
- **Scheduling & notifications** — one-shot reminders and recurring
  cron schedules; results arrive by email and web push (VAPID,
  opt-in in Settings). A proactive heartbeat
  (`BLUD_HEARTBEAT_MINUTES`) checks due todos/goals and only notifies
  when something is actually due.
- **Delegation** — blud can spawn child agents (`delegate`, up to 4
  in parallel) for sub-tasks.
- **Documents & media** — create documents (md/html/txt/csv/json),
  spreadsheets, SVG charts, QR codes and images, with authenticated
  per-account file downloads.
- **Coding environment (Code mode)** — a full-stack developer
  workspace in the console: file explorer, multi-tab editor with
  syntax highlighting/find-replace, jailed terminal with streaming
  output, dev-server management with a sandboxed live preview,
  workspace search, git panel (clone/status/diff/commit/push with
  confirmation), and per-project env vars (values never displayed).
  As a developer, blud maps the repo (`repo_map`), searches code and
  symbols, edits multiple files with reviewable diffs
  (accept/reject in Code mode), runs diagnostics and tests, reads
  the errors, and iterates until green. Workspace files ride the
  encrypted snapshot backup, so code survives redeploys. For a
  brand-new app, `app_create` can still scaffold a runnable starter
  (frontend, zero-dependency Node API, SQLite, Dockerfile + Render
  blueprint) to then develop in Code mode.
- **Computer** — a workspace with files, shell (`exec`, jailed with
  bubblewrap where available, network off by default) and sandboxed
  code runs.
- **GitHub** — 11 tools over your connected account (repos, issues,
  pull requests, search).
- **Channels** — optional bot-style adapters (Slack, Telegram,
  WhatsApp, Discord, Google Chat, Teams, Twilio SMS, Linear,
  iMessage) with per-sender allowlists and isolated scopes;
  scheduling/delegation are withheld on channel turns.

What it cannot do on the current free route, honestly: browser
automation *with your logged-in sessions*/checkout (the headless
browser above is a fresh profile, and free-lane quotas cap how
much of it you get), wallet payments or booking, phone calls,
proprietary connectors (Gmail/Calendar/Drive need a Google OAuth
app), video generation/understanding, and always-on proactivity
while the free host sleeps (heartbeat and reminders fire on wake;
the Oracle deployment below fixes that one). Details and the exact
next step for each: the parity doc.

## How the live deployment runs (free, no card)

- **Host:** Render free Docker web service (512 MB RAM, sleeps after
  ~15 min idle, ephemeral disk), deployed from this repo's
  `render.yaml` blueprint on every push to `main`.
- **Model: a failover chain, not one model.** Free quotas are *per
  model*, so the chain rotates across three Groq free models
  (`qwen/qwen3.8-27b`, `openai/gpt-oss-120b`, `openai/gpt-oss-20b`)
  sharing one API key — roughly 21k input tokens/minute and 300
  requests/day combined instead of one model's ~7k/minute and
  100/day. Requests route to the least-used model with budget for
  their size; a rate-limit error fails over to the next model
  immediately; waiting happens only if every model is exhausted.
  An optional Gemini free-tier entry joins the chain when
  `GEMINI_API_KEY` is set (much larger quota, but Google's free
  tier may use prompts to improve its products — see
  [docs/FREE-DEPLOY.md](./docs/FREE-DEPLOY.md) before enabling).
  Any OpenAI-compatible endpoint can be a chain entry.
- **Persistence:** the free disk wipes on redeploy/restart, so the
  runtime snapshots its SQLite databases (accounts, sessions,
  memories, jobs, connections) plus workspace files (snapshot v2:
  20 MB total / 5 MB per file, newest first, `node_modules`/`.git`
  skipped), encrypted with AES-256-GCM, to a **private** GitHub
  repo every 5 minutes and on shutdown, and restores them on boot
  into missing files only. A hard crash loses at most ~5 minutes.
  If a snapshot exists but can't be restored, snapshots block
  rather than overwrite the good copy.
- **Email:** Brevo free SMTP (300/day) for verification/reset codes
  and scheduled-work results.
- **Health:** `GET /healthz` (public liveness; `?deep=1` adds
  store/model/backup ok booleans). Per-model chain usage, cooldown
  state and backup detail are operator-only (same `BLUD_API_KEY`
  gate as `/v1/metrics`); no secrets either way.

## Security & tenancy

- Per-account isolation throughout: sessions, memory, todos/goals,
  files and downloads are scoped to the owning account; the
  operator cannot read account files. Channel senders get isolated
  synthetic scopes, never account access.
- Fail-closed auth: no API key configured means operator endpoints
  are disabled, not open. Registration is enumeration-safe;
  sign-in and chat are rate-limited.
- Tools are allowlisted per session/skill and enforced at invoke
  time, not just hidden from the model. `exec`/`run_code` run in a
  bubblewrap jail where available (workspace-only filesystem, no
  network for `run_code`, exec network off by default), with
  secrets scrubbed from the environment. Outbound fetches are
  SSRF-guarded with DNS pinning.
- No ads, no analytics, no trackers. Third parties are the ones you
  choose: the model provider, Supabase/Google for Google sign-in,
  GitHub if you connect it, Hugging Face for the phone model
  download, and the free public endpoints behind some tools
  (DuckDuckGo, Open-Meteo, Nominatim, Google News RSS, MyMemory,
  Frankfurter/CoinGecko, Pollinations) — they can rate-limit, and
  tools fail honestly instead of inventing results.
- **Share my web chats to help improve blud** is opt-in (off by
  default for new accounts). Web chats only; phone chats are never
  shared. Turning it off deletes previously shared turns. The full
  policy is in [PRIVACY.md](./PRIVACY.md) and at `/privacy.html` on
  your blud server. Account export and deletion are in Settings;
  signing out revokes the session token.

## Free-tier limits, honestly

- **Sleep:** first load after idle can take ~a minute. Reminders
  and crons only fire while awake (overdue reminders fire once,
  late, on wake).
- **Model quotas:** the chain's ~300 requests/day and per-minute
  caps are shared by everyone using the deployment. Tool-heavy
  turns use several requests each. This is a personal/small-group
  ceiling, not a public product tier.
- **Context:** 5,500-token budget per request on the live
  deployment (schemas counted); long conversations are compacted
  into summaries.
- **Disk:** ephemeral; state and workspace files survive via the
  encrypted snapshots above, within their size caps (large files,
  `node_modules` and `.git` do not ride along — reinstall/re-clone
  after a redeploy).
- **512 MB RAM:** fine for the runtime plus a remote model and a
  remote browser; no local large model, no local headless
  Chromium (200-500 MB per browser). The image caps the V8 heap
  at 384 MB, SQLite page caches are small, and dev-server/browser
  starts are refused past a 420 MB RSS soft limit
  (`BLUD_MEMORY_SOFT_LIMIT_MB`) with an honest error instead of an
  OOM kill. The way out is a bigger host: Oracle Cloud Always
  Free gives 12 GB / 2 OCPU always-on for $0 (card verification
  required) — [deploy/oracle.md](./deploy/oracle.md) is the full
  walkthrough, local Chromium included.

## Run it yourself

Requirements: Node ≥ 26. No third-party runtime dependencies — the
runtime is hand-rolled on Node built-ins (HTTP/SSE/auth/SQLite/
scheduler/adapters) across npm workspace packages.

```sh
git clone https://github.com/vectolith/blud.git
cd blud
npm ci                    # root workspaces only; the phone app installs separately
cp .env.example .env      # set at least BLUD_API_KEY and a model (below)
npm run build
npm start                 # console + API on http://127.0.0.1:8080
```

Model options, simplest first:

- **Echo** (no model, for smoke-testing): `BLUD_MODEL_PROVIDER=echo`.
- **Any OpenAI-compatible API:** `BLUD_MODEL_BASE_URL`,
  `BLUD_MODEL`, `BLUD_MODEL_API_KEY` (required unless the base URL
  is loopback, e.g. a local llama.cpp server).
- **Failover chain** (recommended on free tiers):
  `BLUD_MODEL_CHAIN=baseUrl|model|apiKeyEnv|tokensPerMinute,...` —
  see `.env.example` for the Groq + optional Gemini example.
  Entries whose key variable is unset are skipped.

Deploying the free route (Render blueprint + Groq chain + Brevo +
backup snapshots) is walked through in
[docs/FREE-DEPLOY.md](./docs/FREE-DEPLOY.md); the always-on 12 GB
Oracle Always Free route (local Chromium, real disk, no sleep) is
[deploy/oracle.md](./deploy/oracle.md); the full production
runbook is [docs/GO-LIVE.md](./docs/GO-LIVE.md), development notes
are in [docs/DEVELOPMENT.md](./docs/DEVELOPMENT.md), and
`deploy/modal/` still works if you have a Modal account with a
payment method (it can also run a local model in-container).

Verify your build:

```sh
npm run check   # typecheck + build + tests + dependency rules + console parse
```

## Configuration

The ones that matter most; `.env.example` is the complete list.

| Variable | Purpose |
|---|---|
| `BLUD_API_KEY` | Operator/admin credential. Empty disables operator endpoints. |
| `BLUD_HOST` / `BLUD_PORT` (`PORT` fallback) | Bind address/port. PaaS hosts inject `PORT`. |
| `BLUD_MODEL_PROVIDER` | `openai` (any OpenAI-compatible API) or `echo`. |
| `BLUD_MODEL_BASE_URL` / `BLUD_MODEL` / `BLUD_MODEL_API_KEY` | Single-model endpoint. |
| `BLUD_MODEL_CHAIN` | Failover chain: `baseUrl\|model\|apiKeyEnv\|tpm` entries, comma-separated. |
| `GEMINI_API_KEY` | Optional; activates the chain's Gemini entry. |
| `BLUD_MAX_CONTEXT_TOKENS` | Per-request context budget, schemas counted (live: 5500). |
| `BLUD_MODEL_MAX_TOKENS` | Max reply tokens (live: 1000). |
| `BLUD_INPUT_TOKENS_PER_MINUTE` | Single-model pacing cap; ignored when a chain is set. |
| `BLUD_SMTP_HOST/PORT/USER/PASS/FROM` | Outgoing mail: sign-up/reset codes, scheduled results. |
| `BLUD_SUPABASE_URL` / `BLUD_SUPABASE_JWT_SECRET` | Google sign-in; URL defaults to the built-in project, secret only for legacy HS256. |
| `GITHUB_CLIENT_ID` | GitHub device-flow connection (OAuth app). |
| `BLUD_BACKUP_GITHUB_REPO/TOKEN/KEY` | Encrypted snapshot backup (DBs + workspace files) to a private repo (all three or none). |
| `BLUD_DATA_DIR` / `BLUD_WORKSPACE_DIR` | SQLite databases / agent workspace. |
| `BLUD_CHANNEL_ALLOWLIST` | Per-channel sender allowlists, e.g. `slack:U123;whatsapp:+1555…`. |
| `BLUD_HEARTBEAT_MINUTES` | Proactive due-item check-ins (push + email); 0/unset = off, live: 360. |
| `BLUD_PUSH_SUBJECT` | Web-push VAPID subject; defaults to the SMTP from-address. |
| `BLUD_EXEC_NETWORK=1` | Let jailed `exec` use the network (default off). |
| `BLUD_TZ` | IANA timezone cron expressions are evaluated in. |
| `BLUD_BROWSER_CHAIN` | Remote-browser CDP failover chain: `name\|wss://endpoint\|TOKEN_ENV[\|tokenParam]` entries; unset-token entries skipped. |
| `BROWSERLESS_TOKEN` / `KERNEL_TOKEN` / `CLOUDFLARE_API_TOKEN` / `HYPERBROWSER_API_KEY` / `STEEL_API_KEY` | Free-lane browser tokens named by the chain (quotas in `.env.example`). |
| `BLUD_CHROMIUM_PATH` | Local Chromium binary on bigger hosts (Oracle compose: `/usr/bin/chromium`); unset on Render free. |
| `BLUD_BROWSER_IDLE_MS` / `BLUD_BROWSER_MAX_SESSIONS` | Browser session idle timeout / concurrency cap (defaults 300000 / 4). |
| `BLUD_MEMORY_SOFT_LIMIT_MB` | Refuse dev-server/browser starts past this RSS in MiB (default 420; 0 disables; Oracle: 6144). |
| `BLUD_LOG_FORMAT=json` | Structured logs. |

## Support and releases

blud is pre-release (version 0.0.0, no tagged releases yet); the web
deployment above is the current build. Questions and bug reports go
through the [GitHub repository](https://github.com/vectolith/blud) —
check `CHANGELOG.md` for what changed and `docs/RELEASING.md` for
how releases will be cut.

## License

[MIT](./LICENSE) © 2026 vectolith
