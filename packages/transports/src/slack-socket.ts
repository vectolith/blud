import type { InboundMessage, Transport } from "@blud/transport";
import { SlackEventsTransport, type SlackEventsOptions } from "./slack-events.js";
import type { SlackEnvelope } from "./slack-shared.js";

/**
 * Socket Mode adapter: no public URL. apps.connections.open gives a WSS URL,
 * every envelope is acked within 3 seconds, then handed to the same handler
 * contract the Events API adapter uses.
 *
 * Connection management is a loop, not a one-shot: any failure — the
 * connections.open call itself, a refused socket, a dropped socket —
 * retries forever with exponential backoff + jitter (delay capped), until
 * close() is called. A Slack outage therefore degrades to "socket
 * reconnecting" in health, never to a dead process or a silently dead
 * socket. open() starts the loop and resolves once the first socket is
 * open; start() is the fire-and-forget form for startup paths that must
 * not block on Slack.
 */
export interface SlackSocketOptions extends SlackEventsOptions {
  appToken: string;
  log?: (line: string) => void;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  /** Timeout for the apps.connections.open call. */
  openTimeoutMs?: number;
  /** Injectable for tests. */
  webSocketCtor?: new (url: string) => SocketLike;
  random?: () => number;
}

export type SlackSocketState = "closed" | "connecting" | "open" | "waiting";

type SocketLike = {
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
};

export class SlackSocketTransport implements Transport {
  readonly id = "slack";
  private readonly events: SlackEventsTransport;
  private readonly opts: SlackSocketOptions;
  private readonly queue: InboundMessage[] = [];
  private socket?: SocketLike;
  private stopped = true;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private firstOpen: { resolve: () => void; reject: (error: Error) => void } | undefined;
  state: SlackSocketState = "closed";
  lastError: string | undefined;

  constructor(options: SlackSocketOptions) {
    if (!options.appToken) throw new Error("socket mode needs SLACK_APP_TOKEN");
    this.opts = options;
    this.events = new SlackEventsTransport(options);
  }

  async verify(): Promise<void> {
    /* socket mode has no inbound HTTP request to verify */
  }

  async parse(_headers: Headers, rawBody: string): Promise<InboundMessage[]> {
    const envelope = JSON.parse(rawBody) as SlackEnvelope;
    return this.events.accept(envelope);
  }

  send(replyTo: string, text: string, threadId?: string): Promise<void> {
    return this.events.send(replyTo, text, threadId);
  }

  /** Messages decoded from envelopes, drained by the runtime's socket loop. */
  drain(): InboundMessage[] {
    return this.queue.splice(0, this.queue.length);
  }

  /** Health view for /healthz: state plus the last failure, if any. */
  health(): { state: SlackSocketState; connected: boolean; lastError?: string } {
    return {
      state: this.state,
      connected: this.state === "open",
      ...(this.lastError ? { lastError: this.lastError } : {})
    };
  }

  /**
   * Start the reconnect loop without waiting for Slack. Safe to call when
   * already running. Failures are logged and retried, never thrown.
   */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    void this.connectOnce();
  }

  /** Start the loop and resolve when the first socket opens. */
  async open(): Promise<void> {
    if (this.state === "open") return;
    const opened = new Promise<void>((resolve, reject) => {
      this.firstOpen = { resolve, reject };
    });
    this.start();
    return opened;
  }

  private async connectOnce(): Promise<void> {
    if (this.stopped) return;
    this.state = "connecting";
    try {
      const base = (this.opts.apiBase ?? "https://slack.com/api").replace(/\/+$/, "");
      const fetcher = this.opts.fetch ?? fetch;
      const response = await fetcher(base + "/apps.connections.open", {
        method: "POST",
        headers: { authorization: "Bearer " + this.opts.appToken, "content-type": "application/x-www-form-urlencoded" },
        signal: AbortSignal.timeout(this.opts.openTimeoutMs ?? 10_000)
      });
      const body = (await response.json().catch(() => ({}))) as { ok?: boolean; url?: string; error?: string };
      if (!body.ok || !body.url) throw new Error("apps.connections.open failed: " + (body.error ?? response.status));
      if (this.stopped) return;
      this.connect(body.url);
    } catch (error) {
      this.scheduleRetry(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private scheduleRetry(error: Error): void {
    if (this.stopped) return;
    this.lastError = error.message;
    this.state = "waiting";
    const base = this.opts.reconnectBaseMs ?? 1000;
    const cap = this.opts.reconnectMaxMs ?? 30_000;
    const exponential = Math.min(base * 2 ** this.attempt, cap);
    this.attempt += 1;
    // Full jitter on top of the capped exponential delay.
    const delay = Math.round(exponential * (0.5 + (this.opts.random ?? Math.random)() * 0.5));
    this.opts.log?.("slack socket: " + error.message + "; reconnecting in " + delay + "ms");
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.connectOnce();
    }, delay);
    this.timer.unref?.();
  }

  private connect(url: string): void {
    const WebSocketCtor =
      this.opts.webSocketCtor ??
      (globalThis as { WebSocket?: new (url: string) => SocketLike }).WebSocket;
    if (!WebSocketCtor) {
      this.scheduleRetry(new Error("no global WebSocket available"));
      return;
    }
    let socket: SocketLike;
    try {
      socket = new WebSocketCtor(url);
    } catch (error) {
      this.scheduleRetry(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    this.socket = socket;
    let closed = false;

    socket.addEventListener("message", (event) => {
      void this.onFrame(String(event.data ?? ""));
    });
    socket.addEventListener("open", () => {
      this.attempt = 0;
      this.state = "open";
      this.lastError = undefined;
      this.opts.log?.("slack socket open");
      this.firstOpen?.resolve();
      this.firstOpen = undefined;
    });
    const onDown = (kind: string) => {
      if (closed) return;
      closed = true;
      if (this.socket === socket) this.socket = undefined;
      if (this.stopped) {
        this.state = "closed";
        return;
      }
      this.scheduleRetry(new Error("slack socket " + kind));
    };
    socket.addEventListener("close", () => onDown("closed"));
    socket.addEventListener("error", () => onDown("error"));
  }

  private async onFrame(raw: string): Promise<void> {
    let frame: { envelope_id?: string; type?: string; payload?: SlackEnvelope };
    try {
      frame = JSON.parse(raw);
    } catch {
      return;
    }

    // Ack first, inside the 3s budget, before any work.
    if (frame.envelope_id && this.socket) {
      try {
        this.socket.send(JSON.stringify({ envelope_id: frame.envelope_id }));
      } catch {
        /* socket dying; close handler will reconnect */
      }
    }

    if (frame.type === "hello") return;
    const payload = frame.payload;
    if (!payload || payload.type !== "event_callback") return;
    this.queue.push(...this.events.accept(payload));
  }

  close(): void {
    this.stopped = true;
    this.state = "closed";
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.firstOpen?.reject(new Error("slack socket closed before first open"));
    this.firstOpen = undefined;
    try {
      this.socket?.close();
    } catch {
      /* already gone */
    }
    this.socket = undefined;
  }
}
