import { describe, expect, it, vi } from "vitest";
import { createNativeAgentExecutor } from "./agent-executor";
import type { NativeSessionLifecycle } from "./lifecycle";
import type { RuntimeTask } from "./types";

const task: RuntimeTask = {
  id: "task-1",
  sessionId: "session-1",
  workspaceId: "workspace-1",
  status: "running",
  input: {
    kind: "agent-turn",
    sessionId: "session-1",
    workspaceId: "workspace-1",
    principalId: "user-1",
    message: "hello",
  },
  attempts: 2,
  createdAt: new Date(),
  updatedAt: new Date(),
};

function lifecycle(
  state: "created" | "active" | "closing" | "closed" = "created",
) {
  const session = {
    id: "session-1",
    workspaceId: "workspace-1",
    principalId: "user-1",
    createdAt: new Date(),
    state,
  };
  return {
    get: vi.fn(async () => session),
    activate: vi.fn(async () => ({ ...session, state: "active" })),
    create: vi.fn(),
    close: vi.fn(),
  } as unknown as NativeSessionLifecycle;
}

describe("native agent executor", () => {
  it("activates created sessions with authenticated scope and invokes the turn handler", async () => {
    const sessions = lifecycle();
    const handler = vi.fn(async () => "result");
    const executor = createNativeAgentExecutor(sessions, handler);
    expect(await executor({ task, signal: new AbortController().signal })).toBe(
      "result",
    );
    const scope = {
      sessionId: "session-1",
      workspaceId: "workspace-1",
      principalId: "user-1",
    };
    expect(sessions.get).toHaveBeenCalledWith(scope);
    expect(sessions.activate).toHaveBeenCalledWith(scope);
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "task-1",
        attempt: 2,
        message: "hello",
      }),
    );
  });

  it("passes cancellation signal and optional metadata", async () => {
    const sessions = lifecycle("active");
    const controller = new AbortController();
    const handler = vi.fn(async () => "ok");
    const executor = createNativeAgentExecutor(sessions, handler);
    const metadata = { source: "test" };
    await executor({
      task: { ...task, input: { ...(task.input as object), metadata } },
      signal: controller.signal,
    });
    expect(sessions.activate).not.toHaveBeenCalled();
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({ metadata, signal: controller.signal }),
    );
  });

  it("rejects malformed task payloads", async () => {
    const executor = createNativeAgentExecutor(lifecycle(), vi.fn());
    await expect(
      executor({
        task: { ...task, input: {} },
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("Unsupported native task kind");
  });

  it("rejects scope mismatch", async () => {
    const sessions = lifecycle();
    const executor = createNativeAgentExecutor(sessions, vi.fn());
    await expect(
      executor({
        task: { ...task, workspaceId: "other" },
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("scope do not match");
    expect(sessions.get).not.toHaveBeenCalled();
  });

  it("rejects closed sessions", async () => {
    const sessions = lifecycle("closed");
    const executor = createNativeAgentExecutor(sessions, vi.fn());
    await expect(
      executor({ task, signal: new AbortController().signal }),
    ).rejects.toThrow("not available");
  });

  it("rejects ownership mismatch", async () => {
    const sessions = lifecycle();
    const input = {
      ...task,
      input: { ...(task.input as object), principalId: "different" },
    };
    const executor = createNativeAgentExecutor(sessions, vi.fn());
    await expect(
      executor({ task: input, signal: new AbortController().signal }),
    ).rejects.toThrow("ownership mismatch");
  });
});
