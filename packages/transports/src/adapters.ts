import { createHash, createPrivateKey, createPublicKey, createSign, verify as cryptoVerify } from "node:crypto";
import { hmacSha1Base64, hmacSha256Base64, hmacSha256Hex, safeEqual, verifyHmacHex, verifyJwt } from "./verify.js";
import type { ChannelAdapter, InboundMessage } from "@blud/transport";
import { hasSendblueConfiguration } from "./sendblue/env.js";
import { SendblueTransport } from "./sendblue.js";
import { createBlueBubblesTransport } from "./imessage.js";
import { SlackEventsTransport } from "./slack-events.js";
import { splitMessage } from "./slack-delivery.js";
import { TelegramTransport } from "./telegram.js";

type Env = Record<string, string | undefined>;

export interface BuildAdaptersOptions {
  /** Injectable for tests; threaded to every adapter that calls out. */
  fetch?: typeof fetch;
}

function need(env: Env, name: string): string {
  const value = env[name];
  if (!value || value.trim().length === 0) throw new Error("channel not configured: set " + name);
  return value;
}

/** True when every named variable is present and non-blank. */
function configured(env: Env, ...names: string[]): boolean {
  return names.every((name) => (env[name] ?? "").trim().length > 0);
}

async function readTextCapped(response: Response, maxBytes = 256 * 1024): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    return text.slice(0, maxBytes);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    if (text.length > maxBytes) {
      await reader.cancel().catch(() => undefined);
      break;
    }
  }
  return text.slice(0, maxBytes);
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const text = await readTextCapped(response);
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { raw: text };
  }
}

function postJson(
  fetcher: typeof fetch,
  url: string,
  body: unknown,
  headers: Record<string, string> = {}
): Promise<Response> {
  return fetcher(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000)
  });
}

/** Wrap a fetcher so every adapter call has a timeout. */
function withTimeout(fetcher: typeof fetch): typeof fetch {
  return ((url: string, init: RequestInit = {}) =>
    fetcher(url, { ...init, signal: init.signal ?? AbortSignal.timeout(15_000) })) as typeof fetch;
}

/* ---------------------------------------------------------------- Discord */

/**
 * Discord interactions: Ed25519-signed slash commands.
 *
 * The interaction must be answered within 3 seconds or Discord shows
 * "application did not respond", and a turn takes longer than that, so
 * ack() answers type 5 (deferred channel message) immediately and the
 * runtime still processes the message. send() then edits the original
 * interaction response (PATCH .../webhooks/{app}/{token}/messages/@original)
 * with the first chunk and posts followups for the rest. The interaction
 * token travels inside replyTo; it is valid for 15 minutes.
 *
 * allowed_mentions {parse: []} on every send: model output must never be
 * able to ping @everyone/@here or roles.
 */
const DISCORD_LIMIT = 2000;

interface DiscordReplyTarget {
  applicationId?: string;
  token?: string;
  channelId: string;
}

function discordAdapter(env: Env, fetcher: typeof fetch): ChannelAdapter {
  const keyCache = new Map<string, ReturnType<typeof createPublicKey>>();

  const publicKey = () => {
    const hex = need(env, "DISCORD_PUBLIC_KEY");
    const cached = keyCache.get(hex);
    if (cached) return cached;
    const prefix = Buffer.from("302a300506032b6570032100", "hex");
    const key = createPublicKey({ key: Buffer.concat([prefix, Buffer.from(hex, "hex")]), format: "der", type: "spki" });
    keyCache.set(hex, key);
    return key;
  };

  const parseTarget = (replyTo: string): DiscordReplyTarget => {
    try {
      const parsed = JSON.parse(replyTo) as DiscordReplyTarget;
      if (parsed && typeof parsed.channelId === "string") return parsed;
    } catch {
      /* plain channel id from an older payload */
    }
    return { channelId: replyTo };
  };

  return {
    id: "discord",
    async verify(headers, rawBody) {
      const signature = headers.get("x-signature-ed25519");
      const timestamp = headers.get("x-signature-timestamp");
      if (!signature || !timestamp) throw new Error("missing discord signature headers");
      // Replay window: the signature covers the timestamp, so an old
      // captured interaction must not verify forever.
      const age = Math.abs(Date.now() / 1000 - Number(timestamp));
      if (!Number.isFinite(age) || age > 60 * 5) throw new Error("discord request timestamp out of range");
      const ok = cryptoVerify(null, Buffer.from(timestamp + rawBody, "utf8"), publicKey(), Buffer.from(signature, "hex"));
      if (!ok) throw new Error("discord signature mismatch");
    },
    handshake(rawBody) {
      const payload = JSON.parse(rawBody) as { type?: number };
      // type 1 is Discord's PING; the HTTP interaction must answer with PONG.
      return payload.type === 1 ? { type: 1 } : undefined;
    },
    ack(rawBody) {
      const payload = JSON.parse(rawBody) as { type?: number };
      // type 2 is an application command: defer now, answer by editing
      // the original response once the turn finishes.
      if (payload.type === 2) return { body: { type: 5 }, process: true };
      return undefined;
    },
    async parse(_headers, rawBody) {
      const payload = JSON.parse(rawBody) as {
        id?: string;
        type?: number;
        application_id?: string;
        token?: string;
        channel_id?: string;
        guild_id?: string;
        member?: { user?: { id?: string } };
        user?: { id?: string };
        data?: { name?: string; options?: { name?: string; value?: string }[] };
      };
      if (payload.type !== 2) return [];
      const prompt = payload.data?.options?.find((option) => option.name === "prompt")?.value;
      if (!prompt) return [];
      const channelId = payload.channel_id ?? "";
      const target: DiscordReplyTarget = {
        channelId,
        ...(payload.application_id ? { applicationId: payload.application_id } : {}),
        ...(payload.token ? { token: payload.token } : {})
      };
      return [
        {
          channel: "discord",
          externalId: "discord:" + channelId,
          replyTo: JSON.stringify(target),
          roomId: channelId,
          ...(payload.id ? { dedupeId: payload.id } : {}),
          text: prompt,
          // Guild interactions carry member.user; DMs carry user.
          ...((payload.member?.user?.id ?? payload.user?.id)
            ? { userId: payload.member?.user?.id ?? payload.user?.id }
            : {})
        }
      ];
    },
    async send(replyTo, text) {
      const target = parseTarget(replyTo);
      const chunks = splitMessage(text, DISCORD_LIMIT);
      if (chunks.length === 0) return;

      if (target.applicationId && target.token) {
        const webhook =
          "https://discord.com/api/v10/webhooks/" +
          encodeURIComponent(target.applicationId) +
          "/" +
          encodeURIComponent(target.token);
        const [first, ...rest] = chunks as [string, ...string[]];
        const edited = await fetcher(webhook + "/messages/@original", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ content: first, allowed_mentions: { parse: [] } })
        });
        if (!edited.ok) throw new Error("discord edit original response failed: " + edited.status);
        for (const chunk of rest) {
          const followup = await postJson(fetcher, webhook, {
            content: chunk,
            allowed_mentions: { parse: [] }
          });
          if (!followup.ok) throw new Error("discord followup failed: " + followup.status);
        }
        return;
      }

      // No interaction handle (should not happen for parsed messages):
      // fall back to plain channel messages with the bot token.
      const token = need(env, "DISCORD_BOT_TOKEN");
      for (const chunk of chunks) {
        const response = await postJson(
          fetcher,
          "https://discord.com/api/v10/channels/" + target.channelId + "/messages",
          { content: chunk, allowed_mentions: { parse: [] } },
          { authorization: "Bot " + token }
        );
        if (!response.ok) throw new Error("discord send failed: " + response.status);
      }
    }
  };
}

/* ------------------------------------------------------------ Google Chat */

async function googleServiceToken(env: Env, fetcher: typeof fetch, scope: string): Promise<string> {
  const raw = need(env, "GOOGLE_CHAT_SERVICE_ACCOUNT_JSON");
  const account = JSON.parse(raw) as { client_email?: string; private_key?: string; token_uri?: string };
  if (!account.client_email || !account.private_key) throw new Error("service account json missing client_email/private_key");

  const issuedAt = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const claims = Buffer.from(
    JSON.stringify({
      iss: account.client_email,
      scope,
      aud: account.token_uri ?? "https://oauth2.googleapis.com/token",
      iat: issuedAt,
      exp: issuedAt + 3600
    })
  ).toString("base64url");

  const signer = createSign("RSA-SHA256");
  signer.update(header + "." + claims);
  const signature = signer.sign(createPrivateKey(account.private_key)).toString("base64url");

  const response = await fetcher(account.token_uri ?? "https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: header + "." + claims + "." + signature
    })
  });
  const payload = JSON.parse(await readTextCapped(response)) as { access_token?: string };
  if (!payload.access_token) throw new Error("google token exchange failed");
  return payload.access_token;
}

function googleChatAdapter(env: Env, fetcher: typeof fetch): ChannelAdapter {
  return {
    id: "google-chat",
    async verify(headers) {
      const authorization = headers.get("authorization") ?? "";
      const token = authorization.replace(/^Bearer\s+/i, "");
      if (!token) throw new Error("missing google chat bearer token");
      // Audience is required, not optional: without it any Google-signed
      // token for any project would verify. Registration requires
      // GOOGLE_CHAT_AUDIENCE, and need() fails closed if it disappears.
      await verifyJwt(token, "https://www.googleapis.com/oauth2/v1/certs", {
        audience: need(env, "GOOGLE_CHAT_AUDIENCE"),
        issuer: "chat@system.gserviceaccount.com",
        fetch: fetcher
      });
    },
    async parse(_headers, rawBody) {
      const payload = JSON.parse(rawBody) as {
        type?: string;
        eventId?: string;
        message?: {
          name?: string;
          text?: string;
          sender?: { name?: string; displayName?: string };
          thread?: { name?: string };
        };
        space?: { name?: string };
      };
      const text = payload.message?.text;
      const space = payload.space?.name;
      if (!text || !space) return [];
      const thread = payload.message?.thread?.name ?? space;
      const dedupeId = payload.message?.name ?? payload.eventId;
      return [
        {
          channel: "google-chat",
          externalId: "google-chat:" + thread,
          replyTo: JSON.stringify({ space, thread }),
          roomId: space,
          threadId: thread,
          ...(dedupeId ? { dedupeId } : {}),
          text,
          ...(payload.message?.sender?.name ? { userId: payload.message.sender.name } : {})
        }
      ];
    },
    async send(replyTo, text) {
      const target = JSON.parse(replyTo) as { space: string; thread?: string };
      const token = await googleServiceToken(env, fetcher, "https://www.googleapis.com/auth/chat.bot");
      const url =
        "https://chat.googleapis.com/v1/" +
        target.space.replace(/^spaces\//, "spaces/") +
        "/messages?messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD";
      const body: Record<string, unknown> = { text };
      if (target.thread) body.thread = { name: target.thread };
      const response = await postJson(fetcher, url, body, { authorization: "Bearer " + token });
      if (!response.ok) throw new Error("google chat send failed: " + response.status);
    }
  };
}

/* ---------------------------------------------------------- Microsoft Teams */

async function botFrameworkToken(env: Env, fetcher: typeof fetch): Promise<string> {
  const appId = need(env, "TEAMS_APP_ID");
  const password = need(env, "TEAMS_APP_PASSWORD");
  const response = await fetcher("https://login.microsoftonline.com/botframework.com/oauth2/v2.0/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: appId,
      client_secret: password,
      scope: "https://api.botframework.com/.default"
    })
  });
  const payload = JSON.parse(await readTextCapped(response)) as { access_token?: string };
  if (!payload.access_token) throw new Error("bot framework token exchange failed");
  return payload.access_token;
}

/** Bot Framework's JWKS (the openid-configuration document points here). */
export const TEAMS_JWKS_URL = "https://login.botframework.com/v1/.well-known/keys";


/**
 * Teams serviceUrl must be https on a real Bot Framework / Teams
 * Connector host (SSRF guard: the URL is attacker-influenced in the
 * activity payload and we POST to it with a bearer token).
 * Real values: *.botframework.com (api/directline/webchat, regional
 * directline hosts) and smba.trafficmanager.net — regional Teams
 * variants are PATH segments on that one host (/amer, /emea, /apac,
 * /teams), not subdomains, so *.trafficmanager.net is deliberately
 * NOT allowed (anyone can register an Azure Traffic Manager profile).
 * The three government-cloud connector hosts are exact-match only.
 */
const TEAMS_SERVICE_HOSTS = new Set([
  "smba.trafficmanager.net",
  "smba.infra.gcc.teams.microsoft.com",
  "smba.infra.gov.teams.microsoft.us",
  "smba.infra.dod.teams.microsoft.us"
]);

export function isBotFrameworkServiceUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password || url.port) return false;
    const host = url.hostname.toLowerCase();
    return (
      host === "botframework.com" ||
      host.endsWith(".botframework.com") ||
      TEAMS_SERVICE_HOSTS.has(host)
    );
  } catch {
    return false;
  }
}

function teamsAdapter(env: Env, fetcher: typeof fetch): ChannelAdapter {
  return {
    id: "ms-teams",
    async verify(headers) {
      const authorization = headers.get("authorization") ?? "";
      const token = authorization.replace(/^Bearer\s+/i, "");
      if (!token) throw new Error("missing teams bearer token");
      // Audience is our app id, always: a Bot Framework token minted for
      // another bot must not verify here. exp is mandatory in verifyJwt.
      await verifyJwt(token, TEAMS_JWKS_URL, {
        issuer: "https://api.botframework.com",
        audience: need(env, "TEAMS_APP_ID"),
        fetch: fetcher
      });
    },
    async parse(_headers, rawBody) {
      const activity = JSON.parse(rawBody) as {
        id?: string;
        type?: string;
        text?: string;
        serviceUrl?: string;
        channelId?: string;
        conversation?: { id?: string };
        from?: { id?: string };
      };
      if (activity.type !== "message" || !activity.text || !activity.conversation?.id) return [];
      if (!isBotFrameworkServiceUrl(activity.serviceUrl ?? "")) return [];
      const conversationId = activity.conversation.id;
      return [
        {
          channel: "ms-teams",
          externalId: "ms-teams:" + conversationId,
          replyTo: JSON.stringify({ serviceUrl: activity.serviceUrl ?? "", conversationId }),
          roomId: conversationId,
          ...(activity.id ? { dedupeId: activity.id } : {}),
          text: activity.text,
          ...(activity.from?.id ? { userId: activity.from.id } : {})
        }
      ];
    },
    async send(replyTo, text) {
      const target = JSON.parse(replyTo) as { serviceUrl: string; conversationId: string };
      if (!target.serviceUrl) throw new Error("teams reply is missing serviceUrl");
      if (!isBotFrameworkServiceUrl(target.serviceUrl)) throw new Error("teams serviceUrl is not a Bot Framework host");
      const token = await botFrameworkToken(env, fetcher);
      const url =
        target.serviceUrl.replace(/\/+$/, "") +
        "/v3/conversations/" +
        encodeURIComponent(target.conversationId) +
        "/activities";
      const response = await postJson(fetcher, url, { type: "message", text }, { authorization: "Bearer " + token });
      if (!response.ok) throw new Error("teams send failed: " + response.status);
    }
  };
}

/* --------------------------------------------------------------- WhatsApp */

const WHATSAPP_LIMIT = 4096;

function whatsappAdapter(env: Env, fetcher: typeof fetch): ChannelAdapter {
  return {
    id: "whatsapp",
    async verify(headers, rawBody) {
      const secret = need(env, "WHATSAPP_APP_SECRET");
      const provided = headers.get("x-hub-signature-256") ?? "";
      const expected = "sha256=" + hmacSha256Hex(secret, rawBody);
      if (!safeEqual(expected, provided)) throw new Error("whatsapp signature mismatch");
    },
    async parse(_headers, rawBody) {
      const payload = JSON.parse(rawBody) as {
        entry?: {
          changes?: { value?: { messages?: { from?: string; id?: string; text?: { body?: string } }[] } }[];
        }[];
      };
      const out: InboundMessage[] = [];
      for (const entry of payload.entry ?? []) {
        for (const change of entry.changes ?? []) {
          for (const message of change.value?.messages ?? []) {
            const text = message.text?.body;
            if (!text || !message.from) continue;
            out.push({
              channel: "whatsapp",
              externalId: "whatsapp:" + message.from,
              replyTo: message.from,
              roomId: message.from,
              ...(message.id ? { dedupeId: message.id } : {}),
              text,
              userId: message.from
            });
          }
        }
      }
      return out;
    },
    async send(replyTo, text) {
      const token = need(env, "WHATSAPP_TOKEN");
      const phoneId = need(env, "WHATSAPP_PHONE_ID");
      for (const chunk of splitMessage(text, WHATSAPP_LIMIT)) {
        const response = await postJson(
          fetcher,
          "https://graph.facebook.com/v20.0/" + phoneId + "/messages",
          { messaging_product: "whatsapp", to: replyTo, type: "text", text: { body: chunk } },
          { authorization: "Bearer " + token }
        );
        if (!response.ok) throw new Error("whatsapp send failed: " + response.status);
      }
    }
  };
}

/* ----------------------------------------------------------------- Twilio */

/**
 * Twilio posts form-urlencoded bodies and signs
 * URL + sorted(key+value...) with HMAC-SHA1. The URL must be the public
 * URL Twilio was configured with; the runtime reconstructs it (see
 * webhookUrl in server.ts: BLUD_PUBLIC_URL, else forwarded proto/host
 * when BLUD_TRUST_PROXY=1, else http://host).
 */
function twilioAdapter(env: Env, fetcher: typeof fetch): ChannelAdapter {
  return {
    id: "twilio",
    async verify(headers, rawBody, url) {
      const authToken = need(env, "TWILIO_AUTH_TOKEN");
      const provided = headers.get("x-twilio-signature") ?? "";
      const params = [...new URLSearchParams(rawBody).entries()].sort(([a], [b]) => a.localeCompare(b));
      const payload = url + params.map(([key, value]) => key + value).join("");
      const expected = hmacSha1Base64(authToken, payload);
      if (!safeEqual(expected, provided)) throw new Error("twilio signature mismatch");
    },
    async parse(_headers, rawBody) {
      const params = new URLSearchParams(rawBody);
      const text = params.get("Body");
      const from = params.get("From");
      if (!text || !from) return [];
      const messageSid = params.get("MessageSid") ?? params.get("SmsMessageSid");
      return [
        {
          channel: "twilio",
          externalId: "twilio:" + from,
          replyTo: from,
          roomId: from,
          ...(messageSid ? { dedupeId: messageSid } : {}),
          text,
          userId: from
        }
      ];
    },
    async send(replyTo, text) {
      const sid = need(env, "TWILIO_ACCOUNT_SID");
      const token = need(env, "TWILIO_AUTH_TOKEN");
      const from = need(env, "TWILIO_FROM");
      const response = await fetcher("https://api.twilio.com/2010-04-01/Accounts/" + sid + "/Messages.json", {
        method: "POST",
        headers: {
          authorization: "Basic " + Buffer.from(sid + ":" + token, "utf8").toString("base64"),
          "content-type": "application/x-www-form-urlencoded"
        },
        body: new URLSearchParams({ To: replyTo, From: from, Body: text })
      });
      if (!response.ok) throw new Error("twilio send failed: " + response.status);
    }
  };
}

/* ----------------------------------------------------------------- Linear */

/**
 * Linear issue/comment events. Only create/update trigger a turn —
 * removals and other resource types are noise the agent cannot act on.
 * Replies are comments on the issue (for comment events, the parent
 * issue, not the comment itself).
 */
function linearAdapter(env: Env, fetcher: typeof fetch): ChannelAdapter {
  // Self-loop guard identity. LINEAR_SELF_USER_ID / LINEAR_BOT_USER_ID
  // override; otherwise auto-resolve the API key's viewer id once
  // (cached for the adapter's lifetime; a failed lookup is retried
  // after a cooldown, never per-event, and never blocks a parse —
  // the guard is simply inactive until a lookup succeeds).
  let selfIdCache: string | undefined;
  let selfIdInFlight: Promise<string | undefined> | undefined;
  let selfIdRetryAt = 0;
  const resolveSelfId = async (): Promise<string> => {
    const override = (env.LINEAR_SELF_USER_ID ?? env.LINEAR_BOT_USER_ID ?? "").trim();
    if (override) return override;
    if (selfIdCache) return selfIdCache;
    const apiKey = (env.LINEAR_API_KEY ?? "").trim();
    if (!apiKey || Date.now() < selfIdRetryAt) return "";
    selfIdInFlight ??= (async () => {
      try {
        const response = await fetcher("https://api.linear.app/graphql", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: apiKey },
          body: JSON.stringify({ query: "query { viewer { id } }" }),
          signal: AbortSignal.timeout(5_000)
        });
        const payload = (await readJson(response)) as {
          data?: { viewer?: { id?: string } };
        };
        const id = payload.data?.viewer?.id;
        if (response.ok && typeof id === "string" && id.length > 0) {
          selfIdCache = id;
          return id;
        }
      } catch {
        // Fall through to the retry cooldown below.
      }
      selfIdRetryAt = Date.now() + 5 * 60_000;
      return undefined;
    })().finally(() => {
      selfIdInFlight = undefined;
    });
    return (await selfIdInFlight) ?? "";
  };
  return {
    id: "linear",
    async verify(headers, rawBody) {
      // need() fails closed: an unconfigured secret must never HMAC with "".
      verifyLinearSignature(need(env, "LINEAR_WEBHOOK_SECRET"), rawBody, headers.get("linear-signature"));
    },
    async parse(headers, rawBody) {
      const payload = JSON.parse(rawBody) as {
        action?: string;
        type?: string;
        createdAt?: string;
        actor?: { id?: string };
        data?: {
          id?: string;
          identifier?: string;
          title?: string;
          description?: string;
          body?: string;
          issueId?: string;
          creatorId?: string;
          userId?: string;
        };
      };
      if (payload.action !== "create" && payload.action !== "update") return [];
      const data = payload.data;
      if (!data?.id) return [];

      let issueId: string;
      let text: string;
      if (payload.type === "Comment") {
        if (!data.body) return [];
        issueId = data.issueId ?? data.id;
        text = "Linear comment " + payload.action + ": " + data.body;
      } else if (payload.type === "Issue" || payload.type === undefined) {
        issueId = data.id;
        const summary = [data.identifier, data.title, data.description].filter(Boolean).join(" — ");
        if (!summary) return [];
        text = "Linear " + payload.action + ": " + summary;
      } else {
        return [];
      }

      // Self-actor loop guard: our own comments/issues (actor is the
      // bot/self id — env override or auto-resolved viewer) must not
      // trigger another turn. Only resolve when an actor is present:
      // actor-less events cannot be our own webhook echo.
      const selfId = payload.actor?.id ? await resolveSelfId() : "";
      if (selfId && payload.actor?.id === selfId) return [];
      if (payload.actor && (payload.actor as { isBot?: boolean }).isBot === true && selfId && data.creatorId === selfId) return [];
      // The actor is who caused the event; creator/user ids are fallbacks
      // for payload shapes that omit it. No id means no allowlist pass.
      const sender = payload.actor?.id ?? data.creatorId ?? data.userId;
      // Linear-Delivery is the per-delivery UUID; without it, fall back to
      // a composite that still distinguishes distinct updates.
      const dedupeId =
        headers.get("linear-delivery") ??
        "linear:" +
          (payload.type ?? "Issue") +
          ":" +
          data.id +
          ":" +
          payload.action +
          ":" +
          (payload.createdAt ?? createHash("sha256").update(rawBody).digest("hex").slice(0, 16));
      return [
        {
          channel: "linear",
          externalId: "linear:" + issueId,
          replyTo: issueId,
          roomId: issueId,
          dedupeId,
          text,
          ...(sender ? { userId: sender } : {})
        }
      ];
    },
    async send(replyTo, text) {
      const apiKey = need(env, "LINEAR_API_KEY");
      const response = await postJson(
        fetcher,
        "https://api.linear.app/graphql",
        {
          query: "mutation($issueId: String!, $body: String!) { commentCreate(input: { issueId: $issueId, body: $body }) { success } }",
          variables: { issueId: replyTo, body: text }
        },
        { authorization: apiKey }
      );
      const payload = await readJson(response);
      // GraphQL reports failures in a 200 body: errors[] and success:false
      // are both send failures, not silent drops.
      const errors = payload.errors;
      if (response.status >= 300 || (Array.isArray(errors) && errors.length > 0)) {
        throw new Error("linear send failed: " + JSON.stringify(payload));
      }
      const data = payload.data as { commentCreate?: { success?: boolean } } | undefined;
      if (data?.commentCreate && data.commentCreate.success === false) {
        throw new Error("linear send failed: commentCreate success=false");
      }
    }
  };
}

export function verifyLinearSignature(secret: string, rawBody: string, header: string | null): void {
  if (!secret || secret.trim().length === 0) throw new Error("channel not configured: set LINEAR_WEBHOOK_SECRET");
  if (!header) throw new Error("missing linear signature");
  verifyHmacHex(secret, rawBody, header);
}

/**
 * Adapters register only when their credentials are present. An adapter
 * that cannot verify or send must not exist at all: webhooks for it get a
 * 404 instead of reaching a verify() with missing secrets. The channel
 * registry still lists every channel for the console; registration here
 * is about what can actually receive traffic.
 *
 * Registration requirements that changed in Batch 3 (fail-closed):
 * - google-chat now also requires GOOGLE_CHAT_AUDIENCE.
 * - telegram registers when TELEGRAM_BOT_TOKEN + TELEGRAM_WEBHOOK_SECRET
 *   are set (it was previously dead code).
 * WhatsApp additionally needs WHATSAPP_VERIFY_TOKEN for Meta's GET
 * handshake; without it the handshake fails closed but POSTs still work.
 */
export function buildAdapters(env: Env, options: BuildAdaptersOptions = {}): Map<string, ChannelAdapter> {
  const fetcher = withTimeout(options.fetch ?? fetch);
  const adapters: ChannelAdapter[] = [];
  if (configured(env, "SLACK_SIGNING_SECRET", "SLACK_BOT_TOKEN")) {
    adapters.push(
      new SlackEventsTransport({
        botToken: need(env, "SLACK_BOT_TOKEN"),
        signingSecret: need(env, "SLACK_SIGNING_SECRET"),
        ...(env.SLACK_BOT_USER_ID?.trim() ? { botUserId: env.SLACK_BOT_USER_ID.trim() } : {}),
        fetch: fetcher
      })
    );
  }
  if (configured(env, "GOOGLE_CHAT_SERVICE_ACCOUNT_JSON", "GOOGLE_CHAT_AUDIENCE")) {
    adapters.push(googleChatAdapter(env, fetcher));
  }
  if (configured(env, "DISCORD_PUBLIC_KEY", "DISCORD_BOT_TOKEN")) adapters.push(discordAdapter(env, fetcher));
  if (configured(env, "TEAMS_APP_ID", "TEAMS_APP_PASSWORD")) adapters.push(teamsAdapter(env, fetcher));
  if (configured(env, "WHATSAPP_APP_SECRET", "WHATSAPP_TOKEN", "WHATSAPP_PHONE_ID")) {
    adapters.push(whatsappAdapter(env, fetcher));
  }
  if (configured(env, "TWILIO_AUTH_TOKEN", "TWILIO_ACCOUNT_SID", "TWILIO_FROM")) {
    adapters.push(twilioAdapter(env, fetcher));
  }
  if (configured(env, "LINEAR_WEBHOOK_SECRET", "LINEAR_API_KEY")) adapters.push(linearAdapter(env, fetcher));
  if (configured(env, "TELEGRAM_BOT_TOKEN", "TELEGRAM_WEBHOOK_SECRET")) {
    adapters.push(
      new TelegramTransport({
        token: need(env, "TELEGRAM_BOT_TOKEN"),
        webhookSecret: need(env, "TELEGRAM_WEBHOOK_SECRET"),
        fetch: fetcher
      })
    );
  }
  if (hasSendblueConfiguration(env)) adapters.push(new SendblueTransport({ env, fetch: fetcher }));
  const imessage = createBlueBubblesTransport(env, fetcher);
  if (imessage) adapters.push(imessage);
  return new Map(adapters.map((adapter) => [adapter.id, adapter]));
}

export { hmacSha256Base64 };
