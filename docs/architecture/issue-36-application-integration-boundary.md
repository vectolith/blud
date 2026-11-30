# Issue #36 — Application Integration Boundary

This document defines the next integration slice for the native runtime. It is not evidence that integration has been implemented.

## Ownership

- Application composition owns construction and lifecycle of the native worker.
- Runtime task store owns lease acquisition, heartbeat, terminal transitions, retry scheduling and cancellation persistence.
- The executor validates task/session/workspace/principal scope before invoking an agent-turn handler.
- Agent-turn handler owns model selection, prompt/context construction, tool-loop orchestration and message persistence through explicitly scoped adapters.
- Channel handlers enqueue durable tasks; they must not run agent turns inline in request handlers.
- Worker shutdown stops claims, drains the active execution, and closes application resources only after the worker settles.

## Startup and shutdown

1. Validate required configuration and database connectivity before starting workers.
2. Construct database adapters, scoped session/turn stores, executor and worker options once per application process.
3. Use a process-unique worker ID and configured lease/poll intervals.
4. Start worker loop only after composition succeeds.
5. On SIGTERM/SIGINT, abort the worker loop's claim/idle signal; allow a currently executing task to settle, then close database and transport resources.
6. Avoid starting duplicate workers in serverless request lifecycles; worker deployment must be a separately controlled long-lived process or supported process role.

## Durable task contract

Agent-turn task input must include kind, sessionId, workspaceId, principalId and message. Validate all fields at the boundary. Reject mismatched task/session scope. Never infer principal from an untrusted payload without checking it against authenticated or persisted session ownership.

## Failure handling

- Retry transient provider/database errors only while the lease is valid.
- Persist terminal/retry state using lease-token conditional updates.
- Treat lease loss as a signal to stop writes; never commit completion without a valid lease.
- Ensure shutdown and abort semantics do not turn successful-but-uncommitted work into falsely completed tasks.
- Use idempotency keys for external side effects and delivery.

## Verification gates

- Typecheck, lint, full unit suite and database integration suite.
- Verify claim contention, expired lease recovery, heartbeat failure, cancellation, retry exhaustion, shutdown while idle, shutdown while executing.
- Verify session/workspace/principal isolation and rejection of closed sessions.
- Verify application starts worker only in the intended process role and does not spawn workers from web request handlers.
- Audit dependencies and source for Eve/Vercel references and prove the self-hosted path.
