# Native orchestration groundwork

This slice removes Eve's context type dependency from the agent-mode resolver and introduces a provider-neutral native model-routing contract.

- Agent mode resolution uses a structural context (interactive, scheduled worker, scheduled report).
- Instruction selection returns plain text rather than Eve's instruction wrapper.
- Native model routing requires an authenticated identity, validates scope, and enforces a scheduled-run lease check before resolving the workspace-selected model.
- Routing dependencies are injected; this module has no Eve or provider SDK dependency.

This is groundwork only. The existing agent definition still uses Eve orchestration and must be migrated in a subsequent slice.
