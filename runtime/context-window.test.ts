import { describe, it, expect } from "vitest";
import { buildRecentContext } from "./context-window";
const msg = (
  role: "user" | "assistant" | "tool",
  content: string,
  id: string,
  toolName?: string
) =>
  role === "tool"
    ? ({
        role,
        content,
        id,
        toolName: toolName ?? "tool",
        createdAt: 1,
      } as const)
    : ({ role, content, id, createdAt: 1 } as const);
describe("context window", () => {
  it("keeps newest messages within token budget", () => {
    const history = [
      msg("user", "old", "1"),
      msg("assistant", "old answer", "2"),
      msg("user", "new", "3"),
    ];
    expect(
      buildRecentContext(history, 2, (m) =>
        m.reduce((n, x) => n + x.content.length, 0)
      ).map((x) => x.id)
    ).toEqual(["3"]);
  });
  it("preserves tool-call/result batches", () => {
    const history = [
      {
        role: "assistant" as const,
        content: "",
        id: "a",
        createdAt: 1,
        toolCalls: [{ id: "t", name: "tool", input: null }],
      },
      msg("tool", "result", "t"),
      msg("user", "new", "u"),
    ];
    expect(
      buildRecentContext(history, 100, (m) => m.length).map((x) => x.role)
    ).toEqual(["assistant", "tool", "user"]);
  });
  it("truncates oversized newest message instead of returning empty", () => {
    const history = [msg("user", "very long message", "u")];
    const result = buildRecentContext(history, 2, (m) => m[0].content.length);
    expect(result).toHaveLength(1);
    expect(result[0].content.length).toBe(8);
  });
  it("rejects invalid budgets", () =>
    expect(() => buildRecentContext([], 0)).toThrow("positive integer"));
});
