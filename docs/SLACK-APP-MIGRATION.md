# Repointing the live Slack app

The production Slack app still delivers events to the Vercel deployment.
Nothing in this PR can change that from code - the request URL lives in the
Slack app configuration. This document is the cutover procedure.

App: A0CMCSRM3BR (bot user @blud)

## URLs

| | Value |
|---|---|
| Old request URL | https://<vercel-production-domain>/api/slack/events |
| New request URL | https://<runtime-host>/api/slack/events |

The path is unchanged on purpose. The runtime serves both `/api/slack/events`
and `/slack/events` (and the internal `/v1/webhooks/slack`), so a cutover only
ever swaps the host, and a rollback is the same edit in reverse. Copy the exact
old value out of the Slack dashboard before you overwrite it - it is the only
copy of the current setting outside Slack.

The `/api/slack/events` route is unauthenticated by design: Slack cannot send
`BLUD_API_KEY`. It is authenticated by Slack's `v0` signature instead, verified
against `SLACK_SIGNING_SECRET`, with a five minute replay window. A bad
signature gets 401 and never reaches the agent.

## Before the cutover

1. Deploy the runtime so `https://<runtime-host>/healthz` returns 200.
2. Set `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET` on the runtime host. Keep the
   existing token and signing secret: rotating them during a host move gives you
   two variables to debug instead of one.
3. Confirm it is the right secret by posting a signed `url_verification` by hand
   (see `docs/SLACK-SOCKET.md` for the signing recipe). The runtime answers with
   the challenge and nothing else.
4. Leave the Vercel project deployed. Do not delete it in this PR.

## Cutover

1. Open https://api.slack.com/apps and select the Blud app.
2. Event Subscriptions, Request URL: paste `https://<runtime-host>/api/slack/events`.
3. Wait for the green Verified check. Slack sends `url_verification` immediately;
   the runtime echoes the challenge, so this either goes green in a second or it
   tells you the host is not reachable.
4. Save Changes.
5. Repeat the host for any other URL field that points at Vercel: Interactivity
   and Shortcuts, Slash Commands.
6. Message @blud in #blud-agent. It should answer within a few seconds.
7. Watch the runtime log. Every request line should show `POST /api/slack/events`.

## Rollback

Paste the old URL back into Request URL and Save. The Vercel deployment is still
running, so this restores the previous path completely. Keep the old deployment
for at least a day after the cutover and check it is not still receiving traffic
before deleting anything.

## Socket Mode instead

If you would rather not expose a public endpoint at all, Socket Mode removes the
request URL from the picture: set `SLACK_APP_TOKEN` on the runtime host, enable
Socket Mode on the app, and the worker connects out. Then clear the Request URL.
See `docs/SLACK-SOCKET.md`. Do not run both paths against the same app: every
event would be answered twice.