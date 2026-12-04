import type { NativeToolRegistry } from "./tool-registry";
import type { NativeContextResult } from "./context-builder";

export interface NativeTurnDispatchRequest {
  readonly context: NativeContextResult;
  readonly toolRegistry: NativeToolRegistry;
  readonly tools: readonly { name: string; input: unknown }[];
  readonly taskId?: string;
  readonly signal?: AbortSignal;
}

interface NativeDispatchToolCall {
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
}

interface NativeDispatchModelResponse {
  readonly text?: string;
  readonly toolCalls?: readonly NativeDispatchToolCall[];
}

export interface NativeTurnDispatchDependencies {
  readonly modelTurn: (
    context: NativeContextResult,
    signal?: AbortSignal,
  ) => Promise<NativeDispatchModelResponse>;
  readonly toolContext: {
    userId: string;
    workspaceId: string;
    sessionId: string;
    signal?: AbortSignal;
  };
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason ?? new Error("Turn aborted.");
  }
}

/**
 * Dispatches a single native model response. Validate the complete call batch
 * before invoking any tool so malformed or duplicate calls cannot partially
 * execute. The task-scoped key is a downstream idempotency hint, not an
 * exactly-once guarantee.
 */
export async function dispatchNativeTurn(
  request: NativeTurnDispatchRequest,
  dependencies: NativeTurnDispatchDependencies,
) {
  assertNotAborted(request.signal);

  const response = await dependencies.modelTurn(request.context, request.signal);
  assertNotAborted(request.signal);

  if (!response || typeof response !== "object") {
    throw new Error("Native model returned an invalid response.");
  }

  const rawCalls: unknown = response.toolCalls;
  if (rawCalls !== undefined && !Array.isArray(rawCalls)) {
    throw new Error("Native model returned an invalid tool-call list.");
  }

  const calls = (rawCalls ?? []) as readonly NativeDispatchToolCall[];
  const callIds = new Set<string>();

  for (const call of calls) {
    if (
      !call ||
      typeof call !== "object" ||
      typeof call.id !== "string" ||
      !call.id.trim() ||
      callIds.has(call.id) ||
      typeof call.name !== "string" ||
      !/^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/.test(call.name)
    ) {
      throw new Error(
        "Native model returned an invalid, empty, or duplicate tool call.",
      );
    }
    callIds.add(call.id);
  }

  const results: unknown[] = [];
  for (const call of calls) {
    assertNotAborted(request.signal);
    results.push(
      await request.toolRegistry.invoke({
        name: call.name,
        input: call.input,
        context: {
          ...dependencies.toolContext,
          signal: request.signal,
          ...(request.taskId
            ? { idempotencyKey: `${request.taskId}:${call.id}` }
            : {}),
        },
      }),
    );
  }

  return { text: response.text, toolResults: results };
}
