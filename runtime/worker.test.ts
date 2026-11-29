import { describe, expect, it, vi } from "vitest";
import type { RuntimeOptions, RuntimeTask, RuntimeTaskLease } from "./types";
import { executeLease, runOnce } from "./worker";

const task: RuntimeTask = {
  id: "task-1",
  sessionId: "session-1",
  workspaceId: "workspace-1",
  status: "running",
  input: { prompt: "test" },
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
    workerId: "worker-test",
    executor,
    store: {
      enqueue: vi.fn(),
      claim: vi.fn().mockResolvedValue(lease),
      heartbeat: vi.fn().mockResolvedValue(true),
      complete: vi.fn().mockResolvedValue(true),
      fail: vi.fn().mockResolvedValue(true),
      cancel: vi.fn(),
    },
  };
}

describe("native runtime worker", () => {
  it("completes a claimed task and persists its output", async () => {
    const opts = options(async () => "result");
    expect(await runOnce(opts)).toBe(true);
    expect(opts.store.complete).toHaveBeenCalledWith(
      "task-1",
      "token",
      "result"
    );
  });

  it("records executor failures", async () => {
    const opts = options(async () => {
      throw new Error("failure");
    });
    expect(await runOnce(opts)).toBe(true);
    expect(opts.store.fail).toHaveBeenCalledWith(
      "task-1",
      "token",
      "failure",
      true,
      5_000
    );
  });

  it("uses configured exponential retry delays", async () => {
    const opts = options(async () => {
      throw new Error("retry");
    });
    opts.retryPolicy = { initialDelayMs: 1_000, maxDelayMs: 10_000 };
    const laterAttempt = { ...lease, task: { ...task, attempts: 3 } };
    await executeLease(opts, laterAttempt);
    expect(opts.store.fail).toHaveBeenCalledWith(
      "task-1",
      "token",
      "retry",
      true,
      4_000
    );
  });

  it("caps exponential retry delays at the configured maximum", async () => {
    const opts = options(async () => {
      throw new Error("retry");
    });
    opts.retryPolicy = { initialDelayMs: 1_000, maxDelayMs: 3_000 };
    const laterAttempt = { ...lease, task: { ...task, attempts: 6 } };
    await executeLease(opts, laterAttempt);
    expect(opts.store.fail).toHaveBeenCalledWith(
      "task-1",
      "token",
      "retry",
      true,
      3_000
    );
  });

  it("does not execute without a valid lease", async () => {
    const opts = options(async () => "should not run");
    vi.mocked(opts.store.heartbeat).mockResolvedValue(false);
    expect(await executeLease(opts, lease)).toBe("lease-lost");
    expect(opts.executor).not.toHaveBeenCalled();
  });

  it("does not settle a task after lease renewal reports expiry", async () => {
    const opts = options(async () => "stale result");
    vi.mocked(opts.store.heartbeat).mockResolvedValue(false);
    expect(await executeLease(opts, lease)).toBe("lease-lost");
    expect(opts.store.complete).not.toHaveBeenCalled();
    expect(opts.store.fail).not.toHaveBeenCalled();
  });

  it("propagates cancellation to an executing task when its lease is revoked", async () => {
    vi.useFakeTimers();
    try {
      const opts = options(
        (_context) =>
          new Promise((resolve, reject) => {
            _context.signal.addEventListener(
              "abort",
              () => reject(_context.signal.reason),
              { once: true }
            );
          })
      );
      vi.mocked(opts.store.heartbeat)
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);
      const running = executeLease(opts, lease);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(opts.executor).toHaveBeenCalled();
      expect(opts.store.complete).not.toHaveBeenCalled();
      expect(opts.store.fail).not.toHaveBeenCalled();
      await expect(running).resolves.toBe("lease-lost");
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns false when no task is claimable", async () => {
    const opts = options(async () => "result");
    vi.mocked(opts.store.claim).mockResolvedValue(null);
    expect(await runOnce(opts)).toBe(false);
  });
});
