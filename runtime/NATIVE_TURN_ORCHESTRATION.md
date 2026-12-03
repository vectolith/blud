# Native turn orchestration

This adapter-neutral loop persists user, assistant, and tool messages through an injected store; asks a provider-neutral model adapter for the next turn; dispatches tool calls through the native registry; serializes tool outcomes (including failures) as tool messages; and enforces scope, cancellation, and a configurable tool-round ceiling.

It deliberately does not implement provider-specific prompting, streaming, token-budget/context compaction, message transactions, or application persistence. The injected store must ensure workspace-scoped reads/writes. Tool side effects are not automatically idempotent; providers/adapters should use tool-call IDs for deduplication before enabling retried external operations. Integration into BLUD's actual session/channel remains a separate step.
