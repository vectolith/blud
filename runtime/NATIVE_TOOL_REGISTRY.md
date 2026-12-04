# Native tool registry

The framework-independent registry accepts typed tool adapters, input parsers, context-aware authorization and execution handlers. It rejects duplicate or malformed names, requires a scoped invocation context, checks cancellation, parses inputs before authorization and prevents execution when authorization fails.

The registry is a foundational primitive and is not yet wired to the application tool catalog or Eve tool wrappers. Integrating those adapters and validating their permissions remains necessary before removing Eve.
