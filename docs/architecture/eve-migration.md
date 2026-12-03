# Eve migration

Blud must run on its own agent stack. This is the working plan and an honest
status of what exists today.

Regenerate the numbers below with:

    node scripts/report-eve-usage.mjs

That writes docs/architecture/eve-usage.json and prints the same table.

## Inventory (eve 1.0.0-rc.1)

153 import statements in 107 files across 21 module entry points.

| module                   | imports | files | distinct symbols |
| ------------------------ | ------- | ----- | ---------------- |
| eve/tools                | 38      | 36    | 17               |
| eve/events               | 21      | 21    | 26               |
| eve/evals                | 15      | 15    | 7                |
| eve/hooks                | 12      | 11    | 3                |
| eve/evals/expect         | 10      | 10    | 3                |
| eve                      | 8       | 8     | 5                |
| eve/client               | 8       | 8     | 4                |
| eve/channels             | 7       | 7     | 8                |
| eve/memory               | 6       | 6     | 8                |
| eve/context              | 6       | 6     | 3                |
| eve/instructions         | 5       | 5     | 3                |
| eve/schedules            | 3       | 3     | 3                |
| eve/channels/eve         | 2       | 2     | 2                |
| eve/channels/auth        | 2       | 2     | 5                |
| eve/instrumentation/otel | 2       | 2     | 2                |
| eve/connections          | 2       | 2     | 4                |
| eve/sessions             | 2       | 2     | 3                |
| eve/memory/file          | 1       | 1     | 1                |
| eve/tools/web_search     | 1       | 1     | 1                |
| eve/evals/reporters      | 1       | 1     | 1                |
| eve/next                 | 1       | 1     | 1                |

The per-symbol detail lives in eve-usage.json.

## Why this is a migration, not a dependency bump

\`@vercel/connect\` and \`@vercel/oidc\` are not independent of eve. Connect issues
the token handles eve hands to tools through ToolContext, and OIDC is what eve's
channel validates on /internal/scheduled-run. They leave when eve leaves.

## Order of work

1. Engine (in progress) - authoring primitives, manifest loader, model client,
   turn loop.
2. Tools and hooks cut over to \`@agent-core\` once the engine can execute a real
   turn against the real agent tree.
3. Channels and HTTP routes (\`eve/channels\`, \`eve/channels/eve\`,
   \`eve/channels/auth\`, \`eve/next\`).
4. Sessions, events and the client stream (\`eve/sessions\`, \`eve/events\`,
   \`eve/client\`).
5. Memory providers (\`eve/memory\`, \`eve/memory/file\`).
6. Schedules (\`eve/schedules\`).
7. Evals (\`eve/evals\`, \`eve/evals/expect\`, \`eve/evals/reporters\`).
8. Remove \`eve\`, \`@vercel/connect\`, \`@vercel/oidc\` from package.json and delete
   this document's "still on eve" notes.

## What agent-core does today

\`agent-core/\` is in-repo and has no eve import.

| file           | responsibility                                                                                                                                              |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| types.ts       | Runtime types: Principal, SessionContext, ChannelRef, ToolDefinition, HookDefinition, InstructionDefinition, StateDefinition, AgentDefinition, RuntimeEvent |
| define.ts      | defineAgent, defineDynamic, defineInstructions, defineState, defineTool, defineHook, toolOutput, createStateStore                                           |
| manifest.ts    | Loads an agent tree (agent.ts, instructions/, tools/, hooks/) with lexical instruction order and file-name tool naming                                      |
| model.ts       | OpenAI-compatible chat client (gateway, student seats, local vLLM/Ollama)                                                                                   |
| json-schema.ts | zod input schemas to model tool specs                                                                                                                       |
| engine.ts      | One turn: resolved instructions, model call, tool loop, hook dispatch, event emission                                                                       |
| tests/         | Fixture tree plus manifest and turn tests against a real local HTTP model                                                                                   |

Verified with:

    npx vitest run agent-core
    npx tsc --noEmit -p tsconfig.json

## What is still on eve

Everything. \`agent/agent.ts\` still imports \`defineAgent\` from "eve", the Next.js
app still mounts eve's channel handler, and no production path imports
\`@agent-core\` yet. agent-core runs in tests only until step 2 lands, so nothing
in production behaviour has changed.
