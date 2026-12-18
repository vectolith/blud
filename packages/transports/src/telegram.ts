import type { InboundMessage, Transport } from "@blud/transport";
import { splitMessage } from "./slack-delivery.js";
import { safeEqual } from "./verify.js";

/**
 * Telegram bot transport: webhook in, Bot API out. Depends on @blud/transport
 * and nothing else in the workspace.
 */
export interface TelegramOptions {
  token: string;
  /** Set when the webhook is registered with secret_token. */
  webhookSecret?: string;
  apiBase?: string;
  /** Injectable for tests. */
  fetch?: typeof fetch;
}

interface TelegramUpdate {
  update_id?: number;
  message?: { message_id: number; text?: string; chat: { id: number }; from?: { id: number; username?: string } };
  edited_message?: { message_id: number; text?: string; chat: { id: number }; from?: { id: number; username?: string } };
}

export class TelegramTransport implements Transport {
  readonly id = "telegram";
  private readonly token: string;
  private readonly apiBase: string;
  private readonly webhookSecret?: string;
  private readonly fetcher: typeof fetch;

  constructor(options: TelegramOptions) {
    if (!options.token) throw new Error("telegram transport needs a bot token");
    this.token = options.token;
    this.apiBase = (options.apiBase ?? "https://api.telegram.org").replace(/\/+$/, "");
    if (options.webhookSecret) this.webhookSecret = options.webhookSecret;
    const baseFetch = options.fetch ?? fetch;
    this.fetcher = ((url: string, init: RequestInit = {}) => baseFetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(15000) })) as typeof fetch;
  }

  async verify(headers: Headers, _rawBody: string, _url: string): Promise<void> {
    // Fail closed: without a secret_token there is no way to tell Telegram
    // apart from anyone else who found the webhook URL.
    if (!this.webhookSecret) throw new Error("telegram: webhook secret not configured");
    const given = headers.get("x-telegram-bot-api-secret-token");
    if (!given || !safeEqual(given, this.webhookSecret)) throw new Error("telegram: bad secret token");
  }

  async parse(_headers: Headers, rawBody: string): Promise<InboundMessage[]> {
    const update = JSON.parse(rawBody) as TelegramUpdate;
    const message = update.message ?? update.edited_message;
    if (!message || typeof message.text !== "string" || message.text.length === 0) return [];
    return [
      {
        channel: this.id,
        externalId: "telegram:" + String(message.chat.id),
        replyTo: String(message.chat.id),
        roomId: String(message.chat.id),
        ...(typeof update.update_id === "number" ? { dedupeId: String(update.update_id) } : {}),
        ...(message.from ? { userId: String(message.from.id) } : {}),
        text: message.text,
        raw: update
      }
    ];
  }

  async send(replyTo: string, text: string): Promise<void> {
    // Telegram caps a message at 4096 chars; chunk rather than fail.
    for (const chunk of splitMessage(text, 4096)) {
      const response = await this.fetcher(this.apiBase + "/bot" + this.token + "/sendMessage", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: replyTo, text: chunk })
      });
      if (!response.ok) {
        const body = (await response.text()).slice(0, 65536);
        throw new Error("telegram send failed: " + response.status + " " + body.slice(0, 300));
      }
    }
  }

  /** Register the webhook at startup when the operator asks for it. */
  async setWebhook(url: string): Promise<void> {
    const response = await this.fetcher(this.apiBase + "/bot" + this.token + "/setWebhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url, ...(this.webhookSecret ? { secret_token: this.webhookSecret } : {}) })
    });
    if (!response.ok) throw new Error("telegram setWebhook failed: " + response.status);
  }
}
