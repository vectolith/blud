import { describe, it, expect } from "vitest";
import { buildNativeContext } from "./context-builder";
describe("native context builder", () => {
  it("preserves fixed instructions/current message and trims optional context by budget", () => {
    const r = buildNativeContext({
      sessionId: "s",
      workspaceId: "w",
      principalId: "p",
      currentMessage: "now",
      maxCharacters: 12,
      system: "sys",
      history: [{ id: "h", role: "user", content: "old message" }],
    });
    expect(r.items.map((i) => i.id)).toEqual(["system", "current"]);
    expect(r.truncated).toBe(true);
  });
  it("rejects undersized budgets", () => {
    expect(() =>
      buildNativeContext({
        sessionId: "s",
        workspaceId: "w",
        principalId: "p",
        currentMessage: "long",
        maxCharacters: 2,
      })
    ).toThrow("exceed");
  });
});
