import { describe, expect, it, vi } from "vitest";
import type {
  RuntimeExecutionContext,
  RuntimeExecutor,
  RuntimeOptions,
  RuntimeTask,
  RuntimeTaskLease,
  RuntimeTaskStore,
} from "./types";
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

interface Harness {
  readonly options: RuntimeOptions;
  readonly claim: ReturnType<typeof vi.fn<RuntimeTaskStore["claim"]>>;
  readonly complete: ReturnType<typeof vi.fn<RuntimeTaskStore["complete"]>>;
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
    options: { workerId: "loop-test", executor, store },
    claim,
    complete,
  };
}

describe("native runtime loop", () => {
  it("processes a claimed task and stops after shutdown", async () => {
    const controller = new AbortController();
    const executor = vi.fn<RuntimeExecutor>(async () => {
      controller.abort();
      return "done";
    });
    await runWorker(harness(executor).options, controller.signal, 1);
    expect(executor).toHaveBeenCalledTimes(1);
  });

  it("stops idle waiting immediately when shutdown is signalled", async () => {
    const controller = new AbortController();
    const { options, claim } = harness(
      vi.fn<RuntimeExecutor>(async () => "done")
    );
    claim.mockResolvedValue(null);
    const worker = runWorker(options, controller.signal, 10_000);
    controller.abort();
    await expect(worker).resolves.toBeUndefined();
    expect(options.executor).not.toHaveBeenCalled();
  });

  it("drains an executing task before exiting", async () => {
    const controller = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const executor = vi.fn<RuntimeExecutor>(async () => {
      controller.abort();
      await gate;
      return "drained";
    });
    const { options, complete } = harness(executor);
    const worker = runWorker(options, controller.signal, 1);
    await Promise.resolve();
    await Promise.resolve();
    release();
    await worker;
    expect(executor).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledWith("loop-task", "token", "drained");
  });

  it("recovers from a transient claim error after backoff", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const { options, claim, complete } = harness(
        vi.fn<RuntimeExecutor>(async (_context: RuntimeExecutionContext) => {
          controller.abort();
          return "recovered";
        })
      );
      claim.mockReset();
      claim
        .mockRejectedValueOnce(new Error("temporary database failure"))
        .mockResolvedValueOnce(lease);

      const worker = runWorker(options, controller.signal, 1);
      await vi.advanceTimersByTimeAsync(1_000);
      await worker;

      expect(claim).toHaveBeenCalledTimes(2);
      expect(complete).toHaveBeenCalledWith("loop-task", "token", "recovered");
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits during backoff and exits when shutdown is signalled", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const { options, claim } = harness(
        vi.fn<RuntimeExecutor>(async () => "unused")
      );
      claim.mockReset();
      claim.mockRejectedValue(new Error("database unavailable"));

      const worker = runWorker(options, controller.signal, 1);
      await Promise.resolve();
      expect(claim).toHaveBeenCalledTimes(1);
      controller.abort();
      await worker;
      expect(claim).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
