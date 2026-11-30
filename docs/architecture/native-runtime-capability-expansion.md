# BLUD Native Runtime: Capability Expansion

This document defines the implementation sequence for replacing framework-owned agent lifecycle and execution with BLUD-owned systems. It builds on `native-blud-runtime` (task contracts, lease-fenced worker, retry and cancellation primitives) and does not treat that foundation as complete.

## Ownership rule

BLUD owns runtime orchestration, sessions and turn state, memory access, tool registry/dispatch, policy and approvals, model routing, durable tasks, scheduling, channels, delegation, observability and evaluation. External providers are adapters behind BLUD interfaces. Neither Vercel nor Eve may be a required runtime, deployment, build, authentication, storage or orchestration dependency.

## Capability contract security invariants

The contract surface in `runtime/capability-contracts.ts` uses `workspaceId` and `principalId` as the canonical scope pair; adapters must map authenticated identity inputs to this pair explicitly rather than silently mixing `tenantId`, `userId`, and `createdByUserId`.

- Event subscriptions are scope-bound. Delivery must be limited to the matching workspace and principal, and further narrowed to a session when the subscriber scope contains `sessionId`. Unsubscription must stop future delivery and be idempotent.
- Checkpoint reads are scope-bound by both scope and task ID; task IDs alone are not an authorization boundary.
- Approval decisions must be an atomic transition from pending to approved/rejected, enforce actor authorization and expiry in the same operation, persist the decision actor/time, and reject replay or stale decisions. The decision result distinguishes a successful transition from missing/unauthorized, expired, and already-decided requests; implementations may map unauthorized requests to `not-found` to avoid leaking existence.
- Capability registration is explicitly either scoped or trusted-global (`scope: null`). Resolve/list operations require authenticated scope and must filter registrations accordingly. Visibility or a descriptor's required-permission metadata is not an authorization grant; the invocation policy must still enforce permissions.
- These interfaces are contracts only. No implementation, isolation, replay protection, or security control is considered complete until adapters and negative/atomicity tests prove it.

## Capability domains

- **Ingress and channels:** channel adapters normalize inbound identity, content, attachments and delivery receipts into BLUD events; outbound delivery uses a common interface and retry journal.
- **Identity and tenant resolution:** resolve tenant, user, channel identity, session and policy before dispatch; deny ambiguous or unbound identities. Keep all state and credentials tenant-scoped.
- **Session and turn engine:** durable session lifecycle, message sequencing, turn transitions, streaming events, interruption, idempotency and resume.
- **Orchestration:** agentic planning loop and deterministic workflow engine; combine deterministic steps with agent steps and verification.
- **Model routing:** capability-based routing, adapter contracts, timeout and retry policy, fallback, provider health, privacy/tenant restrictions and telemetry.
- **Tool registry and dispatch:** typed tool contracts, validation, scoped authorization, audit records, bounded execution and explicit side-effect policies.
- **Durable execution:** PostgreSQL-backed queue and leases, heartbeat/fencing, retry, cancellation, checkpoint/resume, worker supervision and dead-letter handling.
- **Scheduling:** persistent schedules, cron/interval/event triggers, idempotent run creation, misfire policy, timezone support, run history and pause/resume.
- **Approvals:** durable pending requests, policy evaluation, channel delivery, expiry, replay-safe decisions and resume from checkpoint.
- **Memory:** workspace/user/session scopes, typed memory records, provenance, retrieval policies, write authorization, retention and deletion.
- **Delegation:** subagent task envelopes, capability restrictions, explicit context projection, result validation and lineage.
- **Integrations:** MCP, OpenAPI, webhook and native adapters; credential vault, connection health and revocation.
- **Sandbox:** isolated code/browser execution adapters with CPU, memory, time, filesystem and network constraints.
- **Observability:** task/session/turn correlation, structured logs, metrics, traces, audit events and operator health.
- **Evaluation:** deterministic tests, behavior suites, integration tests, regression datasets, score/report persistence and release gates.

## Implementation sequence and gates

1. **Runtime persistence and integration:** PostgreSQL task store, migrations, lease fencing, queue recovery and runtime integration with application entry points. Gate: integration tests for claim/heartbeat/recovery/cancellation/idempotency.
2. **Session/turn engine:** persist session lifecycle, turn/message/event transitions and streaming. Gate: ordering, replay and interruption tests.
3. **Tool and policy engine:** registry, dispatch, permission evaluation and action audit. Gate: tenant isolation, authorization denial and replay tests.
4. **Model adapters and router:** adapters and configurable routing/fallback. Gate: provider failure, timeout and privacy-policy tests.
5. **Workflow/scheduler:** deterministic workflow contracts, schedule persistence, worker dispatch and run history. Gate: restart, misfire, timezone and duplicate-trigger tests.
6. **Approval and checkpoint resume:** durable human approvals and execution pause/resume. Gate: approval expiry, rejected actions, restart and replay tests.
7. **Memory and delegation:** scoped memory interface and subagent envelope/lineage. Gate: isolation, consent, provenance and bounded delegation tests.
8. **Channels and delivery:** adapter migration and delivery journal. Gate: webhook verification, idempotent delivery and channel contract tests.
9. **Integrations and sandbox:** adapter registry and constrained workers. Gate: credential scoping, sandbox escape-resistant boundary validation and resource limit tests.
10. **Observability and evals:** traces, metrics, audits and evaluation pipeline. Gate: complete correlation and CI regression checks.
11. **Dependency/platform removal:** remove Eve/Vercel/Kernel framework coupling, packages, patches, scripts, config, lockfile, docs and deployment assumptions. Gate: exhaustive source/config/lockfile audit and clean non-Vercel build/runtime smoke tests.

## Production acceptance

Do not claim native-runtime independence until the application uses BLUD-owned lifecycle and execution throughout, production PostgreSQL persistence is wired, task recovery is tested, channel/tool/model/schedule/approval paths are migrated, external dependencies are optional adapters, and clean-install/build/check/security/smoke tests pass at the exact PR head. A capability document or interface alone does not satisfy these gates.
