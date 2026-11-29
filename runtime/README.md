# BLUD Runtime

BLUD-owned execution and orchestration core. This runtime is framework-independent and intended to replace Eve's agent lifecycle, execution, tool and scheduling surfaces.

## Boundaries

- Durable task/session persistence is provided through an explicit store interface.
- Workers execute tasks through a typed runtime contract.
- Tool invocation is routed through a registry with caller-supplied authorization.
- Model provider, database and transport adapters remain outside the core.
- Runtime state transitions are explicit; adapters must persist transitions atomically.

This initial core defines contracts and a minimal execution lifecycle. It is not yet wired into BLUD's application, database, channel, schedule, subagent or Next.js entry points. Integration and verification remain required before Eve can be removed safely.
