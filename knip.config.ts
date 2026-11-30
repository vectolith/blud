import type { KnipConfig } from "knip";

export default {
  entry: [
    "runtime/**/*.test.ts",
    "runtime/agent-executor.ts",
    "runtime/enqueue-agent-turn.ts",
    "runtime/postgres-agent-turn.ts",
    "runtime/turn-dispatch.ts",
    "runtime/turn-runner.ts",
    "runtime/worker.ts",
    "runtime/loop.ts",
    "runtime/context-window.ts",
    "runtime/context-builder.ts",
    "runtime/lifecycle.ts",
    "runtime/model-routing.ts",
    "runtime/turn-orchestrator.ts",
    "runtime/types.ts",
    "agent/lib/schedules/identity.ts",
    "db/services/cancel-native-task.ts",
    "db/services/runtime-event-outbox.ts",
    "runtime/postgres-session-lifecycle.ts",
    "agent/channels/**/*.ts",
    "agent/hooks/**/*.ts",
    "agent/instructions/**/*.ts",
    "agent/instrumentation/**/*.ts",
    "agent/memory/**/*.ts",
    "agent/subagents/**/*.ts",
    "agent/schedules/**/*.ts",
    "agent/tools/**/*.ts",
    "db/drizzle.config.ts",
    // Drizzle consumes every table and relation exported by this schema barrel.
    "db/schema/index.ts",
    "evals/**/*.eval.ts",
    "evals/evals.config.ts",
    "taze.config.ts",
    "tests/runtime/fixture/agent/**/*.ts",
    "tests/runtime/fixture/evals/**/*.ts",
  ],
  ignoreDependencies: [
    // Imported through the owning Tailwind stylesheet rather than TypeScript.
    "shadcn",
    "tailwindcss",
    "use-stick-to-bottom",
    // Loaded as jsPlugins from .oxlintrc.jsonc rather than TypeScript.
    "eslint-plugin-react-hooks",
    "eslint-plugin-turbo",
    "oxlint-tailwindcss",
    // Used by web/trpc/client.tsx; the headless-agent graph excludes the web UI.
    "@tanstack/react-query",
    "@trpc/client",
    "@trpc/react-query",
  ],
  ignoreIssues: {
    // Headless messaging mode retains shared web/trpc/auth/component primitives without mounting web UI pages.
    "db/services/**/*.ts": ["exports", "types"],
    "shared/**/*.ts": ["exports", "files", "types"],
    "web/**/*.{ts,tsx}": ["exports", "files", "types"],
  },
  project: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
} satisfies KnipConfig;
