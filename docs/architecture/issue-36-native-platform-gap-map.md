# Issue #36 — BLUD native production platform gap map

This is an evidence-based initial gap map, derived from the repository files and PR descriptions inspected through GitHub. It is not an implementation-completion claim. Runtime behavior and CI were not executable in this session.

## Existing groundwork

- PR #31 introduces runtime task/lease/store/executor contracts, a worker lifecycle, and tests. Its PR description and runtime README explicitly state that application integration, production persistence, channels, scheduling, tools/hooks and subagents remain unfinished.
- PR #35 introduces framework-independent capability contracts for scope, events, checkpoints, approvals and a registry; it is a contracts slice, not adapters or production wiring.
- PR #28 documents an additional runtime foundation and acceptance gates. It overlaps with the ongoing foundation; avoid duplicate implementation.
- PR #27 describes a Vercel-removal slice with storage and scheduler-auth replacements, but states that `@vercel/connect` remains. It also reports that local validation was not completed.
- PR #16 tracks broader standalone-hosting migration gates.
- Main's package manifest, inspected at the audit checkpoint, still included Eve, Vercel Blob/Connect/OIDC and Kernel browser packages, as well as Eve-oriented development, build, deployment and evaluation scripts.

## Gap map

| Domain | Groundwork visible | Gap to close |
|---|---|---|
| Native runtime | Runtime contracts, worker and lifecycle tests | Application integration; production persistence; native execution path |
| Durable task execution | Task and lease contracts; PostgreSQL task/event/outbox migration groundwork | Recovery/replay verification, application wiring, crash/retry/cancel/idempotency gates |
| Sessions and turns | Native session/turn/message/event files and migrations | End-to-end app wiring, interruption/replay and exact-head tests |
| Tool execution and policy | Registry and access groundwork | Native tool dispatch, policy checks, auditable side effects, integration |
| Model routing | Provider-neutral routing contracts and resolver groundwork | Adapter integration, fallbacks, health, task routing and tests |
| Workflow and scheduler | Task/schedule identity and worker groundwork | Durable schedule lifecycle, deterministic/hybrid workflow engine, triggers and recovery |
| Approvals | Typed approval contracts | Durable storage, policies, user-facing decisions, expiration and checkpoint resume |
| Memory | Existing memory features and migration target | Runtime-owned scoping, isolation, policy, provenance and deletion integration |
| Channels | Existing channels and migration targets | Normalize identity/events/delivery across adapters onto native runtime |
| Multi-tenancy | Scope contracts | Enforced isolation across all resources/adapters with tests |
| Integrations and delegation | Existing subagent/integration surfaces | Native adapter boundary, delegation envelopes, constraints, lineage |
| Identity and sandboxing | Existing auth/browser/tool paths | Native authorization and isolated execution boundaries, independently deployable adapters |
| Observability and evaluation | Existing telemetry/eval infrastructure and migration targets | Unified task correlation, native eval gates and deployment-neutral validation |
| Vercel/Eve removal | Migration PRs and audit documentation | Complete consumers migration, dependency/config/lockfile/script cleanup and verification |

## Execution order

1. Consolidate and reconcile the existing runtime PR stack. Avoid duplicate or conflicting migrations.
2. Integrate runtime persistence and worker lifecycle with application execution.
3. Complete session/turn/event handling and tool/policy integration.
4. Integrate model routing and provider adapters.
5. Complete workflows, durable schedules and approval/resume.
6. Integrate tenant-scoped memory and delegation.
7. Migrate channels and delivery/retry journaling.
8. Complete identity, integration and sandbox boundaries.
9. Consolidate observability/evaluation and release gates.
10. Remove required Eve/Vercel/Kernel coupling and prove a self-hosted path.

## Verification limitations

GitHub file/PR inspection is available here, but a local repository checkout, dependency installation, test runner, type checker, lint, build, and deployment-neutral runtime smoke test are not. No code criterion will be marked complete without appropriate verification evidence. This limitation must be resolved in an executable environment before claiming acceptance.
