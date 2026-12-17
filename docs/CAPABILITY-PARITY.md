# Capability parity: blud vs Muse

Goal (user, 2026-12-17): blud should have the same capabilities as Muse
(Meta's personal AI agent), no exceptions. This document is the honest
ledger: what blud has, what was implemented in the parity pass, what is
impossible on the current free route (Render free 512 MB, Groq free
`qwen/qwen3.8-27b`, 7,000 input tokens/minute, no payment method), and
what needs accounts/keys/infrastructure the user does not yet have.

"Parity" splits into three kinds of gap:

1. **Code gaps** — implementable now, free. Closed in this pass.
2. **Service gaps** — need third-party accounts, OAuth apps, API keys or
   paid tiers. Listed with the exact next step.
3. **Platform gaps** — Muse runs on Meta infrastructure (hosted browser
   with the user's logins, wallet payments, phone calls, proprietary
   connectors, a much larger model). No code in this repo closes these;
   the closest free approximation is noted.

## Tool budget note (why lazy tool groups)

Groq free tier caps input at 7,000 tokens/minute. All 82 tool schemas
together are several thousand tokens — offering everything every turn would leave
almost no room for conversation (this is exactly what caused the live
413 error). Tools therefore carry a `group` + `keywords`: core tools
(exec/files/http/memory/run_code/stash/recall/tool_search, ~600 schema
tokens) are always offered; grouped tools (web, weather, places,
personal, documents, github, scheduling, agents, …) load when the
user's message matches their keywords, when used recently in the
session, or when the model calls `tool_search` to activate them
mid-turn. Skill-scoped sessions (cron, channels) keep their explicit
declared set. Invoke-time enforcement is unchanged: a tool that was not
offered cannot run.

## Parity table

| Capability | Muse | blud before | blud now | Gap / feasibility |
|---|---|---|---|---|
| Chat (web) | streaming, multi-chat | streaming console, sessions | compact UI, rename/pin/archive/export/regenerate/edit+resend, full-text search (⌘K), shortcuts, slash commands, follow-ups, onboarding, offline queue | Parity-ish |
| Mobile app | native, full agent | Expo app, on-device Qwen3-1.7B only, no tools | unchanged | Server-model chat + tools in app = code gap, next |
| Model | large proprietary | Groq Qwen3.8-27B free / on-device 1.7B | failover chain: 3 Groq free models rotating (~21k in-tok/min, 300 req/day) + optional Gemini entry | Quality gap is platform/paid; free route caps context+rate, chain multiplies rate only |
| Memory | curated long-term, people/groups, search, forget | memory_save/search only | memory_list/forget, people_*, note_*, relevant-memory auto-injection, memory management UI | Keyword retrieval, no embeddings |
| Todos / goals / tracking | yes | none | todo_*, goal_*, tracking_* tools + read panels in console | Panel edits via chat |
| Subagents / parallelism | spawn child agents | none | delegate, delegate_parallel (≤4, no recursion) | Children share the chain's per-model quotas — rotation absorbs most parallel bursts |
| Scheduling / reminders | crons, one-shot, hooks | cron only, results undelivered | reminder_create, schedule_list/delete, results by email + web push | No event hooks |
| Proactive / heartbeat / feed | heartbeat, feed, nudges | none | heartbeat loop (due todos/goals, deduped, push+email, silent otherwise) | No feed; nothing runs while host sleeps |
| Web search | yes | none (http_fetch only) | web_search (DuckDuckGo HTML, free, no key) | DDG can rate-limit/block datacenter IPs; no keyed fallback yet |
| Read URL / research | browser + fetch | http_fetch raw | web_read + deep-research mode (plan, multi-search/read, parallel delegation, cited report); JS-heavy pages can go through the browser tools | web_read itself does not render JS |
| Browser automation / logged-in sites / checkout | hosted Chromium, sign-in, forms, purchases | none | 7 browser tools (`browser_open/snapshot/click/type/screenshot/eval/close`) over CDP: remote free-lane failover chain (`BLUD_BROWSER_CHAIN`) on Render free, local Chromium (`BLUD_CHROMIUM_PATH`) on bigger hosts | Fresh profile only — no user's logged-in sessions, no checkout/payment. Free lanes are quota-capped (below); local Chromium needs a host with RAM (Oracle Always Free 12 GB) |
| Code execution | shell, files | jailed exec (bubblewrap, no network), fs_*, run_code sandbox | Code mode (editor/terminal/dev-server/git) + code tools (`repo_map`, `code_search`, `symbol_search`, `file_edit`, `diagnostics`, `test_run`, `git_*`); exec network opt-in via `BLUD_EXEC_NETWORK=1` (on in the live deployment) | Render free 512 MB/sleep caps dev servers; see coding section below |
| GitHub | connector | 11 tools, device flow + PAT | unchanged (now lazy-loaded) | Parity |
| Email | Gmail read/send/search | auth codes only (Brevo SMTP) | cron results emailed; calendar_read (ICS) | Gmail/Calendar/Drive need Google OAuth app + verification — service gap |
| Calendar | Google Calendar | none | calendar_read (ICS URL/file) | Write access needs CalDAV/Google OAuth |
| Weather | yes | none | weather (Open-Meteo, free) | Parity |
| Maps / places | places search, maps, directions | none | places_search (Nominatim/OSM) | No directions/traffic/reviews; Nominatim usage policy = light use only |
| News | search/news verticals | none | news (Google News RSS) | Parity-ish |
| Translation / currency / math / time | yes | model-only | translate (MyMemory), currency_convert (Frankfurter + CoinGecko), calculate (safe evaluator), datetime (IANA tz) | Free-tier caps (MyMemory 500 chars/call) |
| Documents / spreadsheets / charts | artifacts, docs, sheets, decks | fs_write only | document/spreadsheet/chart creation + artifacts panel (md/code/html-sandboxed/csv/svg, copy/download/fullscreen) | No PDF/deck generation; artifacts are files, not live apps |
| Image generation | yes | none | image_generate (Pollinations free URL, renders in console) | Free public service: variable quality/reliability, no editing |
| Image/video understanding | vision, media library | none (text-only messages) | image attachments routed to vision-capable chain entry; budget-aware image dropping | No video understanding; vision quality = free model |
| Video generation | yes | none | none | Paid/platform |
| Voice in | dictation, voice notes, calls | none | dictation + full-screen voice mode (Web Speech loop, interrupt) | iOS Safari support varies; no voice notes/calls (paid/telephony) |
| Voice out | TTS, calls | none | console read-aloud (speechSynthesis) | Browser voices only |
| File upload / attachments | yes | none | attach/drag-drop/paste, per-account uploads, text+PDF extraction, vision routing, list/delete/download | Uploads ride snapshot v2 within its caps (20 MB total / 5 MB per file) |
| Shopping / flights / hotels / restaurants / tickets | search, compare, book, pay | none (web_search only) | web_search/web_read research only | Booking+payment = platform/paid (wallet, merchant integrations) |
| Payments / wallet | Shop Pay, Stripe Link, PayPal | none | none | **Platform/paid.** Never add without explicit user setup |
| Connectors | Gmail, Calendar, Drive, Spotify, Notion, Slack, social, … | GitHub only (+ channel adapters) | unchanged | Each is an OAuth app + review; service gap per connector |
| Channels / messaging | WhatsApp/Messenger/Slack/etc. as user | Slack, Telegram, WhatsApp, Twilio, Discord, Google Chat, Teams, Linear, iMessage (bot-style, allowlisted) | unchanged; scheduling/delegation withheld on channel turns | Acting *as the user* on personal accounts = platform/ToS gap |
| Notifications | push | none | web push (hand-rolled VAPID/RFC8291) + email for reminders/cron/heartbeat | Mobile push needs Expo/APNs; iOS web push needs installed PWA |
| Identity / persona | SOUL/IDENTITY/USER files, evolving | env identity string | per-user custom instructions + persona settings, project instructions, bounded/delimited injection | No evolving persona files |
| Sharing / collaboration | share links, side chats | training-data opt-in only | chat export md/json + native share sheet | Public share links still a code gap |
| Export / import | yes | account JSON export, delete | unchanged (+ file downloads) | Import = code gap |
| Secure vault / credentials | vault, 1Password | env secrets, connection tokens in DB | unchanged | Per-user credential vault = code gap (encryption at rest) |
| Devices / home | paired phone, home control | none | none | Needs device pairing + home integrations; platform |
| Social search | Instagram/Facebook/Threads search | none | web_search only | Proprietary connectors |
| Auth | Meta account, 2FA | email/password + Google (Supabase) | unchanged | Passkeys/2FA = code gap |
| Backup / persistence | managed | encrypted snapshots to private GitHub repo, restore-on-boot | snapshot v2 adds workspace files (capped, newest-first, restore-only-if-missing); tool data in SQLite rides along | `node_modules`/`.git`/oversized files and `data/training/shares.jsonl` not covered |
| Multi-tenancy / security | per-user | per-account isolation, channel scopes, SSRF guards, exec jail | all new tools account-scoped; download endpoint confined per account (operator cannot read account files) | — |

## Implemented in the parity pass (2026-12-17)

New tools (63 total registered, was 23; +2 full-stack builder tools in a follow-up): `tool_search`; web group
(`web_search`, `web_read`, `weather`, `places_search`, `news`,
`translate`, `currency_convert`, `calculate`, `datetime`,
`calendar_read`); personal group (`todo_add/list/update`,
`goal_add/list/update`, `tracking_add/list/update`,
`people_save/search/list`, `memory_list`, `memory_forget`,
`session_search`, `note_save/list/read`); documents/media
(`document_create`, `spreadsheet_create`, `chart_create`,
`image_generate`, `qr_code`); agents (`delegate`,
`delegate_parallel`); scheduling (`reminder_create`, `schedule_list`,
`schedule_delete`); apps group (`app_create`, `app_files` — full-stack scaffold + zip delivery, `skills/fullstack.md`). Plus: lazy tool groups in the agent loop,
`GET /v1/files/download` (authenticated, per-account confined),
cron/reminder result delivery by email, cron sessions get
web/personal/documents skills, new skill docs (`web`, `personal`,
`documents`, `agents`), parity-aware default identity, and a console
density pass (15px base, 760px content, compact header/composer,
safe-area, no iOS text inflation) with dictation, read-aloud and
markdown-image rendering.

All free, no new keys: DuckDuckGo HTML, Open-Meteo, Nominatim,
Google News RSS, MyMemory, Frankfurter, CoinGecko public, Pollinations,
qrserver. These are public free endpoints — they can rate-limit or
change; tools fail honestly instead of inventing results.

Tests: 223 → 273, `npm run check` green (typecheck, build, tests,
depcruise, console parse).

## Elevation pass (2026-12-17, vs ChatGPT/Claude/Grok/Muse apps)

Implemented: file+image upload & vision routing; artifacts panel;
chat rename/pin/archive/search/export/regenerate/edit+resend +
timestamps; projects + custom instructions/persona + memory
auto-injection + memory/todos/goals/people panels; deep-research
mode with citations; full-screen voice mode; web push (VAPID) +
heartbeat; CSV data analysis (`data_analyze`, 65 tools); polish
(shortcuts, slash commands, follow-ups, usage meter, onboarding,
offline queue, drag-drop/paste). Tool calls stay hidden by default;
no model name in the UI. Tests 298 → 320, `npm run check` green.

Partial/honest: artifacts list is whole-workspace (no per-session
index); PDF extraction is naive (unextracted PDFs say so); voice/push
depend on browser support (iOS: installed PWA for push); heartbeat
cannot run while Render sleeps; regenerate/edit assume idle chat.

## Truly impossible / paid on the current route

- **Hosted browser with logins + checkout** — the browser tools now
  exist (below), but with a fresh profile: no persistent logged-in
  sessions, no wallet, no purchases. That part still needs a
  user-run browser bridge or a platform wallet.
- **Wallet payments / booking** — regulated; needs payment provider
  onboarding and a payment method the user does not have.
- **Phone calls / voice notes as the user** — telephony is paid.
- **Proprietary connectors** (Meta social, Spotify catalog, etc.) —
  each needs its own developer app, review and often paid tiers.
- **Model quality/context** — Groq free is ~7k input tokens/min and
  100 req/day *per model*; the failover chain (3 models + optional
  Gemini) multiplies rate, not quality or context. A bigger brain
  needs a paid API or self-hosting
  (ash-prime needs ~7 GB RAM — no free host offers that).
- **Always-on proactivity** — Render free sleeps after 15 min idle;
  crons/reminders only fire while awake (overdue reminders fire once,
  late, on wake; cron minutes are skipped, not caught up).

## Next steps needing the user (accounts/keys/decisions)

1. **Google OAuth app** (Gmail/Calendar/Drive read+write): create in
   Google Cloud Console, add redirect URI; sensitive scopes need
   Google verification for public use. Free for personal use.
2. **Web push**: generate VAPID keys (free, self-hosted) — code next,
   no account needed. Mobile push needs Expo + Apple/Google creds.
3. **Vision**: pick a Groq vision model (free tier) + attachment
   upload plumbing — code next, no new account.
4. **Keyed search fallback** (Brave/Tavily free tiers) if DuckDuckGo
   blocks Render's IP — free account, API key in Render env.
5. **Oracle Always Free host** (card verification, $0): 12 GB /
   2 OCPU always-on, local Chromium, real disk, heartbeat/cron on
   time. Walkthrough: `deploy/oracle.md`. This is the single
   biggest unlock left and it is free — the blocker is only the
   card check and A1 capacity.
6. **Paid decisions only if wanted**: model API tier, telephony,
   a paid host if Oracle capacity never lands.

## Next code gaps (no accounts needed, in value order)

Mobile server-chat with tools; public share links; import; local
TF-IDF/embeddings for semantic memory; PDF export; email-send tool
(to self / allowlisted recipients via Brevo); generic webhooks;
per-session artifact index; editable artifacts.


## Coding environment (full-stack developer)

Code mode in the console: file explorer, multi-tab highlighted editor
(find/replace, dirty state, Cmd+S), jailed streaming terminal with
history/stop, dev-server start/stop/restart/logs with sandboxed
preview proxy (signed preview cookie; no WebSocket/HMR proxying —
full reload), workspace search, git clone/status/diff/commit/log and
push behind explicit confirmation (per-request token, never stored),
per-project env vars encrypted at rest and injected into
terminal/dev-server only. Agent coding tools (`code` group):
`repo_map`, `code_search`, `symbol_search`, `file_edit` (multi-file,
diff-returning), `diagnostics`, `test_run`, `git_status/diff/commit/log`
(no agent push). 82 tools registered in total (including
`tool_search`, the older `stash`, and the 7 browser tools below).
Workspace files are included in the encrypted
snapshot (v2, size-capped, newest-first, restore-only-if-missing).
Honest limits: Render free 512MB + sleep (dev servers die on sleep,
no always-on), terminal network off unless `BLUD_EXEC_NETWORK=1`
(npm install needs that opt-in), dev-server/git-clone share host
network namespace, no CPU/memory ulimits beyond timeout/output caps
plus the RSS soft limit below, clone DNS-rebinding not checked,
preview apps need relative asset paths.

## Browser + RAM pass

Browser tools (7): `browser_open`, `browser_snapshot`,
`browser_click`, `browser_type`, `browser_screenshot`,
`browser_eval`, `browser_close` — headless Chromium driven over
CDP, lazy `browser` tool group. Two backends, same tools:

- **Remote chain** (`BLUD_BROWSER_CHAIN=name|wss://endpoint|TOKEN_ENV[|tokenParam],...`,
  failover in order, unset-token entries skipped) — how Render
  free gets a browser at all, since local Chromium (200-500 MB
  RAM) does not fit in 512 MB next to the runtime. Free lanes at
  time of writing: Browserless 1,000 units/month (~8
  browser-hours, no card), Kernel $5/month credits (no card),
  Cloudflare Browser Rendering 10 min/day, Hyperbrowser 5,000
  credits one-time, Steel $30 credits one-time. Rotating lanes
  multiplies the allowance the same way the model chain does;
  when every lane is exhausted the tools fail honestly.
- **Local Chromium** (`BLUD_CHROMIUM_PATH`) on hosts with RAM:
  the Oracle Always Free deployment (`deploy/oracle.md`, 12 GB)
  builds Chromium into the image via the root Dockerfile's opt-in
  `BLUD_INSTALL_CHROMIUM=1` build arg (off by default, so the
  Render image is unchanged) and runs it locally with no lane
  quotas. Sessions are fresh-profile; idle sessions close
  (`BLUD_BROWSER_IDLE_MS`, default 5 min) and concurrency is
  capped (`BLUD_BROWSER_MAX_SESSIONS`, default 4).

RAM hardening for the 512 MB host: V8 heap capped at 384 MB in
the image; every SQLite connection (store, accounts ×2,
connections, backup reader) runs WAL with a 512 KiB page cache,
no mmap, file-backed temp store and a 1 MiB WAL cap; in-memory
caches are capped (dedupe/rate-limit 10k keys, idempotency 1k
records enforced on insert, tool-result dedupe ~256k chars/turn,
scheduler formatter LRU 32); cumulative stream deltas are
coalesced in retained event arrays and idempotency records no
longer store the response twice; uploads/attachments are
size-checked before decoding/reading (image attachments ≤2.25 MB
each, ≤4.5 MB per message); request bodies are single-buffer;
snapshot encrypt/decrypt and the operator export stream instead
of holding multiple full copies; model response accumulation is
capped. Dev-server and browser starts are refused with an honest
503 when process RSS passes `BLUD_MEMORY_SOFT_LIMIT_MB`
(default 420; 0 disables; Oracle compose sets 6144) instead of
letting the OOM killer take the whole service. Idle RSS measured
~82 MB (echo provider, heap cap on; ~86 MB after a chat turn) —
the budget is spent on turns, uploads, snapshots and
subprocesses, not on boot.
