import { afterEach, describe, expect, it, vi } from "vitest";
import type { enqueueSlackJob } from "@db/services/slack-jobs";
import type { legacySlackEventSeen } from "@db/services/slack-event-receipts";
import { signSlackRequest } from "@shared/slack/signature";

const mocks = vi.hoisted(() => ({
  enqueue: vi.fn<typeof enqueueSlackJob>(),
  seen: vi.fn<typeof legacySlackEventSeen>(),
}));

vi.mock("@db/services/slack-jobs", () => ({ enqueueSlackJob: mocks.enqueue }));
vi.mock("@db/services/slack-event-receipts", () => ({
  legacySlackEventSeen: mocks.seen,
}));

import { POST } from "../route";

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

describe("Slack event authentication", () => {
  it("accepts a signed URL verification challenge", async () => {
    vi.stubEnv("SLACK_SIGNING_SECRET", "test-secret");
    const body = JSON.stringify({
      type: "url_verification",
      challenge: "test-challenge",
    });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const response = await POST(
      new Request("https://example.com/api/slack/events", {
        method: "POST",
        headers: {
          "x-slack-request-timestamp": timestamp,
          "x-slack-signature": signSlackRequest("test-secret", timestamp, body),
        },
        body,
      })
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      challenge: "test-challenge",
    });
  });

  it("rejects unsigned requests", async () => {
    vi.stubEnv("SLACK_SIGNING_SECRET", "test-secret");
    const response = await POST(
      new Request("https://example.com/api/slack/events", {
        method: "POST",
        body: JSON.stringify({ type: "url_verification" }),
      })
    );
    expect(response.status).toBe(401);
  });
});

describe("Slack events route body limit", () => {
  it("rejects declared bodies over the limit before signature processing", async () => {
    const request = new Request("https://example.com/api/slack/events", {
      method: "POST",
      headers: { "content-length": "1000001" },
    });

    const response = await POST(request);
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({
      error: "payload_too_large",
    });
  });

  it("rejects oversized streamed bodies even without a content length", async () => {
    const request = new Request("https://example.com/api/slack/events", {
      method: "POST",
      body: "x".repeat(1_000_001),
    });

    const response = await POST(request);
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({
      error: "payload_too_large",
    });
  });
});

async function relayRequest(user: string, channel: string) {
  const body = JSON.stringify({
    type: "event_callback",
    event_id: "event-1",
    event: { type: "message", user, channel, ts: "1.1", text: "task: run" },
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  return POST(
    new Request("https://example.com/api/slack/events", {
      method: "POST",
      headers: {
        "x-slack-request-timestamp": timestamp,
        "x-slack-signature": signSlackRequest("test-secret", timestamp, body),
      },
      body,
    })
  );
}

async function turnRequest() {
  const body = JSON.stringify({
    type: "event_callback",
    event_id: "event-turn",
    event: {
      type: "app_mention",
      user: "U123",
      channel: "C123",
      ts: "2.0",
      thread_ts: "1.0",
      text: "<@UBOT> hello",
    },
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  return POST(
    new Request("https://example.com/api/slack/events", {
      method: "POST",
      headers: {
        "x-slack-request-timestamp": timestamp,
        "x-slack-signature": signSlackRequest("test-secret", timestamp, body),
      },
      body,
    })
  );
}

describe("Slack turns", () => {
  it("durably queues the original sender before acknowledging", async () => {
    vi.stubEnv("SLACK_SIGNING_SECRET", "test-secret");
    mocks.seen.mockResolvedValue(false);
    mocks.enqueue.mockResolvedValue({ created: true, id: "event-turn" });
    await expect((await turnRequest()).json()).resolves.toEqual({
      accepted: true,
    });
    expect(mocks.enqueue).toHaveBeenCalledExactlyOnceWith({
      kind: "turn",
      eventId: "event-turn",
      prompt: "hello",
      channel: "C123",
      threadTs: "1.0",
      userId: "U123",
      eventTs: "2.0",
    });
  });

  it("fails the request when durable enqueue fails so Slack can retry", async () => {
    vi.stubEnv("SLACK_SIGNING_SECRET", "test-secret");
    mocks.seen.mockResolvedValue(false);
    mocks.enqueue.mockRejectedValue(new Error("database unavailable"));
    await expect(turnRequest()).rejects.toThrow("database unavailable");
  });

  it("acknowledges a job already queued", async () => {
    vi.stubEnv("SLACK_SIGNING_SECRET", "test-secret");
    mocks.seen.mockResolvedValue(false);
    mocks.enqueue.mockResolvedValue({ created: false, id: "event-turn" });
    await expect((await turnRequest()).json()).resolves.toEqual({
      duplicate: true,
    });
  });

  it("does not requeue a previously handled legacy event", async () => {
    vi.stubEnv("SLACK_SIGNING_SECRET", "test-secret");
    mocks.seen.mockResolvedValue(true);
    await expect((await turnRequest()).json()).resolves.toEqual({
      duplicate: true,
    });
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });
});

describe("Slack relay authorization", () => {
  it("only queues the configured owner in the configured channel", async () => {
    vi.stubEnv("SLACK_SIGNING_SECRET", "test-secret");
    vi.stubEnv("SLACK_OWNER_USER_ID", "UOWNER");
    vi.stubEnv("SLACK_AGENT_CHANNEL_ID", "CAGENT");
    mocks.seen.mockResolvedValue(false);
    mocks.enqueue.mockResolvedValue({ created: true, id: "queued" });

    await expect(
      (await relayRequest("UOTHER", "CAGENT")).json()
    ).resolves.toEqual({
      ignored: true,
      reason: "non_owner",
    });
    await expect(
      (await relayRequest("UOWNER", "COTHER")).json()
    ).resolves.toEqual({
      ignored: true,
      reason: "wrong_channel",
    });
    expect(mocks.enqueue).not.toHaveBeenCalled();

    await expect(
      (await relayRequest("UOWNER", "CAGENT")).json()
    ).resolves.toEqual({
      queued: true,
      id: "queued",
    });
    expect(mocks.enqueue).toHaveBeenCalledOnce();
  });

  it("fails closed when no relay owner is configured", async () => {
    vi.stubEnv("SLACK_SIGNING_SECRET", "test-secret");
    vi.stubEnv("SLACK_OWNER_USER_ID", "");
    mocks.seen.mockResolvedValue(false);

    await expect(
      (await relayRequest("UOWNER", "CAGENT")).json()
    ).resolves.toEqual({
      ignored: true,
      reason: "non_owner",
    });
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("does not mark a relay delivered when durable enqueue fails", async () => {
    vi.stubEnv("SLACK_SIGNING_SECRET", "test-secret");
    vi.stubEnv("SLACK_OWNER_USER_ID", "UOWNER");
    vi.stubEnv("SLACK_AGENT_CHANNEL_ID", "CAGENT");
    mocks.seen.mockResolvedValue(false);
    mocks.enqueue.mockRejectedValue(new Error("database unavailable"));
    await expect(relayRequest("UOWNER", "CAGENT")).rejects.toThrow(
      "database unavailable"
    );
  });
});
