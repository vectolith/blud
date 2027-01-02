/**
 * On-device tool fork: pure logic, testable without a device.
 * One cheap tool first (weather, free Open-Meteo server-side).
 * Copyright (c) 2026 vectolith - MIT
 */
export const SERVER_TOOL_ALLOWLIST = ["weather"] as const;
export type ServerToolName = (typeof SERVER_TOOL_ALLOWLIST)[number];

export interface LocalToolCall { name: string; arguments: Record<string, unknown> }

export const LOCAL_TOOL_SYSTEM =
  "You may use one tool: weather. If current weather/forecast is needed, reply with ONLY " +
  '<tool_call>{"name":"weather","arguments":{"place":"City"}}</tool_call> and nothing else. ' +
  "Otherwise answer normally. Never mention tool calls.";

export function parseLocalToolCall(text: string): LocalToolCall | null {
  const tagged = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/.exec(text);
  const raw = tagged?.[1] ?? (/^\s*\{[\s\S]*\}\s*$/.test(text) ? text.trim() : null);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { name?: unknown; arguments?: unknown; args?: unknown };
    if (typeof parsed.name !== "string" || !parsed.name) return null;
    const args = parsed.arguments ?? parsed.args ?? {};
    if (!args || typeof args !== "object" || Array.isArray(args)) return null;
    return { name: parsed.name, arguments: args as Record<string, unknown> };
  } catch { return null; }
}

export function stripToolCall(text: string): string {
  return text.replace(/<tool_call>[\s\S]*?<\/tool_call>/g, "").trim();
}

/** Fork decision: server only when online + allowlisted + a caller exists. */
export function shouldCallServerTool(
  call: LocalToolCall | null, online: boolean, hasCaller: boolean
): call is LocalToolCall & { name: ServerToolName } {
  return Boolean(call && online && hasCaller &&
    (SERVER_TOOL_ALLOWLIST as readonly string[]).includes(call.name));
}

/** Tool result as a transcript message the local model finishes from. */
export function toolResultTurnText(name: string, result: unknown): string {
  let body: string;
  try { body = typeof result === "string" ? result : JSON.stringify(result); }
  catch { body = String(result); }
  return "Tool result (" + name + "): " + body.slice(0, 4000) +
    "\nAnswer the user using this result. Do not mention tools.";
}
export function toolUnavailableTurnText(name: string): string {
  return "The " + name + " tool is unavailable right now (offline or disconnected). " +
    "Answer the user locally as best you can and say live data could not be fetched. Do not mention tools.";
}
