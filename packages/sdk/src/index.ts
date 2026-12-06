import type { ChannelId } from "@blud/transport";

export type MessageId = string;

export interface BludClientOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
  retries?: number;
  fetch?: typeof fetch;
}

export interface SendInput {
  channel: ChannelId;
  text: string;
}

export interface SessionSummary {
  id: string;
  channel: ChannelId;
  updatedAt: string;
  messages: number;
}

export interface StoredMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolCalls?: { id: string; name: string; arguments: string }[];
  toolCallId?: string;
  name?: string;
}

export interface Session {
  id: string;
  channel: ChannelId;
  externalId?: string;
  skills: string[];
  createdAt: string;
  updatedAt: string;
  messages: StoredMessage[];
}

export interface SkillSummary {
  name: string;
  description: string;
  loadWhen: string;
}

export type ReplyEvent = { type: "delta"; text: string } | { type: "done"; ms?: number };

export class BludError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: unknown;

  constructor(status: number, code: string, message: string, body: unknown) {
    super(message);
    this.name = "BludError";
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

interface ApiErrorBody {
  code?: unknown;
  error?: unknown;
  error_code?: unknown;
  message?: unknown;
}

interface SessionResponse {
  session?: { id?: string; channel?: ChannelId };
}

interface MessageResponse {
  messageId?: string;
  message?: { id?: string };
  events?: { type?: string; message?: { id?: string } }[];
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_RETRIES = 2;
const MAX_RETRY_WAIT_MS = 30_000;

function retryDelay(value: string | null): number {
  if (!value) return 1000;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.min(MAX_RETRY_WAIT_MS, Math.max(0, seconds * 1000));
  const date = Date.parse(value);
  return Number.isNaN(date) ? 1000 : Math.min(MAX_RETRY_WAIT_MS, Math.max(0, date - Date.now()));
}

async function responseError(response: Response): Promise<BludError> {
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text) as unknown;
  } catch {
    body = text;
  }
  const record = body && typeof body === "object" ? (body as ApiErrorBody) : {};
  const code =
    typeof record.code === "string"
      ? record.code
      : typeof record.error_code === "string"
        ? record.error_code
        : "HTTP_" + response.status;
  const message =
    typeof record.message === "string"
      ? record.message
      : typeof record.error === "string"
        ? record.error
        : response.statusText || "Blud request failed";
  return new BludError(response.status, code, message, body);
}

function streamEvent(name: string, data: string): ReplyEvent | undefined {
  let payload: unknown;
  try {
    payload = JSON.parse(data) as unknown;
  } catch {
    payload = data;
  }
  if (name === "delta") {
    if (payload && typeof payload === "object" && typeof (payload as { text?: unknown }).text === "string") {
      return { type: "delta", text: (payload as { text: string }).text };
    }
    return typeof payload === "string" ? { type: "delta", text: payload } : undefined;
  }
  if (name === "done") {
    const ms = payload && typeof payload === "object" ? (payload as { ms?: unknown }).ms : undefined;
    return { type: "done", ...(typeof ms === "number" ? { ms } : {}) };
  }
  return undefined;
}

export class BludClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly fetcher: typeof fetch;

  constructor(options: BludClientOptions) {
    if (!options.baseUrl.trim()) throw new Error("BludClient needs baseUrl");
    if (!options.apiKey.trim()) throw new Error("BludClient needs apiKey");
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.retries = options.retries ?? DEFAULT_RETRIES;
    this.fetcher = options.fetch ?? fetch;
  }

  private async response(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("authorization", "Bearer " + this.apiKey);
    if (init.body !== undefined && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }

    for (let attempt = 0; ; attempt += 1) {
      const response = await this.fetcher(this.baseUrl + path, {
        ...init,
        headers,
        signal: AbortSignal.timeout(this.timeoutMs)
      });
      if (response.status === 429 && attempt < this.retries) {
        await response.body?.cancel();
        await new Promise((resolve) => setTimeout(resolve, retryDelay(response.headers.get("retry-after"))));
        continue;
      }
      if (!response.ok) throw await responseError(response);
      return response;
    }
  }

  private async json<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await this.response(path, init);
    return (await response.json()) as T;
  }

  async send(input: SendInput): Promise<MessageId> {
    const result = await this.json<SessionResponse>("/v1/sessions", {
      method: "POST",
      body: JSON.stringify({ channel: input.channel })
    });
    const sessionId = result.session?.id;
    if (!sessionId) throw new Error("Blud API did not return a created session id");
    return this.sendMessage(sessionId, input.text);
  }

  async sendMessage(sessionId: string, text: string): Promise<MessageId> {
    const result = await this.json<MessageResponse>(
      "/v1/sessions/" + encodeURIComponent(sessionId) + "/messages",
      { method: "POST", body: JSON.stringify({ text }) }
    );
    const eventMessageId = [...(result.events ?? [])]
      .reverse()
      .find((event) => event.type === "message" && typeof event.message?.id === "string")?.message?.id;
    // The current runtime API exposes the stored session id, but no per-message id.
    return result.messageId ?? result.message?.id ?? eventMessageId ?? sessionId;
  }

  async listSessions(): Promise<SessionSummary[]> {
    const result = await this.json<{ sessions: SessionSummary[] }>("/v1/sessions");
    return result.sessions;
  }

  async getSession(id: string): Promise<Session> {
    const result = await this.json<{ session: Session }>("/v1/sessions/" + encodeURIComponent(id));
    return result.session;
  }

  async listSkills(): Promise<SkillSummary[]> {
    const result = await this.json<{ skills: SkillSummary[] }>("/v1/skills");
    return result.skills;
  }

  async *replies(sessionId: string, text: string): AsyncGenerator<ReplyEvent> {
    const response = await this.response("/v1/sessions/" + encodeURIComponent(sessionId) + "/messages", {
      method: "POST",
      headers: { accept: "text/event-stream" },
      body: JSON.stringify({ text })
    });
    if (!response.body) throw new Error("Blud API did not return a streaming response body");

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let eventName = "";
    let data: string[] = [];

    const dispatch = (): ReplyEvent | undefined => {
      const event = streamEvent(eventName, data.join("\n"));
      eventName = "";
      data = [];
      return event;
    };

    const line = (value: string): ReplyEvent | undefined => {
      const current = value.endsWith("\r") ? value.slice(0, -1) : value;
      if (current.length === 0) return dispatch();
      if (current.startsWith(":")) return undefined;
      const separator = current.indexOf(":");
      const field = separator < 0 ? current : current.slice(0, separator);
      const content = separator < 0 ? "" : current.slice(separator + 1).replace(/^ /, "");
      if (field === "event") eventName = content;
      if (field === "data") data.push(content);
      return undefined;
    };

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const current of lines) {
        const event = line(current);
        if (event) yield event;
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) {
      const event = line(buffer);
      if (event) yield event;
    }
    const event = dispatch();
    if (event) yield event;
  }
}
