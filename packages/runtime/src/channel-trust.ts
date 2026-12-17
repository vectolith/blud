/**
 * Who may talk to the agent over a messaging channel, and in what scope.
 *
 * A channel sender is not an account and never gets account privileges or
 * connection tokens. Each sender instead runs in a synthetic scope,
 * `channel:<channel>:<senderId>`, used as the session's accountId-like
 * owner: workspace, memories and session matching are isolated per
 * sender, so one sender cannot read or poison another sender's (or the
 * operator's, or any account's) state. The scope id contains colons, so
 * it can never collide with a generated account id (hex).
 *
 * Allowlists come from BLUD_CHANNEL_ALLOWLIST:
 *
 *   BLUD_CHANNEL_ALLOWLIST="slack:U123,U456;whatsapp:+15551234567;twilio:+15551234567"
 *
 * Groups are separated by ";", the channel id ends at the first ":", and
 * sender ids are comma-separated (sender ids may themselves contain ":",
 * e.g. Teams "29:..." ids). Sender ids are exactly what each adapter
 * reports as InboundMessage.userId: Slack/Discord/Telegram user ids,
 * Google Chat "users/<id>", Teams from.id, WhatsApp/Twilio/Sendblue phone
 * numbers, iMessage handle address, Linear actor id.
 *
 * When an allowlist is configured for a channel, only listed senders get
 * turns; everyone else is dropped silently (logged, no reply, so the
 * config is not leaked). When none is configured, current behavior is
 * preserved — any sender gets a turn in their own scope — and startup
 * logs a warning per enabled channel so the operator knows.
 *
 * SLACK_OWNER_USER_ID is honoured as a one-person Slack allowlist when
 * BLUD_CHANNEL_ALLOWLIST has no slack group (see slack/identity.ts).
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { ownerUserId } from "@blud/transports/slack/identity.js";

/** channel id -> allowed sender ids. Absent channel = no allowlist. */
export type ChannelAllowlist = Map<string, Set<string>>;

export function parseChannelAllowlist(env: Record<string, string | undefined> = process.env): ChannelAllowlist {
  const allowlist: ChannelAllowlist = new Map();
  for (const group of (env.BLUD_CHANNEL_ALLOWLIST ?? "").split(";")) {
    const trimmed = group.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(":");
    if (colon <= 0) continue;
    const channel = trimmed.slice(0, colon).trim().toLowerCase();
    const senders = trimmed
      .slice(colon + 1)
      .split(",")
      .map((sender) => sender.trim())
      .filter((sender) => sender.length > 0);
    if (!channel || senders.length === 0) continue;
    const existing = allowlist.get(channel) ?? new Set<string>();
    for (const sender of senders) existing.add(sender);
    allowlist.set(channel, existing);
  }
  // Legacy one-person Slack allowlist; explicit config wins.
  if (!allowlist.has("slack")) {
    const owner = env.SLACK_OWNER_USER_ID?.trim() || (env === process.env ? ownerUserId() : null);
    if (owner) allowlist.set("slack", new Set([owner]));
  }
  return allowlist;
}

/**
 * May this sender run a turn? No allowlist for the channel means yes
 * (with a startup warning); an allowlist means listed senders only, and
 * a message with no sender id never passes an allowlist.
 */
export function senderAllowed(
  allowlist: ChannelAllowlist,
  channel: string,
  userId: string | undefined
): boolean {
  const allowed = allowlist.get(channel);
  if (!allowed) return true;
  return userId !== undefined && allowed.has(userId);
}

/**
 * The isolated scope a channel turn runs in. Senders without an id
 * (adapter could not identify them) are scoped per thread, so unknown
 * senders at least cannot share state across conversations.
 */
export function channelScopeId(channel: string, userId: string | undefined, externalId: string): string {
  return "channel:" + channel + ":" + (userId ?? "thread:" + externalId);
}

/** True for synthetic channel scopes (never a real account id). */
export function isChannelScope(accountId: string | undefined): boolean {
  return accountId !== undefined && accountId.startsWith("channel:");
}
