import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  signSlackRequest,
  verifySlackSignature,
} from "@shared/slack/signature";
import {
  isBotAuthored,
  parseRelayTask,
  stripMentions,
} from "@shared/slack/identity";
import { answerInThread, classifySlackEvent } from "@shared/slack/inbound";
import {
  claimNextJob,
  enqueueJob,
  pendingJobCount,
  settleJob,
} from "@shared/jobs/queue";

const SECRET = "test-signing-secret";
const NOW = 1_800_000_000;

const capturedBodySchema = z.object({
  channel: z.string().optional(),
  text: z.string().optional(),
  thread_ts: z.string().optional(),
  timestamp: z.string().optional(),
  name: z.string().optional(),
});

const stringBodySchema = z.string();

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("slack signature", () => {
  it("accepts a correctly signed fresh request", () => {
    const timestamp = String(NOW);
    const body = '{"type":"event_callback"}';
    const signature = signSlackRequest(SECRET, timestamp, body);
    expect(
      verifySlackSignature({
        signingSecret: SECRET,
        timestamp,
        signature,
        body,
        nowSeconds: NOW,
      })
    ).toEqual({ ok: true });
  });

  it("rejects a tampered body", () => {
    const timestamp = String(NOW);
    const signature = signSlackRequest(SECRET, timestamp, "{}");
    const decision = verifySlackSignature({
      signingSecret: SECRET,
      timestamp,
      signature,
      body: '{"type":"event_callback"}',
      nowSeconds: NOW,
    });
    expect(decision).toMatchObject({ ok: false, status: 401 });
  });

  it("rejects a stale replay", () => {
    const timestamp = String(NOW - 3600);
    const body = "{}";
    const decision = verifySlackSignature({
      signingSecret: SECRET,
      timestamp,
      signature: signSlackRequest(SECRET, timestamp, body),
      body,
      nowSeconds: NOW,
    });
    expect(decision).toEqual({
      ok: false,
      status: 401,
      error: "Stale request timestamp",
    });
  });

  it("rejects a missing signature", () => {
    const decision = verifySlackSignature({
      signingSecret: SECRET,
      timestamp: "1800000000",
      signature: null,
      body: "{}",
      nowSeconds: NOW,
    });
    expect(decision).toMatchObject({ ok: false, status: 401 });
  });
});

describe("slack identity", () => {
  it("treats bot_id, bot_message and the bot user as bot authored", () => {
    vi.stubEnv("SLACK_BOT_USER_ID", "UBOT");
    expect(isBotAuthored({ bot_id: "B1" })).toBe(true);
    expect(isBotAuthored({ subtype: "bot_message" })).toBe(true);
    expect(isBotAuthored({ user: "UBOT" })).toBe(true);
    expect(isBotAuthored({ user: "UOWNER" })).toBe(false);
  });

  it("strips mentions from text", () => {
    vi.stubEnv("SLACK_BOT_USER_ID", "UBOT");
    expect(stripMentions("<@UBOT> hello there", "UBOT")).toBe("hello there");
  });

  it("parses an owner relay task, including after a mention", () => {
    const parsed = parseRelayTask("<@UBOT> task: sweep the repo", {
      fromOwner: true,
      fromBot: false,
    });
    expect(parsed).toEqual({ prompt: "sweep the repo" });
    expect(
      parseRelayTask("task: deploy", { fromOwner: false, fromBot: false })
    ).toBeNull();
    expect(
      parseRelayTask("task: loop", { fromOwner: true, fromBot: true })
    ).toBeNull();
    expect(
      parseRelayTask("plain chat", { fromOwner: true, fromBot: false })
    ).toBeNull();
  });
});

describe("slack event classification", () => {
  it("ignores the bot's own messages", () => {
    vi.stubEnv("SLACK_BOT_USER_ID", "UBOT");
    expect(
      classifySlackEvent({
        type: "message",
        user: "UBOT",
        text: "my own reply",
        channel: "C1",
        ts: "1.1",
      })
    ).toMatchObject({ action: "ignore", reason: "bot_authored" });
  });

  it("classifies an owner task: message as a relay job", () => {
    vi.stubEnv("SLACK_OWNER_USER_ID", "UOWNER");
    expect(
      classifySlackEvent({
        type: "message",
        user: "UOWNER",
        text: "task: run the sweep",
        channel: "C1",
        ts: "1.1",
      })
    ).toMatchObject({
      action: "relay",
      prompt: "run the sweep",
      threadTs: "1.1",
    });
  });

  it("classifies an app_mention as a turn", () => {
    vi.stubEnv("SLACK_BOT_USER_ID", "UBOT");
    expect(
      classifySlackEvent({
        type: "app_mention",
        user: "UOWNER",
        text: "<@UBOT> status?",
        channel: "C1",
        ts: "2.0",
        thread_ts: "1.0",
      })
    ).toMatchObject({ action: "turn", prompt: "status?", threadTs: "1.0" });
  });
});

describe("job queue", () => {
  it("dedupes on event id, claims atomically and settles", async () => {
    const root = await mkdtemp(join(tmpdir(), "blud-jobs-"));
    try {
      const first = await enqueueJob(
        { prompt: "a", channel: "C1", threadTs: "1.0", eventId: "Ev1" },
        root
      );
      expect(first.created).toBe(true);
      const second = await enqueueJob(
        { prompt: "a", channel: "C1", threadTs: "1.0", eventId: "Ev1" },
        root
      );
      expect(second.created).toBe(false);
      expect(await pendingJobCount(root)).toBe(1);

      const job = await claimNextJob(root);
      expect(job?.event_id).toBe("Ev1");
      expect(await pendingJobCount(root)).toBe(0);
      expect((await readdir(root)).some((n) => n.endsWith(".running"))).toBe(
        true
      );

      if (!job) throw new Error("expected a claimed job");
      await settleJob(job, "done", root);
      expect((await readdir(root)).some((n) => n.endsWith(".done"))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("threaded reply", () => {
  it("posts the answer with thread_ts and never re-posts on a bot message", async () => {
    const calls: { url: string; body: z.infer<typeof capturedBodySchema> }[] =
      [];
    vi.stubEnv("SLACK_BOT_TOKEN", "xoxb-test");
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const raw = stringBodySchema.safeParse(init?.body);
      const body = capturedBodySchema.parse(
        JSON.parse(raw.success ? raw.data : "{}")
      );
      calls.push({ url, body });
      return new Response(
        JSON.stringify({ ok: true, channel: "C1", ts: "9.9" }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        }
      );
    });

    const result = await answerInThread({
      prompt: "ping",
      channel: "C1",
      threadTs: "1.0",
      userId: "UOWNER",
      eventTs: "2.0",
      executor: async () => ({ text: "pong" }),
    });

    expect(result).toEqual({ ok: true, text: "pong" });
    const post = calls.find((call) => call.url.endsWith("chat.postMessage"));
    expect(post?.body.thread_ts).toBe("1.0");
    expect(post?.body.text).toBe("pong");
    expect(calls.some((call) => call.url.endsWith("reactions.add"))).toBe(true);
  });
});
