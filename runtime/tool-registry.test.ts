import { describe, it, expect, vi } from "vitest";
import { NativeToolRegistry } from "./tool-registry";
const context = { userId: "u1", workspaceId: "w1", sessionId: "s1" };
describe("NativeToolRegistry", () => {
  it("lists registered tools and invokes authorized handler", async () => {
    const registry = new NativeToolRegistry();
    const execute = vi.fn(async (_c, _i) => "ok");
    registry.register({
      name: "echo",
      description: "Echo",
      parseInput: (x) => x,
      authorize: () => true,
      execute,
    });
    expect(registry.list()).toEqual([{ name: "echo", description: "Echo" }]);
    await expect(
      registry.invoke({ name: "echo", input: "hello", context })
    ).resolves.toBe("ok");
    expect(execute).toHaveBeenCalledOnce();
  });
  it("blocks denied invocation", async () => {
    const registry = new NativeToolRegistry();
    const execute = vi.fn();
    registry.register({
      name: "denied",
      description: "",
      parseInput: (x) => x,
      authorize: () => false,
      execute,
    });
    await expect(
      registry.invoke({ name: "denied", input: null, context })
    ).rejects.toThrow("Unauthorized");
    expect(execute).not.toHaveBeenCalled();
  });
  it("rejects duplicate and malformed names", () => {
    const registry = new NativeToolRegistry();
    const def = {
      name: "x",
      description: "",
      parseInput: (x) => x,
      authorize: () => true,
      execute: async () => null,
    };
    registry.register(def);
    expect(() => registry.register(def)).toThrow("already registered");
    expect(() => registry.register({ ...def, name: "bad name" })).toThrow(
      "Invalid tool name"
    );
  });
  it("rejects missing scoped context and unknown tools", async () => {
    const registry = new NativeToolRegistry();
    await expect(
      registry.invoke({ name: "missing", input: null, context })
    ).rejects.toThrow("Unknown tool");
    registry.register({
      name: "x",
      description: "",
      parseInput: (x) => x,
      authorize: () => true,
      execute: async () => null,
    });
    await expect(
      registry.invoke({
        name: "x",
        input: null,
        context: { ...context, userId: "" },
      })
    ).rejects.toThrow("authenticated");
  });
  it("honors abort before authorization and execution", async () => {
    const registry = new NativeToolRegistry();
    const execute = vi.fn();
    registry.register({
      name: "x",
      description: "",
      parseInput: (x) => x,
      authorize: () => true,
      execute,
    });
    const controller = new AbortController();
    controller.abort();
    await expect(
      registry.invoke({
        name: "x",
        input: null,
        context: { ...context, signal: controller.signal },
      })
    ).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
  });
});
