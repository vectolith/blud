import { describe, it, expect, vi } from "vitest";
import { runNativeTurn } from "./turn-runner";
import { NativeToolRegistry } from "./tool-registry";
const context = {
  sessionId: "s",
  workspaceId: "w",
  principalId: "p",
  items: [{ id: "u", role: "user" as const, content: "hi" }],
  truncated: false,
  characters: 2,
};
const toolContext = { userId: "p", workspaceId: "w", sessionId: "s" };
function registry() {
  const r = new NativeToolRegistry();
  r.register({
    name: "echo",
    description: "",
    parseInput: (x) => x,
    authorize: () => true,
    execute: async (_c, i) => i,
  });
  return r;
}
describe("native turn runner", () => {
  it("round-trips tool output into the subsequent model context", async () => {
    const model = vi
      .fn()
      .mockResolvedValueOnce({ toolCalls: [{ name: "echo", input: "ok" }] })
      .mockResolvedValueOnce({ text: "done" });
    const r = await runNativeTurn(context, {
      model,
      tools: registry(),
      toolContext,
    });
    expect(r.text).toBe("done");
    expect(model).toHaveBeenCalledTimes(2);
    expect(model.mock.calls[1][0].items.at(-1).content).toBe('"ok"');
  });
  it("enforces a step limit", async () => {
    const model = vi.fn().mockResolvedValue({ toolCalls: [] });
    await expect(
      runNativeTurn(context, {
        model,
        tools: registry(),
        toolContext,
        maxSteps: 1,
      })
    ).resolves.toMatchObject({ text: undefined, steps: 1 });
  });
  it("fails if model never completes", async () => {
    const model = vi
      .fn()
      .mockResolvedValue({ toolCalls: [{ name: "echo", input: "x" }] });
    await expect(
      runNativeTurn(context, {
        model,
        tools: registry(),
        toolContext,
        maxSteps: 1,
      })
    ).rejects.toThrow("step limit");
  });
});
