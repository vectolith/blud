/**
 * Slack delivery: one place that turns a reply into the right series of Web API
 * calls. Long replies are split on line boundaries, thread replies stay in their
 * thread, and a rate-limit response is waited out rather than dropped.
 *
 * splitMessage is also the shared splitter for the other chunked channels
 * (Discord, Telegram, WhatsApp, Sendblue): it lives here because Slack
 * needed it first, not because it is Slack-specific.
 */

export interface SlackDeliveryOptions {
  botToken: string;
  apiBase?: string;
  /** Slack's hard limit is 40000; below ~3900 a phone notification shows the head. */
  chunkLimit?: number;
  /** Attempts per call before giving up. */
  retries?: number;
  /** Injectable for tests. */
  fetch?: typeof fetch;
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
/** A fence line: optional indent, 3+ backticks, optional language tag. */
const FENCE_LINE = /^[ \t]{0,3}(`{3,})([^\s`]*)\s*$/;

/**
 * Which fence (if any) is open at the end of `text`, and its language tag.
 * Only fence *lines* count — triple backticks inside a line of code or
 * prose are content, not fences, and must not flip the parity.
 */
function openFence(text: string): { ticks: string; lang: string } | undefined {
  let open: { ticks: string; lang: string } | undefined;
  for (const line of text.split("\n")) {
    const match = FENCE_LINE.exec(line);
    if (!match) continue;
    if (!open) {
      open = { ticks: match[1] as string, lang: match[2] ?? "" };
    } else if ((match[1] as string).length >= open.ticks.length && (match[2] ?? "") === "") {
      open = undefined;
    }
  }
  return open;
}

/** Never cut between the halves of a surrogate pair. */
function safeCut(text: string, cut: number): number {
  if (cut > 0 && cut < text.length) {
    const before = text.charCodeAt(cut - 1);
    const after = text.charCodeAt(cut);
    if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) return cut - 1;
  }
  return cut;
}

/**
 * Split text into chunks that fit, preferring paragraph breaks, then line
 * breaks, then spaces. Never breaks inside a word unless one word is longer
 * than the limit, and never inside a surrogate pair. A code fence left open
 * by the split is closed (inside the limit — room is reserved for the
 * closing fence) and reopened with its language tag so both halves render.
 * Only the separator at the cut is consumed: indentation of the following
 * line (code!) is preserved.
 */
export function splitMessage(text: string, limit = DEFAULT_LIMIT): string[] {
  const trimmed = text.trim();
  if (trimmed.length === 0) return [];
  if (limit < 1) return [trimmed];
  if (trimmed.length <= limit) return [trimmed];

  const chunks: string[] = [];
  let rest = trimmed;

  while (rest.length > limit) {
    // Fence close/reopen needs a few chars of headroom; with a tiny limit
    // there is none, so fences are left unbalanced rather than looping.
    const fenceRoom = limit >= 16 ? FENCE.length + 1 : 0;

    const chooseCut = (max: number): { cut: number; skip: number } => {
      let cut = rest.lastIndexOf("\n\n", max);
      if (cut >= max * 0.5 && cut > 0) return { cut, skip: 2 };
      cut = rest.lastIndexOf("\n", max);
      if (cut >= max * 0.5 && cut > 0) return { cut, skip: 1 };
      cut = rest.lastIndexOf(" ", max);
      if (cut >= max * 0.5 && cut > 0) return { cut, skip: 1 };
      return { cut: max, skip: 0 };
    };

    let { cut, skip } = chooseCut(limit);
    let headEnd = safeCut(rest, cut);
    let head = rest.slice(0, headEnd);
    let fence = fenceRoom > 0 ? openFence(head) : undefined;
    if (fence && head.length + fence.ticks.length + 1 > limit) {
      // Reserve room for the closing fence and choose again.
      ({ cut, skip } = chooseCut(limit - fence.ticks.length - 1));
      headEnd = safeCut(rest, cut);
      head = rest.slice(0, headEnd);
      fence = openFence(head);
    }
    if (head.length === 0) {
      // Defensive: always make progress.
      headEnd = safeCut(rest, limit);
      head = rest.slice(0, headEnd);
      cut = headEnd;
      skip = 0;
      fence = fenceRoom > 0 ? openFence(head) : undefined;
    }

    // Consume only the separator we cut on. When the cut was forced
    // (skip 0) or moved for a surrogate pair, the next chunk starts
    // exactly where the head ended — nothing is dropped or duplicated.
    let next = rest.slice(headEnd + (headEnd === cut ? skip : 0));
    if (skip === 0 && next.startsWith("\n")) next = next.slice(1);
    // The head may end with the separator's other half or trailing spaces
    // from a forced cut; trailing whitespace renders as nothing.
    head = head.replace(/[ \t]+$/, "");
    if (fence && head.length + fence.ticks.length + 1 <= limit) {
      chunks.push(head + "\n" + fence.ticks);
      rest = fence.ticks + fence.lang + "\n" + next;
    } else {
      chunks.push(head);
      rest = next;
    }
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
}

/**
 * Neutralise Slack broadcast mentions in model output: a reply must not be
 * able to ping the whole channel/workspace. User mentions and links are
 * left alone; only <!channel>, <!everyone>, <!here> and <!subteam^...>
 * (with or without a |label) are escaped.
 */
export function escapeSlackBroadcasts(text: string): string {
  return text.replace(/<!(channel|everyone|here|subteam\^[^>|]+)(\|[^>]*)?>/g, "&lt;!$1&gt;");
}

export class SlackDelivery {
  private readonly token: string;
  private readonly base: string;
  private readonly limit: number;
  private readonly retries: number;
  private readonly fetcher: typeof fetch;
  /** One queue per channel: a rate-limit wait in one room must not stall another. */
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(options: SlackDeliveryOptions) {
    this.token = options.botToken;
    this.base = (options.apiBase ?? "https://slack.com/api").replace(/\/+$/, "");
    this.limit = options.chunkLimit ?? DEFAULT_LIMIT;
    this.retries = options.retries ?? 3;
    const baseFetch = options.fetch ?? fetch;
    this.fetcher = ((url: string, init: RequestInit = {}) => baseFetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(15000) })) as typeof fetch;
  }

  private async api(method: string, body: Record<string, unknown>): Promise<SlackApiResponse> {
    let lastError = "slack call failed";
    for (let attempt = 0; attempt <= this.retries; attempt += 1) {
      const response = await this.fetcher(this.base + "/" + method, {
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
   * Serialised per channel: chunks of one reply cannot interleave with
   * another reply in the same room, but other rooms proceed in parallel.
   */
  private enqueue<T>(channel: string, work: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(channel) ?? Promise.resolve();
    const run = previous.then(work, work);
    const settled = run.catch(() => undefined);
    this.queues.set(channel, settled);
    void settled.then(() => {
      if (this.queues.get(channel) === settled) this.queues.delete(channel);
    });
    return run;
  }

  /** Post a reply, chunked, into `channel`, in thread `threadTs` when given. */
  async send(channel: string, threadTs: string | undefined, text: string): Promise<void> {
    const chunks = splitMessage(escapeSlackBroadcasts(text), this.limit);
    if (chunks.length === 0) return;

    await this.enqueue(channel, async () => {
      for (const chunk of chunks) {
        const body: Record<string, unknown> = { channel, text: chunk };
        if (threadTs) body.thread_ts = threadTs;
        await this.api("chat.postMessage", body);
      }
    });
  }

  /** Tapback-style acknowledgement on the user's message. */
  async react(channel: string, timestamp: string, name: string): Promise<void> {
    await this.enqueue(channel, () => this.api("reactions.add", { channel, timestamp, name }));
  }

  /** Replace a message already sent, used for streaming edits. */
  async update(channel: string, timestamp: string, text: string): Promise<void> {
    const chunk = splitMessage(escapeSlackBroadcasts(text), this.limit)[0] ?? "";
    await this.enqueue(channel, () => this.api("chat.update", { channel, ts: timestamp, text: chunk }));
  }
}
