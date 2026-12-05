/**
 * Slack delivery: one place that turns a reply into the right series of Web API
 * calls. Long replies are split on line boundaries, thread replies stay in their
 * thread, and a rate-limit response is waited out rather than dropped.
 */

export interface SlackDeliveryOptions {
  botToken: string;
  apiBase?: string;
  /** Slack's hard limit is 40000; below ~3900 a phone notification shows the head. */
  chunkLimit?: number;
  /** Attempts per call before giving up. */
  retries?: number;
}

interface SlackApiResponse {
  ok?: boolean;
  error?: string;
  ts?: string;
  channel?: string;
}

const DEFAULT_LIMIT = 3800;
const TICK = String.fromCharCode(96);
const FENCE = TICK + TICK + TICK;
const FENCE_RE = new RegExp(FENCE, "g");

/**
 * Split text into chunks that fit, preferring paragraph breaks, then line breaks,
 * then spaces. Never breaks inside a word unless one word is longer than the limit.
 * A code fence left open by the split is closed and reopened so both halves render.
 */
export function splitMessage(text: string, limit = DEFAULT_LIMIT): string[] {
  const trimmed = text.trim();
  if (trimmed.length === 0) return [];
  if (trimmed.length <= limit) return [trimmed];

  const chunks: string[] = [];
  let rest = trimmed;

  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n\n", limit);
    if (cut < limit * 0.5) cut = rest.lastIndexOf("\n", limit);
    if (cut < limit * 0.5) cut = rest.lastIndexOf(" ", limit);
    if (cut <= 0) cut = limit;

    const head = rest.slice(0, cut).trimEnd();
    rest = rest.slice(cut).trimStart();

    const fences = (head.match(FENCE_RE) ?? []).length;
    if (fences % 2 === 1) {
      chunks.push(head + "\n" + FENCE);
      rest = FENCE + "\n" + rest;
    } else {
      chunks.push(head);
    }
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
}

export class SlackDelivery {
  private readonly token: string;
  private readonly base: string;
  private readonly limit: number;
  private readonly retries: number;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: SlackDeliveryOptions) {
    this.token = options.botToken;
    this.base = (options.apiBase ?? "https://slack.com/api").replace(/\/+$/, "");
    this.limit = options.chunkLimit ?? DEFAULT_LIMIT;
    this.retries = options.retries ?? 3;
  }

  private async api(method: string, body: Record<string, unknown>): Promise<SlackApiResponse> {
    let lastError = "slack call failed";
    for (let attempt = 0; attempt <= this.retries; attempt += 1) {
      const response = await fetch(this.base + "/" + method, {
        method: "POST",
        headers: { authorization: "Bearer " + this.token, "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify(body)
      });
      const payload = (await response.json().catch(() => ({}))) as SlackApiResponse;

      if (response.status === 429 || payload.error === "ratelimited") {
        const wait = Number(response.headers.get("retry-after") ?? "1") * 1000;
        await new Promise((resolve) => setTimeout(resolve, Math.min(wait, 30000)));
        lastError = "ratelimited";
        continue;
      }
      if (!response.ok || payload.ok === false) {
        lastError = payload.error ?? String(response.status);
        if (response.status >= 500 && attempt < this.retries) {
          await new Promise((resolve) => setTimeout(resolve, 500 * Math.pow(2, attempt)));
          continue;
        }
        throw new Error("slack " + method + " failed: " + lastError);
      }
      return payload;
    }
    throw new Error("slack " + method + " failed after retries: " + lastError);
  }

  /**
   * Serialised: replies from one process are queued so two turns cannot interleave
   * their chunks and arrive out of order.
   */
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Post a reply, chunked, into the thread named by replyTo when it is a thread. */
  async send(channel: string, replyTo: string, text: string): Promise<void> {
    const threadTs = replyTo && replyTo !== channel ? replyTo : undefined;
    const chunks = splitMessage(text, this.limit);
    if (chunks.length === 0) return;

    await this.enqueue(async () => {
      for (const chunk of chunks) {
        const body: Record<string, unknown> = { channel, text: chunk };
        if (threadTs) body.thread_ts = threadTs;
        await this.api("chat.postMessage", body);
      }
    });
  }

  /** Tapback-style acknowledgement on the user's message. */
  async react(channel: string, timestamp: string, name: string): Promise<void> {
    await this.enqueue(() => this.api("reactions.add", { channel, timestamp, name }));
  }

  /** Replace a message already sent, used for streaming edits. */
  async update(channel: string, timestamp: string, text: string): Promise<void> {
    await this.enqueue(() => this.api("chat.update", { channel, ts: timestamp, text: text.slice(0, this.limit) }));
  }
}
