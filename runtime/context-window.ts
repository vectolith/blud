import type { NativeTurnMessage } from "./turn-orchestrator";

type NativeToolCallSummary = {
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
};

export type ContextTokenEstimator = (
  messages: ReadonlyArray<NativeTurnMessage>
) => number;

function toolCallsOf(
  message: NativeTurnMessage
): ReadonlyArray<NativeToolCallSummary> {
  return message.role === "assistant" ? (message.toolCalls ?? []) : [];
}

/** Conservative character-based estimate; provider adapters should inject a real tokenizer. */
export const estimateContextTokens: ContextTokenEstimator = (messages) =>
  Math.ceil(
    messages.reduce(
      (total, message) =>
        total +
        message.content.length +
        toolCallsOf(message).reduce(
          (n, call) => n + call.name.length + JSON.stringify(call.input).length,
          0
        ),
      0
    ) / 4
  );

function groups(
  messages: ReadonlyArray<NativeTurnMessage>
): NativeTurnMessage[][] {
  const result: NativeTurnMessage[][] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    if (!message) break;
    const group: NativeTurnMessage[] = [message];
    const calls = toolCallsOf(message);
    if (calls.length > 0) {
      const ids = new Set(calls.map((call) => call.id));
      let next = messages[i + 1];
      while (next && next.role === "tool" && ids.has(next.id)) {
        group.push(next);
        i += 1;
        next = messages[i + 1];
      }
    }
    result.push(group);
  }
  return result;
}

/** Selects the newest complete tool-call groups under budget; returns chronological order. */
export function buildRecentContext(
  messages: ReadonlyArray<NativeTurnMessage>,
  maxTokens: number,
  estimate: ContextTokenEstimator = estimateContextTokens
): ReadonlyArray<NativeTurnMessage> {
  if (!Number.isInteger(maxTokens) || maxTokens < 1) {
    throw new Error("Context budget must be a positive integer.");
  }
  const batches = groups(messages);
  const selected: NativeTurnMessage[][] = [];
  let used = 0;
  for (let i = batches.length - 1; i >= 0; i -= 1) {
    const batch = batches[i];
    if (!batch) continue;
    const cost = estimate(batch);
    if (used + cost <= maxTokens) {
      selected.unshift(batch);
      used += cost;
      continue;
    }
    if (selected.length === 0) {
      const last = batch[batch.length - 1];
      if (last) {
        const ratio = Math.max(1, Math.floor(maxTokens * 4));
        // SAFETY: spreading the last message only rewrites its content field.
        const truncated = {
          ...last,
          content: last.content.slice(-ratio),
        } as NativeTurnMessage;
        selected.unshift([truncated]);
        used = maxTokens;
      }
    }
    break;
  }
  return selected.flat();
}
