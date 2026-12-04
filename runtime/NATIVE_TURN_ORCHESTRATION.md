# Native turn orchestration

This adapter-neutral loop persists user, assistant, and tool messages through an injected store; asks a provider-neutral model adapter for the next turn; dispatches tool calls through the native registry; serializes tool outcomes (including failures) as tool messages; and enforces scope, cancellation, and a configurable tool-round ceiling.

It deliberately does not implement provider-specific prompting, streaming, token-budget/context compaction, message transactions, or application persistence. A durable agent task passes its task ID into the turn. The registry then exposes a stable `idempotencyKey` in tool context, derived from `<task-id>:<model-tool-call-id>`. Tool adapters must pass that key to downstream APIs that support idempotency and must not claim exactly-once behavior when the provider does not honor it.

This key is a provider-facing deduplication contract, not a local transaction: a process can still crash after an external side effect succeeds but before the tool result is persisted. Non-idempotent external operations therefore remain unsafe to retry until their provider adapter implements and tests durable deduplication or reconciliation.

The injected store must ensure workspace-scoped reads/writes. The current PostgreSQL turn store does not yet make the entire turn and its side effects atomic. Integration into BLUD's actual session/channel remains a separate step.
