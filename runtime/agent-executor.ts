import type { NativeSessionLifecycle } from "./lifecycle";
import type { RuntimeExecutionContext, RuntimeExecutor } from "./types";

export interface NativeAgentRequest {
  readonly kind: "agent-turn";
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly principalId: string;
  readonly message: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface NativeAgentTurnContext extends NativeAgentRequest {
  readonly signal: AbortSignal;
  readonly taskId: string;
  readonly attempt: number;
}

export type NativeAgentTurn = (
  context: NativeAgentTurnContext,
) => Promise<unknown>;

function parseRequest(input: unknown): NativeAgentRequest {
  if (!input || typeof input !== "object")
    throw new Error("Agent task input must be an object.");
  const value = input as Record<string, unknown>;
  if (value.kind !== "agent-turn")
    throw new Error("Unsupported native task kind.");
  for (const key of [
    "sessionId",
    "workspaceId",
    "principalId",
    "message",
  ] as const) {
    if (typeof value[key] !== "string" || !value[key].trim()) {
      throw new Error(`Agent task requires ${key}.`);
    }
  }
  if (
    value.metadata !== undefined &&
    (!value.metadata ||
      typeof value.metadata !== "object" ||
      Array.isArray(value.metadata))
  ) {
    throw new Error("Agent task metadata must be an object.");
  }
  return value as NativeAgentRequest;
}

/** Bridges durable runtime tasks to a native agent-turn handler and session lifecycle. */
export function createNativeAgentExecutor(
  lifecycle: NativeSessionLifecycle,
  runTurn: NativeAgentTurn,
): RuntimeExecutor {
  return async ({ task, signal }: RuntimeExecutionContext) => {
    const request = parseRequest(task.input);
    if (
      request.sessionId !== task.sessionId ||
      request.workspaceId !== task.workspaceId
    ) {
      throw new Error("Task and agent request scope do not match.");
    }
    const scope = {
      sessionId: request.sessionId,
      workspaceId: request.workspaceId,
      principalId: request.principalId,
    };
    const session = await lifecycle.get(scope);
    if (!session) throw new Error("Native agent session not found.");
    if (
      session.workspaceId !== request.workspaceId ||
      session.principalId !== request.principalId
    ) {
      throw new Error("Native agent session ownership mismatch.");
    }
    if (session.state === "closed" || session.state === "closing") {
      throw new Error("Native agent session is not available.");
    }
    if (session.state === "created") await lifecycle.activate(scope);
    if (signal.aborted)
      throw signal.reason ?? new DOMException("Aborted", "AbortError");
    return runTurn({
      ...request,
      signal,
      taskId: task.id,
      attempt: task.attempts,
    });
  };
}
