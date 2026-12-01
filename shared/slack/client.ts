/**
 * Minimal Slack Web API client. Plain fetch, no SDK dependency.
 *
 * Every response is parsed with the schema for the method that produced it, so
 * callers only ever see fields that were actually validated. Tokens are read
 * from the shared Slack environment and are never logged.
 */
import { z } from "zod";
import { slackAppToken, slackBotToken } from "@shared/slack/env";

export const SLACK_API_BASE = "https://slack.com/api";

const okFields = {
  ok: z.literal(true),
  error: z.string().optional(),
};

export const slackMessageSchema = z.object({
  type: z.string().optional(),
  user: z.string().optional(),
  bot_id: z.string().optional(),
  subtype: z.string().optional(),
  text: z.string().optional(),
  ts: z.string().optional(),
  thread_ts: z.string().optional(),
  app_id: z.string().optional(),
});

export type SlackMessage = z.infer<typeof slackMessageSchema>;

const errorResponseSchema = z.object({
  error: z.string().optional(),
});

const authTestResponseSchema = z.object({
  ...okFields,
  team: z.string().optional(),
  team_id: z.string().optional(),
  user_id: z.string().optional(),
  bot_id: z.string().optional(),
  user: z.string().optional(),
});

const postMessageResponseSchema = z.object({
  ...okFields,
  channel: z.string().optional(),
  ts: z.string().optional(),
  message: slackMessageSchema.optional(),
});

const conversationsInfoResponseSchema = z.object({
  ...okFields,
  channel: z
    .object({
      id: z.string().optional(),
      name: z.string().optional(),
      is_member: z.boolean().optional(),
    })
    .optional(),
});

const conversationsHistoryResponseSchema = z.object({
  ...okFields,
  messages: z.array(slackMessageSchema).optional(),
});

interface PostMessagePayload {
  channel: string;
  text: string;
  unfurl_links: boolean;
  unfurl_media: boolean;
  thread_ts?: string;
}

interface ConversationsHistoryPayload {
  channel: string;
  limit: number;
  oldest?: string;
  latest?: string;
}

const openSocketResponseSchema = z.object({
  ...okFields,
  url: z.string().optional(),
});

export class SlackApiError extends Error {
  readonly method: string;
  readonly code: string;

  constructor(method: string, code: string) {
    super("Slack " + method + " failed: " + code);
    this.name = "SlackApiError";
    this.method = method;
    this.code = code;
  }
}

export interface SlackAuthIdentity {
  ok: true;
  team: string;
  teamId: string;
  userId: string;
  botId: string;
  user: string;
}

function bearerToken(kind: "bot" | "app"): string {
  const token = kind === "app" ? slackAppToken() : slackBotToken();
  if (!token) {
    throw new SlackApiError(
      "auth",
      kind === "app" ? "missing_slack_app_token" : "missing_slack_bot_token"
    );
  }
  return token;
}

async function call<Schema extends z.ZodType>(
  method: string,
  schema: Schema,
  body: string,
  kind: "bot" | "app" = "bot"
): Promise<z.output<Schema>> {
  const response = await fetch(SLACK_API_BASE + "/" + method, {
    method: "POST",
    headers: {
      authorization: "Bearer " + bearerToken(kind),
      "content-type": "application/json; charset=utf-8",
    },
    body,
  });
  if (!response.ok) {
    throw new SlackApiError(method, "http_" + String(response.status));
  }
  const raw: unknown = await response.json().catch(() => null);
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const failure = errorResponseSchema.safeParse(raw);
  throw new SlackApiError(
    method,
    failure.success
      ? (failure.data.error ?? "unknown_error")
      : "unparsable_response"
  );
}

export async function authTest(): Promise<SlackAuthIdentity> {
  const body = await call("auth.test", authTestResponseSchema, "{}");
  return {
    ok: true,
    team: body.team ?? "",
    teamId: body.team_id ?? "",
    userId: body.user_id ?? "",
    botId: body.bot_id ?? "",
    user: body.user ?? "",
  };
}

export async function postMessage(input: {
  channel: string;
  text: string;
  threadTs?: string;
  unfurlLinks?: boolean;
}): Promise<{ channel: string; ts: string; text: string }> {
  const payload: PostMessagePayload = {
    channel: input.channel,
    text: input.text,
    unfurl_links: input.unfurlLinks ?? false,
    unfurl_media: false,
  };
  if (input.threadTs !== undefined) {
    payload.thread_ts = input.threadTs;
  }
  const body = await call(
    "chat.postMessage",
    postMessageResponseSchema,
    JSON.stringify(payload)
  );
  return {
    channel: body.channel ?? input.channel,
    ts: body.ts ?? "",
    text: body.message?.text ?? input.text,
  };
}

export async function addReaction(input: {
  channel: string;
  timestamp: string;
  name: string;
}): Promise<void> {
  const payload = {
    channel: input.channel,
    timestamp: input.timestamp,
    name: input.name,
  };
  await call(
    "reactions.add",
    z.object({ ...okFields }),
    JSON.stringify(payload)
  );
}

export async function conversationsInfo(channel: string): Promise<{
  id: string;
  name: string;
  isMember: boolean;
}> {
  const body = await call(
    "conversations.info",
    conversationsInfoResponseSchema,
    JSON.stringify({ channel })
  );
  const info = body.channel;
  return {
    id: info?.id ?? channel,
    name: info?.name ?? "",
    isMember: info?.is_member === true,
  };
}

export async function conversationsHistory(input: {
  channel: string;
  limit?: number;
  oldest?: string;
  latest?: string;
}): Promise<SlackMessage[]> {
  const payload: ConversationsHistoryPayload = {
    channel: input.channel,
    limit: input.limit ?? 20,
  };
  if (input.oldest !== undefined) {
    payload.oldest = input.oldest;
  }
  if (input.latest !== undefined) {
    payload.latest = input.latest;
  }
  const body = await call(
    "conversations.history",
    conversationsHistoryResponseSchema,
    JSON.stringify(payload)
  );
  return body.messages ?? [];
}

/** Socket Mode: obtain a single-use WebSocket URL (needs the app-level xapp token). */
export async function openSocketUrl(): Promise<string> {
  const body = await call(
    "apps.connections.open",
    openSocketResponseSchema,
    "{}",
    "app"
  );
  const url = body.url;
  if (!url) {
    throw new SlackApiError("apps.connections.open", "missing_url");
  }
  return url;
}
