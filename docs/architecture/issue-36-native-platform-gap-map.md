# Issue #36 — BLUD native production platform gap map

This is an evidence-based initial gap map, derived from repository files and PR descriptions inspected through GitHub. It is not an implementation-completion claim.

## Existing groundwork

- PR #31 introduces runtime task/lease/store/executor contracts, a worker lifecycle, and tests. Its PR description and runtime README explicitly state that application integration, production persistence, channels, scheduling, tools/hooks and subagents remain unfinished.
- PR #35 introduces framework-independent capability contracts for scope, events, checkpoints, approvals and a registry; it is a contracts slice, not adapters or production wiring.
- PR #28 documents an additional runtime foundation and acceptance gates. It overlaps with the ongoing foundation; avoid duplicate implementation.
- PR #27 describes a Vercel-removal slice with storage and scheduler-auth replacements, but states that `@vercel/connect` remains. It also reports that local validation was not completed.
- PR #16 tracks broader standalone-hosting migration gates.
- Main's package manifest, inspected at the audit checkpoint, still included Eve, Vercel Blob/Connect/OIDC and Kernel browser packages, as well as Eve-oriented development, build, deployment and evaluation scripts.

## Gap map

- **Native runtime:** runtime contracts, worker and lifecycle tests exist; application integration, production persistence and native execution path remain.
- **Durable task execution:** task and lease contracts and PostgreSQL task/event/outbox migration groundwork exist; recovery/replay verification, application wiring, crash/retry/cancel/idempotency gates remain.
- **Sessions and turns:** native session/turn/message/event files and migrations exist; end-to-end app wiring, interruption/replay and exact-head tests remain.
- **Tool execution and policy:** registry and access groundwork exists; native tool dispatch, policy checks, auditable side effects and integration remain.
- **Model routing:** provider-neutral routing contracts and resolver groundwork exist; adapter integration, fallbacks, health, task routing and tests remain.
- **Workflow and scheduler:** task/schedule identity and worker groundwork exists; durable schedule lifecycle, deterministic/hybrid workflow engine, triggers and recovery remain.
- **Approvals:** typed approval contracts exist; durable storage, policies, user-facing decisions, expiration and checkpoint resume remain.
- **Memory:** existing memory features and migration target exist; runtime-owned scoping, isolation, policy, provenance and deletion integration remain.
- **Channels:** existing channels and migration targets exist; normalize identity/events/delivery across adapters onto the native runtime.
- **Multi-tenancy:** scope contracts exist; enforced isolation across resources/adapters with tests remains. A security review of PR #31 also identified that native session lifecycle APIs currently omit workspace/principal scope on get/activate/close; scoped APIs and negative tests are required.
- **Integrations and delegation:** existing subagent/integration surfaces exist; native adapter boundary, delegation envelopes, constraints and lineage remain.
- **Identity and sandboxing:** existing auth/browser/tool paths exist; native authorization and isolated execution boundaries remain.
- **Observability and evaluation:** existing telemetry/eval infrastructure and migration targets exist; unified task correlation, native eval gates and deployment-neutral validation remain.
- **Vercel/Eve removal:** migration PRs and audit documentation exist; complete consumers migration, dependency/config/lockfile/script cleanup and verification remain.

## Execution order

1. Consolidate and reconcile the existing runtime PR stack. Avoid duplicate implementation.
2. Integrate runtime persistence and worker lifecycle with application execution.
3. Complete session/turn/event handling and tool/policy integration, including session authorization scope.
4. Integrate model routing and provider adapters.
5. Complete workflows, durable schedules and approval/resume.
6. Integrate tenant-scoped memory and delegation.
7. Migrate channels and delivery/retry journaling.
8. Complete identity, integration and sandbox boundaries.
9. Consolidate observability/evaluation and release gates.
10. Remove required Eve/Vercel/Kernel coupling and prove a self-hosted path.

## Verification

- PR #37 documentation-only gap-map change was merged after both Node 24 and Node 26 CI matrices passed: lint, typecheck, Vitest, formatting, Knip and production build.
- Runtime behavior itself has not been executed or validated in a local checkout from this session.
- No production runtime acceptance criterion is complete; remaining criteria require code integration and evidence.
