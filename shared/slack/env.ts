/**
 * Slack configuration.
 *
 * Values are resolved on every call instead of being captured at import time:
 * the Socket Mode worker runs for days, so a token rotated in the environment
 * must take effect on the next reconnect, and the test suite needs to stub a
 * per-test identity. Missing values resolve to undefined and callers fail closed.
 */
function readString(name: string): string | undefined {
  const raw = process.env[name];
  const trimmed = raw?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : undefined;
}

export function slackBotToken(): string | undefined {
  return readString("SLACK_BOT_TOKEN");
}

export function slackAppToken(): string | undefined {
  return readString("SLACK_APP_TOKEN");
}

export function slackSigningSecret(): string | undefined {
  return readString("SLACK_SIGNING_SECRET");
}

export function slackBotUserId(): string | undefined {
  return readString("SLACK_BOT_USER_ID");
}

export function slackOwnerUserId(): string | undefined {
  return readString("SLACK_OWNER_USER_ID");
}

export function slackAgentChannelId(): string | undefined {
  return readString("SLACK_AGENT_CHANNEL_ID");
}

export function slackDedupeDir(): string | undefined {
  return readString("BLUD_SLACK_DEDUPE_DIR");
}
