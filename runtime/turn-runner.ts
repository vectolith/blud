import type { NativeContextItem, NativeContextResult } from "./context-builder";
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

function abortIfNeeded(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason ?? new Error("Turn aborted.");
}

function characterCount(items: readonly NativeContextItem[]): number {
  return items.reduce((total, item) => total + item.content.length, 0);
}

export async function runNativeTurn(
  context: NativeContextResult,
  dependencies: NativeTurnRunnerDependencies,
  signal?: AbortSignal
): Promise<{ text?: string; toolResults: unknown[]; steps: number }> {
  const maxSteps = dependencies.maxSteps ?? 8;
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1) {
    throw new Error("maxSteps must be a positive integer.");
  }
  const items = [...context.items];
  const results: unknown[] = [];
  for (let step = 0; step < maxSteps; step += 1) {
    abortIfNeeded(signal);
    const currentContext = {
      ...context,
      items,
      characters: characterCount(items),
    };
    // Each step must see the previous step's tool output, so calls are strictly sequential.
    // oxlint-disable-next-line no-await-in-loop
    const response = await dependencies.model(currentContext, signal);
    const calls = response.toolCalls ?? [];
    if (calls.length === 0)
      return { text: response.text, toolResults: results, steps: step + 1 };
    for (let index = 0; index < calls.length; index += 1) {
      abortIfNeeded(signal);
      const call = calls[index];
      if (!call) continue;
      // Tool calls stay sequential for the same reason as the model call above.
      // oxlint-disable-next-line no-await-in-loop
      const result = await dependencies.tools.invoke({
        name: call.name,
        input: call.input,
        context: { ...dependencies.toolContext, signal },
      });
      results.push(result);
      const item: NativeContextItem = {
        id: "tool-" + String(step) + "-" + String(index),
        role: "tool",
        source: call.name,
        content: JSON.stringify(result),
        timestamp: Date.now(),
      };
      items.push(item);
    }
  }
  throw new Error(
    "Native turn exceeded the " + String(maxSteps) + "-step limit."
  );
}
