/**
 * @blud/transport - the only thing adapters and the runtime share.
 *
 * Types and nothing else: no imports, no runtime code beyond this module's
 * own declarations. A transport package may depend on this and on nothing
 * else in the workspace, which is what keeps channel code out of the agent loop.
 */

export type ChannelId = string;

export type TransportKind = "chat-sdk" | "webhook" | "websocket" | "http" | "schedule";

export interface ChannelDefinition {
  id: ChannelId;
  label: string;
  transport: TransportKind;
  /** Enabled for new installs unless the operator turns it off. */
  defaultEnabled: boolean;
  /** Turned on but needs operator credentials before it can carry traffic. */
  setupRequired?: boolean;
  capabilities: string[];
}

/** One inbound message, normalised. Everything a transport knows is here. */
export interface InboundMessage {
  channel: ChannelId;
  /** Thread key: how the session is bound. One conversation, one key. */
  externalId: string;
  /**
   * Opaque platform handle the transport needs to answer: the room /
   * conversation a reply is posted to (Slack channel id, Discord
   * interaction handle, phone number, chat GUID, ...). Never a thread id
   * on its own — that is `threadId`.
   */
  replyTo: string;
  /** Room the message belongs to, when replyTo is a richer handle. */
  roomId?: string;
  /** Thread within the room to reply in (Slack thread_ts), when threaded. */
  threadId?: string;
  /**
   * Stable provider message id (Slack event_id, WhatsApp message.id,
   * Twilio MessageSid, ...). The runtime dedupes webhook redeliveries on
   * channel + dedupeId, so adapters must surface it whenever the provider
   * gives one. Absent means the delivery cannot be deduped.
   */
  dedupeId?: string;
  userId?: string;
  text: string;
  /** Raw platform payload, for transports that need it later (attachments, ids). */
  raw?: unknown;
}

/**
 * An immediate HTTP answer to a webhook delivery. `process: false` (the
 * default) means the handshake is the whole exchange (Slack
 * url_verification, Discord PING). `process: true` means "ack with this
 * body now, still run the turn" — Discord's deferred interaction response.
 */
export interface WebhookAck {
  body: Record<string, unknown>;
  process?: boolean;
}

/** What a transport can do: verify a request, parse it, send a reply. */
export interface Transport {
  readonly id: ChannelId;
  /** Throws when the request is not authentic. */
  verify(headers: Headers, rawBody: string, url: string): Promise<void>;
  parse(headers: Headers, rawBody: string): Promise<InboundMessage[]>;
  /**
   * Post a reply. `replyTo` is the InboundMessage.replyTo handle (the room
   * or conversation); `threadId` is InboundMessage.threadId when the reply
   * belongs in a thread inside that room.
   */
  send(replyTo: string, text: string, threadId?: string): Promise<void>;
  /** Optional immediate reply that ends the exchange (handshakes). */
  handshake?(rawBody: string): Record<string, unknown> | undefined;
  /**
   * Optional immediate ack. When it returns `process: true` the runtime
   * answers with `body` immediately and still processes the parsed
   * messages asynchronously, replying through send().
   */
  ack?(rawBody: string): WebhookAck | undefined;
}

/** Kept for the older name used across the codebase. */
export type ChannelAdapter = Transport;

export class TransportError extends Error {}
