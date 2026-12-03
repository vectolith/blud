import { z } from "zod";
import { addReaction, postMessage, SlackApiError } from "@shared/slack/client";
import {
  isBotAuthored,
  parseRelayTask,
  stripMentions,
} from "@shared/slack/identity";
import {
  resolveTurnExecutor,
  type TurnExecutor,
} from "@shared/runtime/native-turn";

/** The subset of a Slack event this app acts on, validated at the boundary. */
export const slackEventSchema = z.object({
  type: z.string().optional(),
  subtype: z.string().optional(),
  user: z.string().optional(),
  bot_id: z.string().optional(),
  text: z.string().optional(),
  ts: z.string().optional(),
  thread_ts: z.string().optional(),
  channel: z.string().optional(),
  channel_type: z.string().optional(),
});

export type SlackEventLike = z.infer<typeof slackEventSchema>;

export type SlackEventDecision =
  | { action: "ignore"; reason: string }
  | {
      action: "relay" | "turn";
      prompt: string;
      channel: string;
      threadTs: string;
      userId: string;
      eventTs: string;
    };

/**
 * One place that decides what an inbound Slack event means, shared by the HTTP
 * route and the Socket Mode worker so both behave identically.
 */
export function classifySlackEvent(event: SlackEventLike): SlackEventDecision {
  if (event.subtype) {
    return { action: "ignore", reason: "subtype:" + event.subtype };
  }
  if (isBotAuthored(event)) {
    return { action: "ignore", reason: "bot_authored" };
  }
  const channel = event.channel;
  const eventTs = event.ts;
  const userId = event.user;
  if (!channel || !eventTs || !userId) {
    return { action: "ignore", reason: "missing_identifiers" };
  }
  const text = event.text ?? "";
  const threadTs = event.thread_ts ?? eventTs;

  const relay = parseRelayTask(text, {
    fromOwner: true,
    fromBot: isBotAuthored(event),
  });
  if (relay) {
    return {
      action: "relay",
      prompt: relay.prompt,
      channel,
      threadTs,
      userId,
      eventTs,
    };
  }

  if (event.type === "app_mention") {
    const prompt = stripMentions(text);
    if (!prompt) return { action: "ignore", reason: "empty_mention" };
    return { action: "turn", prompt, channel, threadTs, userId, eventTs };
  }

  if (event.type === "message" && event.channel_type === "im") {
    const prompt = stripMentions(text);
    if (!prompt) return { action: "ignore", reason: "empty_message" };
    return { action: "turn", prompt, channel, threadTs, userId, eventTs };
  }

  return {
    action: "ignore",
    reason: "unsupported:" + (event.type ?? "unknown"),
  };
}

function describeFailure(error: Error): string {
  if (error instanceof SlackApiError) return "Slack API error: " + error.code;
  return error.message;
}

function threadPostFailure(error: Error): void {
  console.error("[slack] thread post failed: " + describeFailure(error));
}

/**
 * Acknowledge in-thread, run one turn, post the answer as a threaded reply.
 * Never throws: failures are reported into the thread so a message is not left
 * looking ignored.
 */
export async function answerInThread(input: {
  prompt: string;
  channel: string;
  threadTs: string;
  userId: string;
  eventTs: string;
  executor?: TurnExecutor;
  acknowledge?: boolean;
}): Promise<{ ok: boolean; text?: string; error?: string }> {
  const executor = input.executor ?? resolveTurnExecutor();
  if (input.acknowledge ?? true) {
    try {
      await addReaction({
        channel: input.channel,
        timestamp: input.eventTs,
        name: "eyes",
      });
    } catch (error) {
      threadPostFailure(
        error instanceof Error ? error : new Error("Reaction failed")
      );
    }
  }
  try {
    const result = await executor({
      prompt: input.prompt,
      channel: input.channel,
      threadTs: input.threadTs,
      userId: input.userId,
    });
    const text = result.text.trim();
    if (text.length === 0)
      throw new Error("The native runtime produced no text");
    await postMessage({
      channel: input.channel,
      text,
      threadTs: input.threadTs,
    });
    return { ok: true, text };
  } catch (error) {
    const message =
      error instanceof Error ? describeFailure(error) : "Unknown error";
    try {
      await postMessage({
        channel: input.channel,
        text: "Turn failed: " + message,
        threadTs: input.threadTs,
      });
    } catch (postError) {
      threadPostFailure(
        postError instanceof Error ? postError : new Error("Reply post failed")
      );
    }
    return { ok: false, error: message };
  }
}
