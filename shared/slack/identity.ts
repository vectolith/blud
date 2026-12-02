/**
 * Slack identity rules: who the bot is, who the workspace owner is, and which
 * inbound messages must be ignored so the bot can never answer itself.
 */
import {
  slackAgentChannelId,
  slackBotUserId,
  slackOwnerUserId,
} from "@shared/slack/env";

const MENTION = /<@([A-Z0-9]+)>/gu;

export function botUserId(): string | null {
  return slackBotUserId() ?? null;
}

export function ownerUserId(): string | null {
  return slackOwnerUserId() ?? null;
}

export function agentChannelId(): string | null {
  return slackAgentChannelId() ?? null;
}

export function isOwner(userId: string | undefined | null): boolean {
  const owner = ownerUserId();
  if (!owner || !userId) return false;
  return owner === userId;
}

export function relayRejection(
  userId: string,
  channel: string
): "non_owner" | "wrong_channel" | null {
  if (!isOwner(userId)) return "non_owner";
  const allowedChannel = agentChannelId();
  return allowedChannel && allowedChannel !== channel ? "wrong_channel" : null;
}

export interface SlackMessageLike {
  user?: string;
  bot_id?: string;
  subtype?: string;
  text?: string;
}

/**
 * True for anything the bot itself (or another app) produced: bot_id present,
 * a bot_message subtype, or a user id matching the bot user.
 */
export function isBotAuthored(message: SlackMessageLike): boolean {
  if (message.bot_id) return true;
  if (message.subtype === "bot_message") return true;
  const bot = botUserId();
  if (!bot) return false;
  return message.user === bot;
}

/**
 * Strip every <@BOTID> mention and collapse leftover whitespace.
 *
 * The mention pattern is escaped so a user id can never inject regex syntax and
 * the optional trailing whitespace stays a whitespace match instead of "s*".
 */
export function stripMentions(text: string, userId?: string | null): string {
  const withoutMentions = userId
    ? text.replace(new RegExp("<@" + userId + ">\\s*", "gu"), "")
    : text;
  return withoutMentions.replace(MENTION, "").replace(/\s+/gu, " ").trim();
}

export interface RelayTask {
  prompt: string;
}

const RELAY_PREFIX = /^task\s*:\s*/iu;

/**
 * Cross-box relay: a message from the owner that starts with "task:" (after any
 * leading @mention) is a queued job for this box.
 */
export function parseRelayTask(
  text: string | undefined,
  options: { fromOwner: boolean; fromBot: boolean }
): RelayTask | null {
  if (!text) return null;
  if (!options.fromOwner) return null;
  if (options.fromBot) return null;
  const stripped = stripMentions(text);
  if (!RELAY_PREFIX.test(stripped)) return null;
  const cleaned = stripped.replace(RELAY_PREFIX, "").trim();
  if (cleaned.length === 0) return null;
  return { prompt: cleaned };
}
