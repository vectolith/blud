import type { InboundMessage, Transport } from "@blud/transport";
import { readSendblueEnvironment, type SendblueEnvironment } from "./sendblue/env.js";
import { verifySendblueWebhook } from "./sendblue/signature.js";
import { splitMessage } from "./slack-delivery.js";

const SEND_MESSAGE_URL = "https://api.sendblue.com/api/send-message";

export interface SendblueTransportOptions {
  env?: SendblueEnvironment;
  fetch?: typeof fetch;
}

interface SendblueWebhook {
  event_type?: string;
  is_outbound?: boolean;
  status?: string;
  message_type?: string;
  message_handle?: string;
  id?: string;
  content?: string;
  from_number?: string;
  display_name?: string;
  contact_name?: string;
  sender_name?: string;
  name?: string;
  media_url?: string;
  attachments?: unknown[];
}

interface SendblueSendResponse {
  message_handle?: string;
  id?: string;
}

function required(value: string | undefined, name: string): string {
  if (!value) throw new Error("sendblue transport needs " + name);
  return value;
}

function retryDelay(value: string | null): number {
  if (!value) return 1000;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? 1000 : Math.max(0, date - Date.now());
}

export class SendblueTransport implements Transport {
  readonly id = "sendblue";
  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly fromNumber: string;
  private readonly webhookSecret: string;
  private readonly fetcher: typeof fetch;
  private attachmentsLogged = false;

  constructor(options: SendblueTransportOptions = {}) {
    const env = readSendblueEnvironment(options.env);
    this.apiKey = required(env.apiKey, "SENDBLUE_API_KEY");
    this.apiSecret = required(env.apiSecret, "SENDBLUE_API_SECRET");
    this.fromNumber = required(env.fromNumber, "SENDBLUE_FROM_NUMBER");
    this.webhookSecret = required(env.webhookSecret, "SENDBLUE_WEBHOOK_SECRET");
    const baseFetch = options.fetch ?? fetch;
    this.fetcher = ((url: string, init: RequestInit = {}) => baseFetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(15000) })) as typeof fetch;
  }

  async verify(headers: Headers, _rawBody: string, _url: string): Promise<void> {
    verifySendblueWebhook(headers, this.webhookSecret);
  }

  async parse(_headers: Headers, rawBody: string): Promise<InboundMessage[]> {
    const payload = JSON.parse(rawBody) as SendblueWebhook;
    if (
      payload.event_type && payload.event_type !== "receive" ||
      payload.is_outbound !== false ||
      payload.status !== "RECEIVED" ||
      payload.message_type !== "message"
    ) {
      return [];
    }

    const phone = payload.from_number;
    const text = payload.content;
    const messageId = payload.message_handle ?? payload.id;
    if (!phone || !text || !messageId) return [];

    if ((payload.media_url || (payload.attachments?.length ?? 0) > 0) && !this.attachmentsLogged) {
      this.attachmentsLogged = true;
      console.debug("sendblue: ignoring message attachments");
    }

    return [
      {
        // Channel is the transport id (allowlists key on it); the thread
        // is the sender, so a conversation keeps one session/memory.
        channel: this.id,
        externalId: "sendblue:" + phone,
        replyTo: phone,
        roomId: phone,
        dedupeId: messageId,
        userId: phone,
        text,
        raw: payload
      }
    ];
  }

  async send(replyTo: string, text: string, channel?: string): Promise<void> {
    const number = replyTo || channel;
    if (!number) throw new Error("sendblue: missing recipient number");

    for (const content of splitMessage(text)) {
      for (let attempt = 0; ; attempt += 1) {
        const response = await this.fetcher(SEND_MESSAGE_URL, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "sb-api-key-id": this.apiKey,
            "sb-api-secret-key": this.apiSecret
          },
          body: JSON.stringify({ from_number: this.fromNumber, number, content })
        });

        if (response.status === 429 && attempt < 3) {
          await new Promise((resolve) => setTimeout(resolve, Math.min(retryDelay(response.headers.get("retry-after")), 30000)));
          continue;
        }

        if (!response.ok) {
          const body = (await response.text()).slice(0, 65536);
          throw new Error("sendblue send failed: " + response.status + " " + body.slice(0, 300));
        }

        const payload = (await response.json()) as SendblueSendResponse;
        const messageId = payload.message_handle ?? payload.id;
        if (messageId) console.debug("sendblue message sent:", messageId);
        break;
      }
    }
  }
}

export { verifySendblueWebhook, SENDBLUE_WEBHOOK_SECRET_HEADER } from "./sendblue/signature.js";
