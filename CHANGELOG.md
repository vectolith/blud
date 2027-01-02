# Changelog

All notable changes to blud. Format follows Keep a Changelog; versions
follow SemVer (see docs/RELEASING.md). One version covers the whole
repo: the packages, the web console, the runtime's `/healthz` report
and the mobile app.

## Unreleased

### Added
- Truly live browser preview: CDP screencast streaming (frames on
  every paint, seq-guarded 700ms poll, deduped fallback capture),
  LIVE badge, live overlay; premium Computer view with segmented
  Terminal / Files (live tree + preview) / Browser window.
- Further UI: home Continue recents, labeled tab bar, density and
  text-size appearance settings, higher-contrast muted text,
  reduced-transparency/contrast support, skeleton pulse.
- Chat tags (organise/filter/search), thumbs up/down reply feedback,
  conversation import (blud/ChatGPT/Claude export JSON), PWA install
  prompt, RTL-aware message bubbles.
- Mobile parity: chat tags/pin in drawer (searchable), reply
  feedback with stable message keys, import chats in Settings.
- Free no-key tools: stock_quote, crypto_price, dictionary,
  country_info, book_search, recipe_search, unit_convert,
  health_calc, finance_calc, people_delete, note_delete.

### Changed
- Major UI redesign web + mobile: one warm-neutral design system,
  compact Muse density, soft layered cards, refined landing/auth/
  home/chat/drawer/settings/connectors, bottom dock kept.
- Bandwidth diet (Render free 5 GB/month exhausted by snapshots):
  snapshot interval 5 -> 30 minutes (shutdown final snapshot
  unchanged), brotli instead of gzip in snapshot format v3 (v1/v2
  still restore), skip-unchanged fingerprint seeded from the
  restored manifest so redeploys don't re-upload identical state,
  regenerable workspace dirs (dist/build/.next/coverage/caches,
  *.log) excluded, console shell served brotli-first with 30-day
  icon caching + cache-first service-worker images, and large JSON
  API responses gzipped.

### Added
- Secret-optional OAuth for Linear, Trello, Calendly and Todoist:
  each documents a public-client PKCE route, so the connector is
  offered with the operator client ID alone and token exchange,
  refresh and revoke send no client secret (PKCE S256 mandatory).
  A configured secret is still sent exactly as before. Trello and
  Todoist apps must be registered as public clients for the
  secretless route.
- Full useful permissions for every connector: each platform now
  requests every genuinely useful read/write permission, backed by
  real tools (Gmail modify/drafts/labels, Drive upload/share,
  Calendar CRUD, YouTube playlists/comments/uploads, Spotify
  playlists/library/playback, Twitch follows/clips/chat, Slack
  channels/reactions/pins/DMs, Discord history/reactions/pins,
  Notion create/comment, GitHub notifications/gists, Instagram and
  Facebook insights/replies, Threads insights/mentions/search,
  WhatsApp templates/profile, Shopify discounts/inventory/draft
  orders, Stripe products/payment links/disputes, X likes/
  bookmarks/follows/DMs/lists, Reddit vote/save/edit/inbox, Zoom
  recordings/registrants, Airtable tables/comments, Asana projects,
  Dropbox/Box sharing, Bitbucket projects/pipelines, Cloudflare DNS
  updates/Worker uploads, and more). Destructive, money and
  external-send tools stay confirmation-gated. Existing connections
  keep their granted scopes until reconnected. Hugging Face still
  never requests inference access.
- Trello and Telegram connect with OAuth sign-in like every other
  connector: Trello via Atlassian OAuth 2.0, Telegram via Telegram
  Login (the blud bot messages you; it cannot message other chats
  through an OAuth connection). Every connector env var name is now
  listed in `.env.example` and `render.yaml`, so wiring a connector
  is registering its app and filling in two values on the host.

### Changed
- Modernized icon system across web and mobile: blud's own original
  blob-geometry glyphs (squircle corners, curved chevrons, filled
  blob-dot accents) replace the generic stroke set, with one stroke
  weight, optical sizing for small glyphs, larger live area for
  sharper rendering at 13-20px, polished active-tab states, and
  identical path data on both platforms. No emoji or text-glyph
  icons remain in UI chrome; mascot and connector brand logos are
  unchanged.

### Fixed
- Connector scope-access audit (proper read+write everywhere): Hugging
  Face collections/discussions/memberships scopes, Google Calendar
  calendar-list scope (connect verification was broken), Threads
  delete, Facebook/Instagram visitor-comments permission, Spotify and
  Airtable email scopes, GitHub workflow/org scopes (OAuth and device
  sign-in), Slack user-name scope, Discord Embed Links permission.
  Cloudflare verification now uses the accounts endpoint, which works
  for OAuth connections (the token endpoint only accepts API tokens).
  Existing connections keep their granted scopes until reconnected.
- Connector OAuth perfection pass: Calendly (PKCE + scopes), Linear
  (Bearer + comma scopes), Todoist (current endpoints + comma
  scopes), Threads (its own app id/secret), Zoom/Asana granular
  scopes, GitHub/Discord/Twitch PKCE. Discord tools are pinned to
  the server you connected. Refresh/test/disconnect are serialized
  per connection; disconnect deletes first, revokes the refresh
  token, and reports whether the provider confirmed. Transient
  refresh failures no longer mark a connection stale. Web-started
  sign-ins are bound to the initiating browser; Shopify callbacks
  are HMAC-verified; failed verifications revoke the orphaned
  grant. GitHub with only a client id routes to device sign-in
  instead of a dead Connect button, on web and mobile; mobile now
  shows stale connections as needing reconnect.

## 1.1.0 — 2026-12-27

Public-use hardening and modernization pass.

### Added
- Terms page served at `/terms.html`, linked from sign-in and
  Settings beside the privacy policy.
- Quota-aware model routing across many free lanes with instant
  failover, equal per-account daily quota slices with overflow
  routing, and honest usage reporting in Settings.
- Large attachments inline up to the context budget instead of
  truncating early.

### Changed
- Connectors are OAuth-only: one-tap sign-in, no API-key or token
  paste anywhere. Connectors without OAuth are no longer offered;
  accounts that already connected one keep it working and can still
  disconnect it. OAuth connectors appear only once the operator has
  configured them, so the catalog never shows a dead Connect button.
- Approval gating can no longer be self-approved: a model-supplied
  `confirm` is stripped, and only the user's approval decision runs
  a gated destructive or money-moving action.
- Sign-in page explains blud plainly for new visitors; social/SEO
  meta completed.

### Fixed
- Graceful shutdown no longer lets open streaming/keep-alive
  connections block the final state flush and backup snapshot.
- Backup health reports stale or failing snapshots honestly instead
  of staying green after the first success.
- GitHub connection requests time out instead of hanging.
- Toolchain PATH finds npm/npx even when they live outside the Node
  binary's directory.

### Added (earlier in this cycle)
- Muse-design backend: assistant name/mascot/proactivity/caution/
  morning-briefing settings, one persistent main chat plus side chats,
  steer/task queue with deterministic drain, approval cards for gated
  tool calls (caution dial, redacted targets, expiry), activity log,
  goals/people/memory CRUD with memory export, heartbeat proactivity
  dial with opt-in morning briefing, artifact labels/kinds and text
  editing, and deterministic Ideas from real goals/todos/tracking/
  memory/artifacts with per-account dismissal.

### Changed
- Polish pass on user-visible text: chat, scheduled-task, browser,
  terminal/dev-server, upload and GitHub-connection errors are now
  plain, actionable sentences with no provider/model/configuration
  jargon and no raw internal detail (that stays in the operator
  log); auto chat titles
  are cleaned up and cut at a word boundary; the PWA manifest colors
  match the neutral palette; README/PRIVACY refreshed for the flat
  layout, slim composer, session cookie, uploads, browser tool and
  push notifications.

## 1.0.0 — 2026-12-18

First release. blud is a personal AI assistant you open, sign in to,
and chat with — on the web (installable PWA, email/Google sign-in) or
in the phone app (on-device model, transcripts stay on the phone) —
that also acts: web research, a real headless browser, memory and
personal tracking, scheduling, documents and data, a full developer
workspace, an isolated per-account computer workspace, and optional
GitHub and chat-channel connections. It runs on a genuinely free,
no-card route (free hosting, free model lanes with instant failover,
encrypted snapshot backups), shows no model name or tool calls in the
interface, and isolates every account's chats, memory and files.

### Added
- Per-account browser serialization: concurrent turns (including
  parallel delegates) queue FIFO on their account's browser session
  instead of interleaving operations on the same page; different
  accounts still run in parallel.
- Free Android APK route for the phone app: the EAS `preview` profile
  builds an internally distributed, sideloadable APK — no app store,
  no store submission.
- Headless Chromium browser tools: open/snapshot/click/type/
  screenshot/eval/close over a remote CDP failover chain on small
  hosts, or a local Chromium on bigger ones; fresh profile, with a
  hard pause at sign-in/codes/payment.
- Code mode: a full-stack developer workspace in the console (file
  explorer, editor, jailed terminal, dev-server preview, git panel,
  per-project env vars) plus repo mapping, code/symbol search,
  multi-file edits with reviewable diffs, diagnostics and test runs.
- Model failover chain: several models share the load, routing to
  the least-used entry and failing over instantly on rate limits
  instead of waiting; optional extra entries join when their key is
  set.
- Encrypted snapshot backup v2 for ephemeral-disk hosts: databases
  plus capped workspace files, encrypted and restored on boot into
  missing files only; a snapshot that cannot be restored blocks
  further snapshots rather than overwriting the good copy.
- Operator metrics (`GET /v1/metrics`), deep readiness health
  (`GET /healthz?deep=1`), request ids (`x-request-id`) and optional
  structured JSON logging (`BLUD_LOG_FORMAT=json`).
- Automated consistent backups (`scripts/backup.sh`, SQLite
  `VACUUM INTO`, SHA-256 manifest, retention, optional encryption hook)
  and restore verification (`scripts/restore-verify.sh`).
- Docker image now includes the web console and skills and pins
  Node 26 by tag + digest; Compose binds loopback by default and
  requires an explicit model provider. (A Docker image smoke job
  is not in CI yet.)
- CI runs typecheck, build, tests, dependency-cruiser and a SQLite
  restart smoke on pushes to `main` and pull requests; the Mobile
  workflow runs on pushes touching the app/packages and on manual
  dispatch. Console/shell syntax checks run in local
  `npm run check`; a root dependency audit, a coverage gate in CI
  and a Modal pin-freshness warning are pending. Mobile release
  jobs (manual dispatch) skip green, building nothing, when their
  signing secrets are missing.

### Changed
- Modal deployment: volume commits every 10s and on shutdown, child
  supervision (container restarts instead of serving broken),
  checksum-verified llama.cpp, revision-pinned model, concurrency
  matched to model slots, asserting smoke test that creates no account.
- systemd unit runs as the unprivileged `blud` user with the start
  limit in `[Unit]`; `scripts/stack.sh` tunnel is opt-in only.
- Most GitHub Actions pinned to commit SHAs (a few remain on major
  version tags — pinning those is pending); least-privilege
  workflow permissions and job timeouts throughout.

### Security (audit batches 1–5, landed before this changelog started)
- Tenancy: sessions/memories/jobs/workspaces scoped per account;
  operator-only export/delete/channel toggles; fail-closed auth
  (empty API key authorizes no one; webhooks authenticated by adapter
  signature, not the operator key).
- Tool isolation: scrubbed exec environment, per-account workspaces
  outside the data dir, exec/`run_code` in a bubblewrap jail where
  a working `bwrap` is available (workspace-only filesystem,
  network off for `run_code` and by default for exec; unjailed /
  permission-model fallback, logged, where bubblewrap is blocked),
  SSRF and symlink defenses.
- Channel sender trust: per-sender isolated scopes, sender allowlists,
  account-linking fixes (Google pre-hijack, bound GitHub device flow,
  minimal scopes), abuse/cost rate limits.
- Channels: ack-first dispatch with dedupe, adapter repairs across
  Slack/Discord/Teams/WhatsApp/Twilio/Linear/iMessage/Sendblue.
- Core: per-session locking, crash-safe persistence, token-budget
  compaction, scheduler validation, store locking/repair.
- Account lifecycle: password reset, account deletion cascade,
  opt-in chat sharing, local-first mobile history.
