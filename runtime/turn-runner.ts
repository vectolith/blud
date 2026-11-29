import type { NativeContextResult, NativeContextItem } from "./context-builder";
import type { NativeToolRegistry } from "./tool-registry";
export interface NativeTurnResponse {
  readonly text?: string;
  readonly toolCalls?: readonly { name: string; input: unknown }[];
}
export interface NativeTurnRunnerDependencies {
  readonly model: (
    context: NativeContextResult,
    signal?: AbortSignal
  ) => Promise<NativeTurnResponse>;
  readonly tools: NativeToolRegistry;
  readonly toolContext: {
    userId: string;
    workspaceId: string;
    sessionId: string;
  };
  readonly maxSteps?: number;
}
export async function runNativeTurn(
  context: NativeContextResult,
  dependencies: NativeTurnRunnerDependencies,
  signal?: AbortSignal
) {
  const maxSteps = dependencies.maxSteps ?? 8;
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1)
    throw new Error("maxSteps must be a positive integer.");
  const items = [...context.items];
  const results: unknown[] = [];
  for (let step = 0; step < maxSteps; step++) {
    if (signal?.aborted) throw signal.reason ?? new Error("Turn aborted.");
    const currentContext = {
      ...context,
      items,
      characters: items.reduce((n, i) => n + i.content.length, 0),
    };
    const response = await dependencies.model(currentContext, signal);
    const calls = response.toolCalls ?? [];
    if (!calls.length)
      return { text: response.text, toolResults: results, steps: step + 1 };
    for (let index = 0; index < calls.length; index++) {
      if (signal?.aborted) throw signal.reason ?? new Error("Turn aborted.");
      const call = calls[index];
      const result = await dependencies.tools.invoke({
        name: call.name,
        input: call.input,
        context: { ...dependencies.toolContext, signal },
      });
      results.push(result);
      const item: NativeContextItem = {
        id: `tool-${step}-${index}`,
        role: "tool",
        source: call.name,
        content:
          typeof result === "string"
            ? result
            : (JSON.stringify(result) ?? "null"),
        timestamp: Date.now(),
      };
      items.push(item);
    }
  }
  throw new Error(`Native turn exceeded the ${maxSteps}-step limit.`);
}
