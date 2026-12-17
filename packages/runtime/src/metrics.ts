/**
 * Operator counters for GET /v1/metrics, shared by every turn source.
 *
 * One counters object is created in main.ts and handed to the HTTP
 * server, the cron runner and the Slack socket pump, so turns/tool
 * calls/errors from all three land in the same totals instead of the
 * socket and cron turns running uncounted outside the server.
 * Per-process and reset on restart by design: they answer "what is
 * this process doing", not billing questions. Counts only — no
 * bodies, emails or ids are kept.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import type { Agent, AgentEvent } from "@blud/core/agent.js";

export interface MetricsCounters {
  startedAt: string;
  requests: number;
  responses2xx: number;
  responses4xx: number;
  responses5xx: number;
  turns: number;
  turnErrors: number;
  toolCalls: number;
  toolErrors: number;
}

export function createMetricsCounters(): MetricsCounters {
  return {
    startedAt: new Date().toISOString(),
    requests: 0,
    responses2xx: 0,
    responses4xx: 0,
    responses5xx: 0,
    turns: 0,
    turnErrors: 0,
    toolCalls: 0,
    toolErrors: 0
  };
}

/**
 * agent.run with metrics interception. Every turn — HTTP, webhook,
 * cron, socket — goes through here (with the shared counters) so the
 * totals cover the whole process. Without counters it is a plain
 * pass-through, for callers that run outside a metered process.
 */
export async function countedRun(
  counters: MetricsCounters | undefined,
  agent: Agent,
  sessionId: string,
  text: string,
  emit: (event: AgentEvent) => void,
  options?: Parameters<Agent["run"]>[3]
): Promise<AgentEvent[]> {
  if (!counters) return agent.run(sessionId, text, emit, options);
  counters.turns += 1;
  try {
    return await agent.run(
      sessionId,
      text,
      (event) => {
        if (event.type === "tool_result") {
          counters.toolCalls += 1;
          if (!event.ok) counters.toolErrors += 1;
        }
        if (event.type === "error") counters.turnErrors += 1;
        emit(event);
      },
      options
    );
  } catch (error) {
    counters.turnErrors += 1;
    throw error;
  }
}
