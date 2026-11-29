# Native orchestration foundations

This batch adds a revision-guarded turn state coordinator, deterministic scoped context construction with a character budget, and a dispatch adapter that runs a model turn then invokes tools through the native registry.

These are primitives only. Persistence implementations, actual model provider wiring, iterative tool-call round trips, application channel integration, and test/build validation remain pending. The dispatch currently executes the tool calls returned by a model turn; it does not yet feed tool results back into another model step.
