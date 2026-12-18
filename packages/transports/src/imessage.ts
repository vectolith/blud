import { randomUUID, timingSafeEqual } from "node:crypto";
import type { InboundMessage, Transport } from "@blud/transport";

/**
 * iMessage transport backed by a self-hosted BlueBubbles server.
 *
 * BlueBubbles runs on a Mac that is signed into iMessage and exposes a REST
 * API plus webhooks. This adapter only talks to that server over HTTP, so the
 * runtime itself can stay on Linux: without a Mac running BlueBubbles (or a
 * Sendblue account, see sendblue.ts) there is nothing here that can send or
 * receive iMessage. Depends on @blud/transport and nothing else.
 */

type Env = Record<string, string | undefined>;

function readString(env: Env, name: string): string | undefined {
  const value = env[name]?.trim() ?? "";
  return value.length > 0 ? value : undefined;
}

export interface BlueBubblesEnvironment {
  serverUrl?: string;
  password?: string;
  webhookPassword?: string;
}

export function readBlueBubblesEnvironment(env: Env = process.env): BlueBubblesEnvironment {
  return {
    serverUrl: readString(env, "BLUEBUBBLES_SERVER_URL"),
    password: readString(env, "BLUEBUBBLES_PASSWORD"),
    webhookPassword: readString(env, "BLUEBUBBLES_WEBHOOK_PASSWORD")
  };
}

/** Both the server URL and the password are required to answer anything. */
export function hasBlueBubblesConfiguration(env: Env): boolean {
  const { serverUrl, password } = readBlueBubblesEnvironment(env);
  return Boolean(serverUrl && password);
}

export interface BlueBubblesOptions {
  /** Base URL of the BlueBubbles server, for example http://mac.local:1234 */
  serverUrl: string;
  /** The server password set in BlueBubbles settings. */
  password: string;
  /**
   * Optional password appended to the webhook URL. Defaults to the server
   * password, which is what BlueBubbles puts in the webhook it registers.
   */
  webhookPassword?: string;
  timeoutMs?: number;
  /** Injectable for tests. */
  fetch?: typeof fetch;
}

interface BlueBubblesChat {
  guid?: string;
  chatIdentifier?: string;
}

interface BlueBubblesMessageData {
  guid?: string;
  text?: string | null;
  isFromMe?: boolean;
  handle?: { address?: string; service?: string } | null;
  chats?: BlueBubblesChat[] | null;
  associatedMessageType?: string | null;
  associatedMessageGuid?: string | null;
  dateCreated?: number;
}

interface BlueBubblesWebhook {
  type?: string;
  data?: BlueBubblesMessageData;
}

function safeEqualString(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function passwordFromUrl(url: string): string | undefined {
  if (!url) return undefined;
  try {
    const value = new URL(url, "http://localhost").searchParams.get("password");
    return value && value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

export class BlueBubblesTransport implements Transport {
  readonly id = "imessage";
  private readonly serverUrl: string;
  private readonly password: string;
  private readonly webhookPassword?: string;
  private readonly timeoutMs: number;
  private readonly fetcher: typeof fetch;

  constructor(options: BlueBubblesOptions) {
    if (!options.serverUrl) throw new Error("bluebubbles transport needs BLUEBUBBLES_SERVER_URL");
    if (!options.password) throw new Error("bluebubbles transport needs BLUEBUBBLES_PASSWORD");
    this.serverUrl = options.serverUrl.replace(/\/+$/, "");
    this.password = options.password;
    // Empty string must not silently disable verification.
    this.webhookPassword = options.webhookPassword || options.password;
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.fetcher = options.fetch ?? fetch;
  }

  async verify(headers: Headers, _rawBody: string, url: string): Promise<void> {
    if (!this.webhookPassword) return;
    const supplied = passwordFromUrl(url) ?? headers.get("x-bluebubbles-password") ?? "";
    if (!safeEqualString(supplied, this.webhookPassword)) throw new Error("imessage: bad webhook password");
  }

  async parse(_headers: Headers, rawBody: string): Promise<InboundMessage[]> {
    let payload: BlueBubblesWebhook;
    try {
      payload = JSON.parse(rawBody) as BlueBubblesWebhook;
    } catch {
      return [];
    }

    const type = payload.type ?? "new-message";
    if (type !== "new-message" && type !== "message") return [];

    const data = payload.data;
    if (!data) return [];
    if (data.isFromMe === true) return [];

    // Tapbacks, edits and unsends arrive as new-message with an association.
    if (data.associatedMessageType || data.associatedMessageGuid) return [];

    const text = typeof data.text === "string" ? data.text.trim() : "";
    if (text.length === 0) return [];

    const chatGuid = (data.chats ?? []).find((chat) => chat.guid)?.guid ?? data.guid ?? "";
    if (chatGuid.length === 0) return [];

    const handle = data.handle?.address ?? data.handle?.service;
    return [
      {
        channel: this.id,
        externalId: "imessage:" + chatGuid,
        replyTo: chatGuid,
        roomId: chatGuid,
        ...(data.guid ? { dedupeId: data.guid } : {}),
        ...(handle ? { userId: handle } : {}),
        text,
        raw: payload
      }
    ];
  }

  async send(replyTo: string, text: string): Promise<void> {
    if (!replyTo) throw new Error("imessage send needs a chat GUID");
    const url = this.serverUrl + "/api/v1/message/text?password=" + encodeURIComponent(this.password);
    const body = {
      chatGuid: replyTo,
      tempGuid: "blud-" + randomUUID(),
      message: text,
      method: "apple-script"
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetcher(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      const raw = (await response.text()).slice(0, 262144);
      if (!response.ok) {
        throw new Error("imessage send failed: " + response.status + " " + raw.slice(0, 300));
      }
      const payload = raw.length > 0 ? (JSON.parse(raw) as { status?: number; message?: string }) : {};
      if (typeof payload.status === "number" && payload.status >= 400) {
        throw new Error("imessage send rejected: " + payload.status + " " + (payload.message ?? ""));
      }
    } finally {
      clearTimeout(timer);
    }
  }
}

export function createBlueBubblesTransport(
  env: Env,
  fetcher?: typeof fetch
): BlueBubblesTransport | undefined {
  if (!hasBlueBubblesConfiguration(env)) return undefined;
  const { serverUrl, password, webhookPassword } = readBlueBubblesEnvironment(env);
  return new BlueBubblesTransport({
    serverUrl: serverUrl ?? "",
    password: password ?? "",
    ...(webhookPassword ? { webhookPassword } : {}),
    ...(fetcher ? { fetch: fetcher } : {})
  });
}
