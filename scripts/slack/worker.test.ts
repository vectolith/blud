import type * as Jobs from "@db/services/slack-jobs";
import type * as Slack from "@shared/slack/client";
import type { TurnExecutor } from "@shared/runtime/native-turn";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  claim: vi.fn<typeof Jobs.claimSlackJob>(),
  renew: vi.fn<typeof Jobs.renewSlackJob>(),
  settle: vi.fn<typeof Jobs.settleSlackJob>(),
  post: vi.fn<typeof Slack.postMessage>(),
  react: vi.fn<typeof Slack.addReaction>(),
}));
vi.mock("@db/services/slack-jobs", () => ({
  claimSlackJob: mocks.claim,
  renewSlackJob: mocks.renew,
  settleSlackJob: mocks.settle,
}));
vi.mock("@shared/slack/client", () => ({
  postMessage: mocks.post,
  addReaction: mocks.react,
}));

import { runOneJob } from "./worker";

afterEach(() => {
  vi.resetAllMocks();
  vi.useRealTimers();
});

function claimedJob() {
  return {
    eventId: "event-1",
    prompt: "inspect",
    channel: "channel-1",
    threadTs: "1.1",
    kind: "relay" as const,
    userId: null,
    eventTs: null,
    status: "running" as const,
    leaseToken: "lease-1",
    leaseExpiresAt: new Date("2026-01-01T00:03:00Z"),
    createdAt: new Date("2026-01-01T00:00:00Z"),
  };
}

describe("durable Slack worker", () => {
  it("runs a queued turn with the original sender and posts its answer", async () => {
    mocks.claim.mockResolvedValueOnce({
      ...claimedJob(),
      kind: "turn",
      userId: "U123",
      eventTs: "2.0",
    });
    mocks.renew.mockResolvedValue(true);
    mocks.settle.mockResolvedValue(true);
    const executor = vi.fn<TurnExecutor>(async () => ({ text: "answer" }));
    await runOneJob({ executor, log: vi.fn<(line: string) => void>() });
    expect(executor).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "U123", prompt: "inspect" })
    );
    expect(mocks.react).toHaveBeenCalledWith({
      channel: "channel-1",
      timestamp: "2.0",
      name: "eyes",
    });
    expect(mocks.post).toHaveBeenCalledExactlyOnceWith({
      channel: "channel-1",
      text: "answer",
      threadTs: "1.1",
    });
    expect(mocks.settle).toHaveBeenCalledExactlyOnceWith(
      "event-1",
      "lease-1",
      "done"
    );
  });
  it("completes a job under its current lease", async () => {
    mocks.claim.mockResolvedValueOnce(claimedJob());
    mocks.renew.mockResolvedValue(true);
    mocks.settle.mockResolvedValue(true);
    await expect(
      runOneJob({
        executor: async () => ({ text: "done" }),
        log: vi.fn<(line: string) => void>(),
      })
    ).resolves.toBe(true);
    expect(mocks.post).toHaveBeenCalledTimes(2);
    expect(mocks.settle).toHaveBeenCalledExactlyOnceWith(
      "event-1",
      "lease-1",
      "done"
    );
  });

  it("does not execute or post after the lease is lost", async () => {
    mocks.claim.mockResolvedValueOnce(claimedJob());
    mocks.renew.mockResolvedValue(false);
    const executor = vi.fn<TurnExecutor>();
    await expect(
      runOneJob({ executor, log: vi.fn<(line: string) => void>() })
    ).resolves.toBe(true);
    expect(executor).not.toHaveBeenCalled();
    expect(mocks.post).not.toHaveBeenCalled();
    expect(mocks.settle).not.toHaveBeenCalled();
  });

  it("aborts an executing turn when a renewal loses its lease", async () => {
    vi.useFakeTimers();
    mocks.claim.mockResolvedValueOnce(claimedJob());
    mocks.renew.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const executor = vi.fn<TurnExecutor>(
      ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => {
              reject(new Error("cancelled"));
            },
            { once: true }
          );
        })
    );
    const running = runOneJob({
      executor,
      log: vi.fn<(line: string) => void>(),
    });
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(running).resolves.toBe(true);
    expect(executor).toHaveBeenCalledOnce();
    expect(mocks.post).toHaveBeenCalledOnce();
    expect(mocks.settle).not.toHaveBeenCalled();
  });
});
