import { describe, expect, it, vi } from "vitest";
import type {
  RuntimeExecutor,
  RuntimeOptions,
  RuntimeTask,
  RuntimeTaskLease,
  RuntimeTaskStore,
} from "./types";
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

interface Harness {
  readonly options: RuntimeOptions;
  readonly claim: ReturnType<typeof vi.fn<RuntimeTaskStore["claim"]>>;
  readonly heartbeat: ReturnType<typeof vi.fn<RuntimeTaskStore["heartbeat"]>>;
  readonly complete: ReturnType<typeof vi.fn<RuntimeTaskStore["complete"]>>;
  readonly fail: ReturnType<typeof vi.fn<RuntimeTaskStore["fail"]>>;
}

function harness(executor: RuntimeExecutor): Harness {
  const enqueue = vi.fn<RuntimeTaskStore["enqueue"]>();
  const claim = vi.fn<RuntimeTaskStore["claim"]>();
  const heartbeat = vi.fn<RuntimeTaskStore["heartbeat"]>();
  const complete = vi.fn<RuntimeTaskStore["complete"]>();
  const fail = vi.fn<RuntimeTaskStore["fail"]>();
  const cancel = vi.fn<RuntimeTaskStore["cancel"]>();
  claim.mockResolvedValue(lease);
  heartbeat.mockResolvedValue(true);
  complete.mockResolvedValue(true);
  fail.mockResolvedValue(true);
  const store: RuntimeTaskStore = {
    enqueue,
    claim,
    heartbeat,
    complete,
    fail,
    cancel,
  };
  return {
    options: { workerId: "worker-test", executor, store },
    claim,
    heartbeat,
    complete,
    fail,
  };
}

describe("native runtime worker", () => {
  it("completes a claimed task and persists its output", async () => {
    const { options, complete } = harness(async () => "result");
    expect(await runOnce(options)).toBe(true);
    expect(complete).toHaveBeenCalledWith("task-1", "token", "result");
  });

  it("records executor failures", async () => {
    const { options, fail } = harness(async () => {
      throw new Error("failure");
    });
    expect(await runOnce(options)).toBe(true);
    expect(fail).toHaveBeenCalledWith(
      "task-1",
      "token",
      "failure",
      true,
      5_000
    );
  });

  it("uses configured exponential retry delays", async () => {
    const { options, fail } = harness(async () => {
      throw new Error("retry");
    });
    const retrying: RuntimeOptions = {
      ...options,
      retryPolicy: { initialDelayMs: 1_000, maxDelayMs: 10_000 },
    };
    const laterAttempt: RuntimeTaskLease = {
      ...lease,
      task: { ...task, attempts: 3 },
    };
    await executeLease(retrying, laterAttempt);
    expect(fail).toHaveBeenCalledWith("task-1", "token", "retry", true, 4_000);
  });

  it("caps exponential retry delays at the configured maximum", async () => {
    const { options, fail } = harness(async () => {
      throw new Error("retry");
    });
    const retrying: RuntimeOptions = {
      ...options,
      retryPolicy: { initialDelayMs: 1_000, maxDelayMs: 3_000 },
    };
    const laterAttempt: RuntimeTaskLease = {
      ...lease,
      task: { ...task, attempts: 6 },
    };
    await executeLease(retrying, laterAttempt);
    expect(fail).toHaveBeenCalledWith("task-1", "token", "retry", true, 3_000);
  });

  it("does not execute without a valid lease", async () => {
    const { options, heartbeat } = harness(
      vi.fn<RuntimeExecutor>(async () => "should not run")
    );
    heartbeat.mockResolvedValue(false);
    expect(await executeLease(options, lease)).toBe("lease-lost");
    expect(options.executor).not.toHaveBeenCalled();
  });

  it("does not settle a task after lease renewal reports expiry", async () => {
    const { options, heartbeat, complete, fail } = harness(
      async () => "stale result"
    );
    heartbeat.mockResolvedValue(false);
    expect(await executeLease(options, lease)).toBe("lease-lost");
    expect(complete).not.toHaveBeenCalled();
    expect(fail).not.toHaveBeenCalled();
  });

  it("propagates cancellation to an executing task when its lease is revoked", async () => {
    vi.useFakeTimers();
    try {
      const executor = vi.fn<RuntimeExecutor>(
        async (context: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            context.signal.addEventListener(
              "abort",
              () => {
                reject(new Error("aborted"));
              },
              { once: true }
            );
          })
      );
      const { options, heartbeat, complete, fail } = harness(executor);
      heartbeat.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      const running = executeLease(options, lease);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(executor).toHaveBeenCalled();
      expect(complete).not.toHaveBeenCalled();
      expect(fail).not.toHaveBeenCalled();
      await expect(running).resolves.toBe("lease-lost");
    } finally {
      vi.useRealTimers();
    }
  });

  it("records even non-Error thrown values, including undefined", async () => {
    const { options, fail, complete } = harness(async () => {
      throw undefined;
    });
    expect(await runOnce(options)).toBe(true);
    expect(fail).toHaveBeenCalledWith("task-1", "token", "undefined", true, 5_000);
    expect(complete).not.toHaveBeenCalled();
  });

  it("returns false when no task is claimable", async () => {
    const { options, claim } = harness(async () => "result");
    claim.mockResolvedValue(null);
    expect(await runOnce(options)).toBe(false);
  });
});
