import type { NativeToolRegistry, NativeToolContext } from "./tool-registry";

export interface NativeModelToolCall {
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
}

export type NativeTurnMessage =
  | {
      readonly role: "user";
      readonly content: string;
      readonly id: string;
      readonly createdAt: number;
    }
  | {
      readonly role: "assistant";
      readonly content: string;
      readonly id: string;
      readonly createdAt: number;
      readonly toolCalls?: ReadonlyArray<NativeModelToolCall>;
    }
  | {
      readonly role: "tool";
      readonly content: string;
      readonly id: string;
      readonly toolName: string;
      readonly createdAt: number;
    };

export interface NativeTurnStore {
  read(
    sessionId: string,
    workspaceId: string,
    principalId: string,
  ): Promise<ReadonlyArray<NativeTurnMessage>>;
  append(
    sessionId: string,
    workspaceId: string,
    principalId: string,
    message: NativeTurnMessage,
  ): Promise<void>;
}

export interface NativeModelTurn {
  readonly content?: string;
  readonly toolCalls?: ReadonlyArray<NativeModelToolCall>;
  readonly finishReason?: string;
}

export interface NativeTurnModel {
  generate(input: {
    readonly messages: ReadonlyArray<NativeTurnMessage>;
    readonly tools: ReadonlyArray<{ name: string; description: string }>;
    readonly signal: AbortSignal;
  }): Promise<NativeModelTurn>;
}

export interface NativeTurnRequest {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly message: string;
  readonly signal: AbortSignal;
  readonly maxToolRounds?: number;
}

export interface NativeTurnDependencies {
  readonly store: NativeTurnStore;
  readonly model: NativeTurnModel;
  readonly tools: NativeToolRegistry;
  readonly context: Omit<NativeToolContext, "sessionId" | "signal">;
}

const id = () => globalThis.crypto.randomUUID();

function assertNotAborted(signal: AbortSignal) {
  if (signal.aborted) throw signal.reason ?? new Error("Turn aborted.");
}

/** Bounded provider-independent loop. Persistence is scoped by session, workspace and principal. */
export async function runNativeTurn(
  deps: NativeTurnDependencies,
  request: NativeTurnRequest,
): Promise<string> {
  if (!request.message.trim()) throw new Error("User message is required.");
  if (
    deps.context.userId !== request.userId ||
    deps.context.workspaceId !== request.workspaceId
  ) {
    throw new Error("Turn context scope mismatch.");
  }

  const rounds = request.maxToolRounds ?? 8;
  if (!Number.isInteger(rounds) || rounds < 0 || rounds > 32) {
    throw new Error("Invalid tool-round limit.");
  }
  assertNotAborted(request.signal);

  const scope = {
    sessionId: request.sessionId,
    workspaceId: request.workspaceId,
    principalId: request.userId,
  };
  const userMessage: NativeTurnMessage = {
    role: "user",
    content: request.message,
    id: id(),
    createdAt: Date.now(),
  };
  await deps.store.append(
    scope.sessionId,
    scope.workspaceId,
    scope.principalId,
    userMessage,
  );
  let messages = [
    ...(await deps.store.read(
      scope.sessionId,
      scope.workspaceId,
      scope.principalId,
    )),
  ];

  for (let round = 0; round <= rounds; round++) {
    assertNotAborted(request.signal);
    const response = await deps.model.generate({
      messages,
      tools: deps.tools.list(),
      signal: request.signal,
    });
    assertNotAborted(request.signal);
    const calls = response.toolCalls ?? [];

    if (!calls.length) {
      const content = response.content ?? "";
      const finalMessage: NativeTurnMessage = {
        role: "assistant",
        content,
        id: id(),
        createdAt: Date.now(),
      };
      await deps.store.append(
        scope.sessionId,
        scope.workspaceId,
        scope.principalId,
        finalMessage,
      );
      return content;
    }
    if (round === rounds) {
      throw new Error("Native turn exceeded its tool-round limit.");
    }

    const assistantToolCallMessage: NativeTurnMessage = {
      role: "assistant",
      content: response.content ?? "",
      id: id(),
      createdAt: Date.now(),
      toolCalls: calls,
    };
    await deps.store.append(
      scope.sessionId,
      scope.workspaceId,
      scope.principalId,
      assistantToolCallMessage,
    );
    messages.push(assistantToolCallMessage);

    for (const call of calls) {
      assertNotAborted(request.signal);
      let result: string;
      try {
        const value = await deps.tools.invoke({
          name: call.name,
          input: call.input,
          context: {
            ...deps.context,
            sessionId: request.sessionId,
            signal: request.signal,
          },
        });
        result = JSON.stringify(value) ?? String(value);
      } catch (error) {
        result = JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
        });
      }

      const toolMessage: NativeTurnMessage = {
        role: "tool",
        content: result,
        id: call.id,
        toolName: call.name,
        createdAt: Date.now(),
      };
      await deps.store.append(
        scope.sessionId,
        scope.workspaceId,
        scope.principalId,
        toolMessage,
      );
      messages.push(toolMessage);
    }

    messages = [
      ...(await deps.store.read(
        scope.sessionId,
        scope.workspaceId,
        scope.principalId,
      )),
    ];
  }
  throw new Error("Native turn ended unexpectedly.");
}
