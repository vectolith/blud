# Migration: what this rebuild dropped

Generated from the previous tree (`ca8914f`). Nothing here was ported; the replacements live in `packages/`.

## Removed dependencies

| Dependency | Kind | Replaced by |
|---|---|---|
| `eve` | runtime framework | `@blud/core` loop, `@blud/skills`, `@blud/computer` |
| `evlog` | eve logging | console + event hooks in `@blud/core` |
| `@vercel/blob` | object storage | filesystem adapter in `@blud/computer` |
| `next`, `@next/env`, `@t3-oss/env-nextjs` | app framework | none - the surface moved out of the runtime |
| `@trpc/*`, `better-auth`, `drizzle-orm`, `pg` | web app stack | none in this repo |

## eve module entry points removed (26)

| Module | Import sites |
|---|---|
| `eve/tools` | 36 |
| `eve/events` | 20 |
| `eve/evals` | 15 |
| `eve/hooks` | 11 |
| `eve/evals/expect` | 10 |
| `eve` | 9 |
| `eve/client` | 8 |
| `eve/context` | 8 |
| `eve/channels` | 7 |
| `eve/instructions` | 6 |
| `eve/memory` | 6 |
| `eve/connections` | 3 |
| `eve/schedules` | 3 |
| `eve/channels/eve` | 2 |
| `eve/instrumentation/otel` | 2 |
| `eve/memory/file` | 2 |
| `eve/sandbox` | 2 |
| `eve/sandbox/docker` | 2 |
| `eve/sessions` | 2 |
| `eve/channels/auth` | 1 |
| `eve/evals/reporters` | 1 |
| `eve/next` | 1 |
| `eve/react` | 1 |
| `eve/tools/ask_question` | 1 |
| `eve/tools/web_fetch` | 1 |
| `eve/tools/web_search` | 1 |

## Files that imported eve (161)

- `agent/agent.ts`
- `agent/lib/mode.ts`
- `agent/subagents/browser-agent/agent.ts`
- `tests/agent/agent.test.ts`
- `tests/agent/capabilities.test.ts`
- `tests/helpers/dynamic.ts`
- `tests/runtime/fixture/agent/agent.ts`
- `tests/runtime/fixture/agent/subagents/browser-agent/agent.ts`
- `tests/worker-input-bubbling.test.ts`
- `agent/channels/scheduled-run.ts`
- `agent/channels/sendblue.ts`
- `agent/lib/schedules/report.ts`
- `tests/agent/channels/channel-compatibility.test.ts`
- `tests/agent/channels/eve-channel-auth.test.ts`
- `tests/agent/channels/eve-message-delivery.test.ts`
- `tests/agent/channels/scheduled-run-auth.test.ts`
- `agent/channels/eve.ts`
- `evals/browser/benchmark-activity.ts`
- `evals/browser/benchmark-reporter.ts`
- `evals/browser/tests/browser-benchmark-activity.test.ts`
- `evals/browser/tests/worker-events.test.ts`
- `evals/browser/worker-events.ts`
- `tests/runtime/fixture/evals/workflow.eval.ts`
- `agent/lib/link-auth.ts`
- `agent/lib/principal-scope.ts`
- `tests/integration/link.test.ts`
- `agent/lib/schedules/identity.ts`
- `agent/lib/schedules/report-lifecycle.ts`
- `agent/lib/sendblue/identity.ts`
- `agent/memory/personal_info.ts`
- `agent/subagents/browser-agent/lib/access.ts`
- `agent/subagents/browser-agent/lib/semantic-loop.ts`
- `agent/tools/messaging.ts`
- `evals/agent/browser-agent.eval.ts`
- `evals/agent/conversation.eval.ts`
- `evals/agent/memory.eval.ts`
- `evals/agent/personal-info.eval.ts`
- `evals/agent/routing.eval.ts`
- `evals/agent/safety.eval.ts`
- `evals/agent/scheduled-lifecycle.eval.ts`
- `evals/agent/schedules.eval.ts`
- `evals/agent/shared.ts`
- `evals/agent/workstreams.eval.ts`
- `evals/browser/browser.eval.ts`
- `evals/evals.config.ts`
- `tests/runtime/fixture/evals/evals.config.ts`
- `agent/hooks/evlog.ts`
- `agent/hooks/scheduled-run-completion.ts`
- `agent/instrumentation/evlog.ts`
- `agent/lib/content-text.ts`
- `agent/lib/settled-tool-result.ts`
- `agent/subagents/browser-agent/lib/trace/timeline.ts`
- `app/chat/chat.tsx`
- `db/tests/scheduled-agent-jobs.test.ts`
- `tests/agent/hooks/evlog.test.ts`
- `tests/agent/hooks/scheduled-run-completion.test.ts`
- `tests/agent/hooks/scheduled-run-lifecycle.test.ts`
- `tests/agent/hooks/session-owner.test.ts`
- `tests/agent/subagents/browser-agent/hooks/browser-trace-telemetry.test.ts`
- `tests/helpers/hook-context.ts`
- `tests/helpers/session-view.ts`
- `agent/hooks/session-owner.ts`
- `agent/subagents/browser-agent/hooks/session-owner.ts`
- `agent/subagents/browser-agent/hooks/trace-telemetry.ts`
- `agent/instructions/10-execution-safety.ts`
- `agent/instructions/20-role.ts`
- `agent/instructions/25-worker-coordination.ts`
- `agent/instructions/30-message-style.ts`
- `tests/agent/instructions.test.ts`
- `agent/instrumentation/otel.ts`
- `agent/lib/profile-memory.ts`
- `agent/lib/tests/profile-memory.test.ts`
- `agent/memory/profile.ts`
- `agent/memory/workstreams.ts`
- `tests/agent/workstreams.test.ts`
- `tests/agent/profile-memory-adapter.test.ts`
- `next.config.ts`
- `agent/sandbox/sandbox.ts`
- `agent/subagents/browser-agent/sandbox/sandbox.ts`
- `agent/schedules/dynamic.ts`
- `tests/agent/schedules/dynamic.test.ts`
- `agent/lib/google-workspace/calendar.ts`
- `agent/lib/google-workspace/client.ts`
- `agent/lib/google-workspace/contacts.ts`
- `agent/lib/google-workspace/gmail.ts`
- `agent/lib/google-workspace/tests/google-workspace-generated-clients.test.ts`
- `agent/lib/schedules/tools.ts`
- `agent/subagents/browser-agent/tools/bash.ts`
- `agent/subagents/browser-agent/tools/capture_browser_image.ts`
- `agent/subagents/browser-agent/tools/computer_action.ts`
- `agent/subagents/browser-agent/tools/fill_from_link.ts`
- `agent/subagents/browser-agent/tools/fill_from_vault.ts`
- `agent/subagents/browser-agent/tools/list_vault.ts`
- `agent/subagents/browser-agent/tools/manage_browsers.ts`
- `agent/subagents/browser-agent/tools/personal_info.ts`
- `agent/subagents/browser-agent/tools/read_file.ts`
- `agent/subagents/browser-agent/tools/semantic_browser.ts`
- `agent/subagents/browser-agent/tools/web_fetch.ts`
- `agent/subagents/browser-agent/tools/web_search.ts`
- `agent/subagents/browser-agent/tools/write_file.ts`
- `agent/tools/calendar.ts`
- `agent/tools/contacts.ts`
- `agent/tools/gmail.ts`
- `agent/tools/run_browser.ts`
- `agent/tools/schedules.ts`
- `agent/tools/vault.ts`
- `tests/agent/tools/run-browser.test.ts`
- `tests/agent/tools/schedules.test.ts`
- `tests/agent/tools/share-contact.test.ts`
- `tests/helpers/tool-context.ts`
- `tests/runtime/fixture/agent/subagents/browser-agent/tools/wait_for_cancellation.ts`
- `agent/tools/ask_question.ts`
- `agent/tools/web_fetch.ts`
- `agent/tools/web_search.ts`

## Vercel surface removed

- `@vercel/blob` imported by `scripts/browser-images/migrate.ts`, `scripts/profile-memory/migrate.ts`
- Environment variables no longer read: `VERCEL_BRANCH_URL`, `VERCEL_ENV`, `VERCEL_PROJECT_PRODUCTION_URL`, `VERCEL_URL`
- `vercel.json`, every `app/api/**/route.ts` handler (that layer was both webhook receiver and RPC), `app/(workspace)`, `app/chat`, `app/vault`, `app/sign-in`, `proxy.ts`, `next.config.ts`, `turbo.json`, `knip.config.ts`

## Files that referenced Vercel (23)

- `AGENTS.md`
- `README.md`
- `db/README.md`
- `db/tests/profile-memory.test.ts`
- `db/tests/services.test.ts`
- `docs/architecture/consumer-platform-migration.md`
- `docs/architecture/integrations-and-channels.md`
- `docs/architecture/issue-36-native-platform-gap-map.md`
- `docs/deployment/GO-LIVE.md`
- `knip.config.ts`
- `package.json`
- `scripts/blob-credentials.ts`
- `scripts/browser-images/migrate.ts`
- `scripts/profile-memory/migrate.test.ts`
- `scripts/profile-memory/migrate.ts`
- `scripts/run-browser-ab.ts`
- `shared/environment/env.ts`
- `shared/environment/environment.test.ts`
- `shared/environment/origin.test.ts`
- `taze.config.ts`
- `tests/agent/schedules/request.test.ts`
- `tests/turbo-config.test.ts`
- `turbo.json`

## Carried over by hand

- `packages/transports/src/slack/env.ts`
- `packages/transports/src/slack/signature.ts`
- `packages/transports/src/slack/identity.ts`
- `packages/transports/src/slack-events.ts`
- `packages/transports/src/slack-socket.ts`
- `packages/runtime/instructions/`
- `skills/`

## Not carried over (a decision is needed)

- `db/` - Postgres schema and 22 migrations. The runtime is stateless today; sessions live in an in-memory store in `@blud/core`. Port the schema when sessions must survive a restart.
- `agent/subagents/browser-agent` - 38 files, kernel browser driver, written against eve tool and hook interfaces.
- `evals/browser` - benchmark harness built on `eve eval`.
- `integrations/` - Google and GitHub OAuth, credential encryption.
