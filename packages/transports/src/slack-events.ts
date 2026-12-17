import type { InboundMessage, Transport } from "@blud/transport";
import { createHmac, timingSafeEqual } from "node:crypto";
import { normaliseSlackEvent, REPLAY_WINDOW_SECONDS, type SlackEnvelope } from "./slack-shared.js";
import { SlackDelivery } from "./slack-delivery.js";

/**
 * Slack Events API adapter: POST /api/slack/events (also /v1/webhooks/slack).
 *
 * verify() does the signing-secret check with a replay window, parse()
 * returns the normalised message (dedupeId = event_id; the runtime dedupes
 * redeliveries and acks before processing), and url_verification is
 * answered inline via handshake(). Triggering and addressing rules live
 * in slack-shared.ts: channel = app_mention only, DM = every message.
 */
export interface SlackEventsOptions {
  botToken: string;
  signingSecret: string;
  botUserId?: string;
  apiBase?: string;
  /** Injectable for tests. */
  now?: () => number;
  fetch?: typeof fetch;
  /** Test seam: replaces delivery; receives (channel, text, threadTs). */
  post?: (replyTo: string, text: string, threadId?: string) => Promise<void>;
}

export class SlackEventsTransport implements Transport {
  readonly id = "slack";
  private readonly opts: SlackEventsOptions;
  private deliveryClient: SlackDelivery | undefined;

  constructor(options: SlackEventsOptions) {
    if (!options.botToken) throw new Error("slack events transport needs SLACK_BOT_TOKEN");
    if (!options.signingSecret) throw new Error("slack events transport needs SLACK_SIGNING_SECRET");
    this.opts = options;
  }

  async verify(headers: Headers, rawBody: string, _url: string): Promise<void> {
    const timestamp = headers.get("x-slack-request-timestamp");
    const signature = headers.get("x-slack-signature");
    if (!timestamp || !signature) throw new Error("slack: missing signature headers");

    const now = this.opts.now ? this.opts.now() : Math.floor(Date.now() / 1000);
    if (!Number.isFinite(Number(timestamp)) || Math.abs(now - Number(timestamp)) > REPLAY_WINDOW_SECONDS) {
      throw new Error("slack: timestamp outside the " + REPLAY_WINDOW_SECONDS + "s replay window");
    }

    const expected = "v0=" + createHmac("sha256", this.opts.signingSecret).update("v0:" + timestamp + ":" + rawBody).digest("hex");
    const a = Buffer.from(expected, "utf8");
    const b = Buffer.from(signature, "utf8");
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw new Error("slack: bad signature");
  }

  handshake(rawBody: string): Record<string, unknown> | undefined {
    const payload = JSON.parse(rawBody) as SlackEnvelope;
    if (payload.type === "url_verification") return { challenge: payload.challenge };
    return undefined;
  }

  async parse(_headers: Headers, rawBody: string): Promise<InboundMessage[]> {
    const envelope = JSON.parse(rawBody) as SlackEnvelope;
    if (envelope.type !== "event_callback") return [];
    return this.accept(envelope);
  }

  /** Socket Mode hands us the same event_callback payload. Pure: no dedupe state. */
  accept(envelope: SlackEnvelope): InboundMessage[] {
    return normaliseSlackEvent(envelope, { botUserId: this.opts.botUserId });
  }

  /** Chunking, threading and rate-limit handling all live in SlackDelivery. */
  delivery(): SlackDelivery {
    if (!this.deliveryClient) {
      this.deliveryClient = new SlackDelivery({
        botToken: this.opts.botToken,
        apiBase: this.opts.apiBase,
        ...(this.opts.fetch ? { fetch: this.opts.fetch } : {})
      });
    }
    return this.deliveryClient;
  }

  /** replyTo is the channel; threadId, when present, is the thread_ts. */
  async send(replyTo: string, text: string, threadId?: string): Promise<void> {
    if (this.opts.post) return this.opts.post(replyTo, text, threadId);
    return this.delivery().send(replyTo, threadId, text);
  }
}
