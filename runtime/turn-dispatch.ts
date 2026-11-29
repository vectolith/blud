import type { NativeToolRegistry } from "./tool-registry";
import type { NativeContextResult } from "./context-builder";
export interface NativeTurnDispatchRequest {
  readonly context: NativeContextResult;
  readonly toolRegistry: NativeToolRegistry;
  readonly tools: readonly { name: string; input: unknown }[];
  readonly signal?: AbortSignal;
}
export interface NativeTurnDispatchDependencies {
  readonly modelTurn: (
    context: NativeContextResult,
    signal?: AbortSignal
  ) => Promise<{
    text?: string;
    toolCalls?: readonly { name: string; input: unknown }[];
  }>;
  readonly toolContext: NativeContextResult extends never
    ? never
    : {
        userId: string;
        workspaceId: string;
        sessionId: string;
        signal?: AbortSignal;
      };
}
export async function dispatchNativeTurn(
  request: NativeTurnDispatchRequest,
  dependencies: NativeTurnDispatchDependencies
) {
  if (request.signal?.aborted)
    throw request.signal.reason ?? new Error("Turn aborted.");
  const response = await dependencies.modelTurn(
    request.context,
    request.signal
  );
  const calls = response.toolCalls ?? [];
  const results: unknown[] = [];
  for (const call of calls) {
    if (request.signal?.aborted)
      throw request.signal.reason ?? new Error("Turn aborted.");
    results.push(
      await request.toolRegistry.invoke({
        name: call.name,
        input: call.input,
        context: { ...dependencies.toolContext, signal: request.signal },
      })
    );
  }
  return { text: response.text, toolResults: results };
}
