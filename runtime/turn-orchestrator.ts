import type { NativeToolRegistry } from "./tool-registry";
import type { NativeToolContext } from "./tool-registry";

export interface NativeModelToolCall { readonly id: string; readonly name: string; readonly input: unknown }
export type NativeTurnMessage =
  | { readonly role: "user"; readonly content: string; readonly id: string; readonly createdAt: number }
  | { readonly role: "assistant"; readonly content: string; readonly id: string; readonly createdAt: number; readonly toolCalls?: ReadonlyArray<NativeModelToolCall> }
  | { readonly role: "tool"; readonly content: string; readonly id: string; readonly toolName: string; readonly createdAt: number };

export interface NativeTurnStore {
  read(sessionId: string, workspaceId: string): Promise<ReadonlyArray<NativeTurnMessage>>;
  append(sessionId: string, workspaceId: string, message: NativeTurnMessage): Promise<void>;
}
export interface NativeModelTurn { readonly content?: string; readonly toolCalls?: ReadonlyArray<NativeModelToolCall>; readonly finishReason?: string }
export interface NativeTurnModel {
  generate(input: { readonly messages: ReadonlyArray<NativeTurnMessage>; readonly tools: ReadonlyArray<{ name: string; description: string }>; readonly signal: AbortSignal }): Promise<NativeModelTurn>;
}
export interface NativeTurnRequest { readonly taskId?: string; readonly sessionId: string; readonly workspaceId: string; readonly userId: string; readonly message: string; readonly signal: AbortSignal; readonly maxToolRounds?: number }
export interface NativeTurnDependencies { readonly store: NativeTurnStore; readonly model: NativeTurnModel; readonly tools: NativeToolRegistry; readonly context: Omit<NativeToolContext, "sessionId" | "signal"> }
const id = () => globalThis.crypto.randomUUID();
function assertNotAborted(signal: AbortSignal) { if (signal.aborted) throw signal.reason ?? new Error("Turn aborted."); }

/** Framework- and provider-independent bounded turn loop with durable message writes. */
export async function runNativeTurn(deps: NativeTurnDependencies, request: NativeTurnRequest): Promise<string> {
  if (!request.message.trim()) throw new Error("User message is required.");
  if (deps.context.userId !== request.userId || deps.context.workspaceId !== request.workspaceId) throw new Error("Turn context scope mismatch.");
  const rounds = request.maxToolRounds ?? 8;
  if (!Number.isInteger(rounds) || rounds < 0 || rounds > 32) throw new Error("Invalid tool-round limit.");
  assertNotAborted(request.signal);
  const userMessage: NativeTurnMessage = { role: "user", content: request.message, id: request.taskId ?? id(), createdAt: Date.now() };
  await deps.store.append(request.sessionId, request.workspaceId, userMessage);
  let messages = [...(await deps.store.read(request.sessionId, request.workspaceId))];
  for (let round = 0; round <= rounds; round++) {
    assertNotAborted(request.signal);
    const response = await deps.model.generate({ messages, tools: deps.tools.list(), signal: request.signal });
    assertNotAborted(request.signal);
    if (!response || typeof response !== "object") {
      throw new Error("Native model returned an invalid response.");
    }
    const rawCalls: unknown = response.toolCalls;
    if (rawCalls !== undefined && !Array.isArray(rawCalls)) {
      throw new Error("Native model returned an invalid tool-call list.");
    }
    const calls = (rawCalls ?? []) as ReadonlyArray<NativeModelToolCall>;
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
        throw new Error("Native model returned an invalid, empty, or duplicate tool call.");
      }
      callIds.add(call.id);
    }
    if (!calls.length) {
      const content = response.content ?? "";
      const finalMessage: NativeTurnMessage = { role: "assistant", content, id: id(), createdAt: Date.now() };
      await deps.store.append(request.sessionId, request.workspaceId, finalMessage);
      return content;
    }
    if (round === rounds) throw new Error("Native turn exceeded its tool-round limit.");
    const assistantToolCallMessage: NativeTurnMessage = { role: "assistant", content: response.content ?? "", id: id(), createdAt: Date.now(), toolCalls: calls };
    await deps.store.append(request.sessionId, request.workspaceId, assistantToolCallMessage);
    messages.push(assistantToolCallMessage);
    for (const call of calls) {
      assertNotAborted(request.signal);
      let result: string;
      try {
        const value = await deps.tools.invoke({ name: call.name, input: call.input, context: { ...deps.context, sessionId: request.sessionId, signal: request.signal, ...(request.taskId ? { idempotencyKey: `${request.taskId}:${call.id}` } : {}) } });
        result = JSON.stringify(value) ?? String(value);
      } catch (error) {
        result = JSON.stringify({ error: error instanceof Error ? error.message : String(error) });
      }
      const toolMessage: NativeTurnMessage = { role: "tool", content: result, id: call.id, toolName: call.name, createdAt: Date.now() };
      await deps.store.append(request.sessionId, request.workspaceId, toolMessage);
      messages.push(toolMessage);
    }
    messages = [...(await deps.store.read(request.sessionId, request.workspaceId))];
  }
  throw new Error("Native turn ended unexpectedly.");
}
