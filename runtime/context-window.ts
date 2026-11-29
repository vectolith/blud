import type { NativeTurnMessage } from "./turn-orchestrator";
export type ContextTokenEstimator = (
  messages: ReadonlyArray<NativeTurnMessage>
) => number;
/** Conservative character-based estimate; provider adapters should inject a real tokenizer. */
export const estimateContextTokens: ContextTokenEstimator = (messages) =>
  Math.ceil(
    messages.reduce(
      (total, message) =>
        total +
        message.content.length +
        (message.toolCalls?.reduce(
          (n, call) => n + call.name.length + JSON.stringify(call.input).length,
          0
        ) ?? 0),
      0
    ) / 4
  );
function groups(
  messages: ReadonlyArray<NativeTurnMessage>
): NativeTurnMessage[][] {
  const result: NativeTurnMessage[][] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    const group = [message];
    if (message.role === "assistant" && message.toolCalls?.length) {
      const ids = new Set(message.toolCalls.map((call) => call.id));
      while (
        i + 1 < messages.length &&
        messages[i + 1].role === "tool" &&
        ids.has(messages[i + 1].id)
      ) {
        group.push(messages[++i]);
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
  if (!Number.isInteger(maxTokens) || maxTokens < 1)
    throw new Error("Context budget must be a positive integer.");
  const batches = groups(messages);
  const selected: NativeTurnMessage[][] = [];
  let used = 0;
  for (let i = batches.length - 1; i >= 0; i--) {
    const batch = batches[i];
    const cost = estimate(batch);
    if (used + cost <= maxTokens) {
      selected.unshift(batch);
      used += cost;
      continue;
    }
    if (selected.length === 0) {
      const last = batch[batch.length - 1];
      const ratio = Math.max(1, Math.floor(maxTokens * 4));
      selected.unshift([{ ...last, content: last.content.slice(-ratio) }]);
      used = maxTokens;
    }
    break;
  }
  return selected.flat();
}
