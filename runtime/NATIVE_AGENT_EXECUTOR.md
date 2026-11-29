# Native agent executor

The durable runtime can dispatch typed agent-turn tasks through `createNativeAgentExecutor`.

The adapter:

- validates the task envelope and its identifiers;
- ensures session/workspace identifiers match the task row;
- checks persisted session ownership and state;
- activates newly-created sessions;
- passes cancellation, task ID and attempt count to the injected native turn handler.

This is an integration seam, not a replacement for the legacy agent implementation yet. The handler must be implemented using BLUD-owned orchestration and tools; the adapter intentionally does not import Eve or model-provider SDKs.
