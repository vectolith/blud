# Native turn orchestration

This adapter-neutral loop persists user, assistant, and tool messages through an injected store; asks a provider-neutral model adapter for the next turn; dispatches tool calls through the native registry; serializes tool outcomes (including failures) as tool messages; and enforces scope, cancellation, and a configurable tool-round ceiling.

It deliberately does not implement provider-specific prompting, streaming, token-budget/context compaction, message transactions, or application persistence. A durable agent task passes its task ID into the turn. The registry then exposes a stable `idempotencyKey` in tool context, derived from `<task-id>:<model-tool-call-id>`. Tool adapters must pass that key to downstream APIs that support idempotency and must not claim exactly-once behavior when the provider does not honor it.

This key is a provider-facing deduplication contract, not a local transaction: a process can still crash after an external side effect succeeds but before the tool result is persisted. Non-idempotent external operations therefore remain unsafe to retry until their provider adapter implements and tests durable deduplication or reconciliation.

The injected store must ensure workspace-scoped reads/writes. The current PostgreSQL turn store does not yet make the entire turn and its side effects atomic. Integration into BLUD's actual session/channel remains a separate step.


## Retry identity and current guarantee

For a durable agent task, the orchestrator uses the task UUID as the persisted user-message UUID. PostgreSQL enforces uniqueness for user messages within the workspace/session scope, and the store ignores a duplicate insert. This prevents a worker retry from appending the same user prompt again.

This is not whole-turn exactly-once execution or full replay recovery. A retry can still regenerate assistant output, re-run model tool selection, and append additional assistant/tool messages. Tool adapters must pass the stable `<task-id>:<tool-call-id>` key to external APIs that support idempotency. Until per-task turn checkpoints and durable tool-invocation result records exist, non-idempotent side effects must not be automatically retried as though they were safe.
