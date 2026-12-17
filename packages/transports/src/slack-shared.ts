import type { InboundMessage } from "@blud/transport";

/** Slack payload shapes we actually read. */
export interface SlackEnvelope {
  type?: string;
  challenge?: string;
  event_id?: string;
  team_id?: string;
  event?: {
    type?: string;
    subtype?: string;
    bot_id?: string;
    user?: string;
    text?: string;
    channel?: string;
    channel_type?: string;
    ts?: string;
    thread_ts?: string;
  };
}

export interface SlackNormaliseOptions {
  /** Our own bot user id: anything it authored is ignored so the bot cannot answer itself. */
  botUserId?: string;
}

const HANDLED = new Set(["app_mention", "message"]);

/**
 * One place where a Slack event becomes an InboundMessage, shared by the
 * Events API adapter and the Socket Mode adapter so both behave the same.
 *
 * Triggering: in a channel, only app_mention runs a turn — plain channel
 * messages are ignored (the bot does not answer unmentioned chatter). In
 * DMs (message with channel_type "im") every message runs a turn. Bots and
 * message subtypes are dropped either way.
 *
 * Addressing: replyTo/roomId is always the channel; threadId is the thread
 * to answer in. A channel mention is answered in a thread under the
 * mention (thread_ts ?? ts) and binds its session to that thread; a DM
 * binds to the DM channel so the conversation keeps one session, and is
 * answered top-level unless the user wrote in a DM thread.
 *
 * Dedupe is the runtime's job (channel + dedupeId): parse must stay pure,
 * because a delivery the runtime answers 429 (busy) will be retried by
 * Slack and must parse to the same message again.
 */
export function normaliseSlackEvent(envelope: SlackEnvelope, options: SlackNormaliseOptions = {}): InboundMessage[] {
  const event = envelope.event;
  if (!event || !event.type || !HANDLED.has(event.type)) return [];
  if (event.bot_id) return [];
  if (event.subtype) return []; // edits, joins, bot_message, file shares: not a turn
  if (options.botUserId && event.user === options.botUserId) return [];
  if (event.type === "message" && event.channel_type !== "im") return [];
  if (!event.channel) return [];

  let text = typeof event.text === "string" ? event.text : "";
  if (options.botUserId) {
    // The mention that summoned us is addressing, not content.
    text = text.split("<@" + options.botUserId + ">").join(" ");
  }
  text = text.replace(/[ \t]+/g, " ").trim();
  if (text.length === 0) return [];

  const isDm = event.type === "message";
  const threadId = isDm ? event.thread_ts : (event.thread_ts ?? event.ts);
  const externalId = isDm ? event.channel : event.channel + ":" + (threadId ?? event.ts ?? "");

  return [
    {
      channel: "slack",
      externalId,
      replyTo: event.channel,
      roomId: event.channel,
      ...(threadId ? { threadId } : {}),
      ...(envelope.event_id ? { dedupeId: envelope.event_id } : {}),
      ...(event.user ? { userId: event.user } : {}),
      text,
      raw: envelope
    }
  ];
}

/** Slack's timestamp: seconds, and a signature older than the window is a replay. */
export const REPLAY_WINDOW_SECONDS = 300;
