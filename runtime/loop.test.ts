import { describe, expect, it, vi } from "vitest";
import type { RuntimeOptions, RuntimeTask, RuntimeTaskLease } from "./types";
import { runWorker } from "./loop";

const task: RuntimeTask = {
  id: "loop-task",
  sessionId: "session",
  workspaceId: "workspace",
  status: "running",
  input: {},
  attempts: 1,
  createdAt: new Date(),
  updatedAt: new Date(),
};
const lease: RuntimeTaskLease = {
  task,
  leaseToken: "token",
  expiresAt: new Date(Date.now() + 30_000),
};

function options(executor: RuntimeOptions["executor"]): RuntimeOptions {
  return {
    workerId: "loop-test",
    executor,
    store: {
      enqueue: vi.fn(),
      claim: vi.fn().mockResolvedValueOnce(lease).mockResolvedValue(null),
      heartbeat: vi.fn().mockResolvedValue(true),
      complete: vi.fn().mockResolvedValue(true),
      fail: vi.fn().mockResolvedValue(true),
      cancel: vi.fn(),
    },
  };
}

describe("native runtime loop", () => {
  it("processes a claimed task and stops after shutdown", async () => {
    const controller = new AbortController();
    const executor = vi.fn(async () => {
      controller.abort();
      return "done";
    });
    await runWorker(options(executor), controller.signal, 1);
    expect(executor).toHaveBeenCalledTimes(1);
  });

  it("stops idle waiting immediately when shutdown is signalled", async () => {
    const controller = new AbortController();
    const opts = options(async () => "done");
    vi.mocked(opts.store.claim).mockResolvedValue(null);
    const worker = runWorker(opts, controller.signal, 10_000);
    controller.abort();
    await expect(worker).resolves.toBeUndefined();
    expect(opts.executor).not.toHaveBeenCalled();
  });

  it("drains an executing task before exiting", async () => {
    const controller = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const executor = vi.fn(async () => {
      controller.abort();
      await gate;
      return "drained";
    });
    const opts = options(executor);
    const worker = runWorker(opts, controller.signal, 1);
    await Promise.resolve();
    await Promise.resolve();
    release();
    await worker;
    expect(executor).toHaveBeenCalledTimes(1);
    expect(opts.store.complete).toHaveBeenCalledWith(
      "loop-task",
      "token",
      "drained"
    );
  });
});

it("recovers from a transient claim error after backoff", async () => {
  vi.useFakeTimers();
  try {
    const controller = new AbortController();
    const opts = options(async () => {
      controller.abort();
      return "recovered";
    });
    vi.mocked(opts.store.claim)
      .mockRejectedValueOnce(new Error("temporary database failure"))
      .mockResolvedValueOnce(lease);

    const worker = runWorker(opts, controller.signal, 1);
    await vi.advanceTimersByTimeAsync(1_000);
    await worker;

    expect(opts.store.claim).toHaveBeenCalledTimes(2);
    expect(opts.store.complete).toHaveBeenCalledWith(
      "loop-task",
      "token",
      "recovered"
    );
  } finally {
    vi.useRealTimers();
  }
});

it("waits during backoff and exits when shutdown is signalled", async () => {
  vi.useFakeTimers();
  try {
    const controller = new AbortController();
    const opts = options(async () => "unused");
    vi.mocked(opts.store.claim).mockRejectedValue(
      new Error("database unavailable")
    );

    const worker = runWorker(opts, controller.signal, 1);
    await Promise.resolve();
    expect(opts.store.claim).toHaveBeenCalledTimes(1);
    controller.abort();
    await worker;
    expect(opts.store.claim).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

describe("native runtime loop input and shutdown edge cases", () => {
  it("rejects invalid idle intervals", async () => {
    const controller = new AbortController();
    await expect(
      runWorker(options(async () => "unused"), controller.signal, -1),
    ).rejects.toThrow("idleMs must be a finite, non-negative number");
    await expect(
      runWorker(options(async () => "unused"), controller.signal, Number.NaN),
    ).rejects.toThrow("idleMs must be a finite, non-negative number");
  });

  it("resolves idle wait when shutdown occurs after wait begins", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const opts = options(async () => "unused");
      vi.mocked(opts.store.claim).mockResolvedValue(null);
      const worker = runWorker(opts, controller.signal, 10_000);

      // Let the resolved claim flow into waitFor before aborting.
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(vi.getTimerCount()).toBe(1);

      controller.abort();
      await expect(worker).resolves.toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
      expect(opts.store.claim).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
