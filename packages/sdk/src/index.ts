/**
 * @blud/sdk - typed HTTP and SSE client for a running Blud runtime.
 *
 * The surface, in the order a conversation uses it:
 *
 *   createSession(input)         POST /v1/sessions. Returns { id, channel }.
 *   startConversation(input)     createSession + replies, as one event stream.
 *   replies(sessionId, text)     POST /v1/sessions/:id/messages as SSE.
 *   sendMessage(sessionId, text) the same call without the stream.
 *   send(input)                  createSession + sendMessage.
 *   listSessions(), getSession(id), listSkills().
 *   getSharing(), setSharing(on)  the signed-in account's chat-sharing choice.
 *
 * startConversation(input) is the entry point for the FIRST message of a new
 * conversation, so that turn streams exactly like a later one. It creates the
 * session, then reads the SSE reply stream, and yields:
 *
 *   { type: "session", id, session }   once, before any reply byte
 *   { type: "delta", text }            zero or more; text is the whole answer so far
 *   { type: "done", ms? }              once, last
 *
 * A model that does not stream its reply arrives as one "message" event from the
 * runtime; replies() turns a finished assistant message into a delta with its
 * content, so callers read one shape either way.
 *
 * The session event comes first on purpose: the caller learns the session id
 * before the runtime has said anything, so it can keep the id even when the
 * stream is aborted midway, and every later turn goes through
 * replies(sessionId, text) from there. ReplyEvent keeps its two members; the
 * union with the session event is ConversationEvent.
 *
 * createSession() returns CreatedSession, not Session: the runtime's 201 body
 * carries only { session: { id, channel } }, and getSession() is what fills in
 * skills, timestamps and messages. Typing it as Session would put four
 * undefined fields behind a promise the runtime does not answer.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import type { ChannelId } from "@blud/transport";

export {
  discoverLegacyEntries,
  entryFromTurns,
  estimateTokens,
  fitTurnsToContext,
  mergeHomeSessions,
  titleFromTurns,
  type FittedContext,
  type HomeSession,
  type LocalSessionEntry,
  type LocalTurn,
  type ServerSessionSummary
} from "./local-sessions.js";
export {
  LOCAL_TOOL_SYSTEM, SERVER_TOOL_ALLOWLIST, parseLocalToolCall, shouldCallServerTool,
  stripToolCall, toolResultTurnText, toolUnavailableTurnText,
  type LocalToolCall, type ServerToolName
} from "./local-tools.js";

export type MessageId = string;

export interface ProviderConnection {
  provider: string;
  connected: boolean;
  login: string | null;
  /** Stored token was rejected by the provider; prompt to reconnect. Absent on older runtimes. */
  stale?: boolean;
  needsReconnect?: boolean;
}

export interface ConnectionsResult {
  providers: ProviderConnection[];
  githubClientId: string | null;
}

export interface GitHubDeviceStart {
  /** Opaque server-side flow id; the device code itself never leaves the runtime. */
  flowId: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

export interface BludClientOptions {
  baseUrl: string;
  /** Sent as "Authorization: Bearer <key>" when present: the operator API key, or an account session token. */
  apiKey?: string;
  /**
   * Request timeout. For streaming replies() this is an *idle* timeout:
   * it resets on every chunk received, so a long generation that keeps
   * streaming (the runtime heartbeats) never times out, while a stalled
   * stream does.
   */
  timeoutMs?: number;
  retries?: number;
  fetch?: typeof fetch;
}

export interface SendOptions {
  /**
   * Idempotency key for this logical send. Generated when omitted and
   * reused across the client's own 429 retries; pass your own to make a
   * manual retry after a timeout safe — the runtime replays the stored
   * response instead of running the turn twice (10-minute window).
   */
  idempotencyKey?: string;
}

export interface SendInput {
  channel: ChannelId;
  text: string;
}

export interface CreateSessionInput {
  channel: ChannelId;
  externalId?: string;
  skills?: string[];
}

export interface SessionSummary {
  id: string;
  channel: ChannelId;
  updatedAt: string;
  messages: number;
  /** First user message, truncated by the runtime. */
  preview?: string;
}

export interface AccountDetails {
  id: string;
  email: string;
  /** Owner account (exec-gate privilege only; absent on older runtimes). */
  isOwner?: boolean;
  hasPassword: boolean;
  /** Password login refused until reset via emailed code (older runtimes omit). */
  mustResetPassword?: boolean;
  googleLinked: boolean;
  sharing: boolean;
  sharingNoticeRequired: boolean;
}

export interface AccountSessionInfo {
  id: string;
  createdAt: string;
  expiresAt: string;
  current: boolean;
}

export interface SharingState {
  sharing: boolean;
  noticeRequired: boolean;
  deletedShares?: number;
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

/** What POST /v1/sessions actually answers: the id and the channel, nothing more. */
export interface CreatedSession {
  id: string;
  channel: ChannelId;
}

export interface SkillSummary {
  name: string;
  description: string;
  loadWhen: string;
}

export type ReplyEvent = { type: "delta"; text: string } | { type: "done"; ms?: number };

/** What startConversation() yields: the session it created, then the reply events. */
export type ConversationEvent = { type: "session"; id: string; session: CreatedSession } | ReplyEvent;

export class BludError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: unknown;
  /** Recovery affordance the runtime named, e.g. "reconnect_github". */
  readonly action?: string;
  /**
   * Whether re-running the same request/turn could plausibly
   * succeed. False for auth/config failures — do not offer Retry.
   * Absent when the runtime did not classify the failure.
   */
  readonly retryable?: boolean;

  constructor(
    status: number,
    code: string,
    message: string,
    body: unknown,
    options: { action?: string; retryable?: boolean } = {}
  ) {
    super(message);
    this.name = "BludError";
    this.status = status;
    this.code = code;
    this.body = body;
    if (options.action !== undefined) this.action = options.action;
    if (options.retryable !== undefined) this.retryable = options.retryable;
  }
}

interface ApiErrorBody {
  code?: unknown;
  error?: unknown;
  error_code?: unknown;
  message?: unknown;
  action?: unknown;
  retryable?: unknown;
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
  return new BludError(response.status, code, message, body, {
    ...(typeof record.action === "string" ? { action: record.action } : {}),
    ...(typeof record.retryable === "boolean" ? { retryable: record.retryable } : {})
  });
}

function streamEvent(name: string, data: string): ReplyEvent | undefined {
  if (name === "error") {
    // A mid-stream failure must surface, not look like a finished answer.
    let message = "stream error";
    let code = "stream_error";
    let action: string | undefined;
    let retryable: boolean | undefined;
    try {
      const payload = JSON.parse(data) as {
        error?: unknown;
        message?: unknown;
        code?: unknown;
        action?: unknown;
        retryable?: unknown;
      };
      if (typeof payload.message === "string" && payload.message) message = payload.message;
      else if (typeof payload.error === "string" && payload.error) message = payload.error;
      if (typeof payload.code === "string" && payload.code) code = payload.code;
      if (typeof payload.action === "string" && payload.action) action = payload.action;
      if (typeof payload.retryable === "boolean") retryable = payload.retryable;
    } catch {
      if (data.trim()) message = data.trim();
    }
    throw new BludError(502, code, message, data, {
      ...(action ? { action } : {}),
      ...(retryable !== undefined ? { retryable } : {})
    });
  }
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
  if (name === "message") {
    // A provider that cannot stream (or a runtime that does not stream it) sends
    // the finished assistant message as one "message" event instead of deltas.
    // Its content is the whole answer, which is exactly what a delta carries.
    const message =
      payload && typeof payload === "object" ? (payload as { message?: unknown }).message : undefined;
    if (message && typeof message === "object") {
      const record = message as { role?: unknown; content?: unknown };
      if (record.role === "assistant" && typeof record.content === "string") {
        return { type: "delta", text: record.content };
      }
    }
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
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey?.trim() ?? "";
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.retries = options.retries ?? DEFAULT_RETRIES;
    this.fetcher = options.fetch ?? fetch;
  }

  private async response(
    path: string,
    init: RequestInit = {},
    options: { signal?: AbortSignal; timeoutMs?: number } = {}
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.apiKey.length > 0) headers.set("authorization", "Bearer " + this.apiKey);
    if (init.body !== undefined && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }

    for (let attempt = 0; ; attempt += 1) {
      // A caller-owned signal (streaming idle/abandon control) replaces
      // the total timeout; otherwise each attempt gets timeoutMs.
      const effectiveTimeout = options.timeoutMs ?? this.timeoutMs;
      const signal =
        options.signal ??
        (effectiveTimeout === 0 ? undefined : AbortSignal.timeout(effectiveTimeout));
      const response = await this.fetcher(this.baseUrl + path, {
        ...init,
        headers,
        ...(signal ? { signal } : {})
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

  private async json<T>(path: string, init: RequestInit = {}, options: { signal?: AbortSignal } = {}): Promise<T> {
    const response = await this.response(path, init, options);
    return (await response.json()) as T;
  }

  /** Creates an empty session and returns the id the runtime assigned it. */
  async createSession(input: CreateSessionInput): Promise<CreatedSession> {
    const body: { channel: ChannelId; externalId?: string; skills?: string[] } = { channel: input.channel };
    if (input.externalId !== undefined) body.externalId = input.externalId;
    if (input.skills !== undefined) body.skills = input.skills;
    const result = await this.json<SessionResponse>("/v1/sessions", {
      method: "POST",
      body: JSON.stringify(body)
    });
    const id = result.session?.id;
    if (!id) throw new Error("Blud API did not return a created session id");
    return { id, channel: result.session?.channel ?? input.channel };
  }

  /**
   * The first message of a new conversation, streamed: it creates the session
   * and then yields the session event followed by the reply events, so the
   * caller never has to send a first turn down a non-streaming path.
   */
  async *startConversation(
    input: SendInput,
    options: SendOptions = {}
  ): AsyncGenerator<ConversationEvent, void, void> {
    const session = await this.createSession({ channel: input.channel });
    yield { type: "session", id: session.id, session };
    yield* this.replies(session.id, input.text, options);
  }

  async send(input: SendInput, options: SendOptions = {}): Promise<MessageId> {
    const session = await this.createSession({ channel: input.channel });
    return this.sendMessage(session.id, input.text, options);
  }

  async sendMessage(sessionId: string, text: string, options: SendOptions = {}): Promise<MessageId> {
    const result = await this.json<MessageResponse>(
      "/v1/sessions/" + encodeURIComponent(sessionId) + "/messages",
      {
        method: "POST",
        headers: { "idempotency-key": options.idempotencyKey ?? crypto.randomUUID() },
        body: JSON.stringify({ text })
      }
    );
    const eventMessageId = [...(result.events ?? [])]
      .reverse()
      .find((event) => event.type === "message" && typeof event.message?.id === "string")?.message?.id;
    // The current runtime API exposes the stored session id, but no per-message id.
    return result.messageId ?? result.message?.id ?? eventMessageId ?? sessionId;
  }

  /**
   * One allowlisted server tool for the on-device model. Same auth
   * (Bearer session token) and idempotency shape as a web turn
   * (POST /v1/sessions/:id/messages {text} + idempotency-key);
   * body is {name, arguments}. Server enforces the allowlist.
   */
  async callTool(
    name: string, args: Record<string, unknown>,
    options: SendOptions & { signal?: AbortSignal } = {}
  ): Promise<unknown> {
    const result = await this.json<{ name: string; result: unknown }>("/v1/tools/call", {
      method: "POST",
      headers: { "idempotency-key": options.idempotencyKey ?? crypto.randomUUID() },
      body: JSON.stringify({ name, arguments: args })
    }, options.signal ? { signal: options.signal } : {});
    return result.result;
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

  /**
   * Platform connections (GitHub, ...) for the signed-in account: which providers
   * are connected, their login, and the GitHub OAuth client id when the runtime
   * has one configured for device-flow sign-in.
   */
  async listConnections(): Promise<ConnectionsResult> {
    return this.json<ConnectionsResult>("/v1/connections");
  }

  /** Forget the account's GitHub connection. */
  async disconnectGitHub(): Promise<void> {
    await this.response("/v1/connections/github", { method: "DELETE" });
  }

  /** Start GitHub device-flow sign-in (OAuth app with device flow enabled). */
  async startGitHubDevice(): Promise<GitHubDeviceStart> {
    return this.json<GitHubDeviceStart>("/v1/connections/github/device/start", { method: "POST", body: "{}" });
  }

  /** Poll the device flow; state is "connected" (with login) or pending/slow_down/expired/denied. */
  async pollGitHubDevice(flowId: string): Promise<{ state: string; login?: string }> {
    return this.json<{ state: string; login?: string }>("/v1/connections/github/device/poll", {
      method: "POST",
      body: JSON.stringify({ flowId })
    });
  }

  /** Whether the signed-in account shares its chats to help train blud. */
  async getSharing(): Promise<boolean> {
    const result = await this.json<{ sharing: boolean }>("/v1/account/sharing");
    return result.sharing === true;
  }

  /** Turn chat sharing on or off for the signed-in account. */
  async setSharing(on: boolean): Promise<boolean> {
    return (await this.setSharingState(on)).sharing;
  }

  /** Full sharing state, including the one-time legacy-default notice flag. */
  async getSharingState(): Promise<SharingState> {
    const result = await this.json<SharingState>("/v1/account/sharing");
    return { sharing: result.sharing === true, noticeRequired: result.noticeRequired === true };
  }

  /** Turning sharing off also deletes previously shared turns server-side. */
  async setSharingState(on: boolean): Promise<SharingState> {
    const result = await this.json<SharingState>("/v1/account/sharing", {
      method: "PUT",
      body: JSON.stringify({ sharing: on })
    });
    return {
      sharing: result.sharing === true,
      noticeRequired: result.noticeRequired === true,
      ...(typeof result.deletedShares === "number" ? { deletedShares: result.deletedShares } : {})
    };
  }

  async dismissSharingNotice(): Promise<void> {
    await this.response("/v1/account/sharing/notice", { method: "POST", body: "{}" });
  }

  async getAccount(): Promise<AccountDetails> {
    const result = await this.json<{ account: AccountDetails }>("/v1/auth/me");
    return result.account;
  }

  async logout(): Promise<void> {
    await this.response("/v1/auth/logout", { method: "POST", body: "{}" });
  }

  async deleteSession(id: string): Promise<void> {
    await this.response("/v1/sessions/" + encodeURIComponent(id), { method: "DELETE" });
  }

  /** Enumeration-safe on the server: resolves the same either way. */
  async requestPasswordReset(email: string): Promise<void> {
    await this.response("/v1/auth/password-reset/request", {
      method: "POST",
      body: JSON.stringify({ email })
    });
  }

  /** Revokes every session on success; sign in again with the new password. */
  async confirmPasswordReset(email: string, code: string, password: string): Promise<void> {
    await this.response("/v1/auth/password-reset/confirm", {
      method: "POST",
      body: JSON.stringify({ email, code, password })
    });
  }

  /** Revokes other sessions; the current one stays signed in. */
  async changePassword(currentPassword: string, newPassword: string): Promise<void> {
    await this.response("/v1/account/password", {
      method: "POST",
      body: JSON.stringify({ currentPassword, newPassword })
    });
  }

  async listAccountSessions(): Promise<AccountSessionInfo[]> {
    const result = await this.json<{ sessions: AccountSessionInfo[] }>("/v1/account/sessions");
    return result.sessions;
  }

  async revokeAccountSession(id: string): Promise<void> {
    await this.response("/v1/account/sessions/" + encodeURIComponent(id), { method: "DELETE" });
  }

  async revokeAllAccountSessions(keepCurrent: boolean): Promise<void> {
    await this.response("/v1/account/sessions/revoke-all", {
      method: "POST",
      body: JSON.stringify({ keepCurrent })
    });
  }

  /** Server-side account data as JSON (sessions, memories, jobs, settings). */
  async exportAccount(): Promise<Record<string, unknown>> {
    return this.json<Record<string, unknown>>("/v1/account/export");
  }

  /**
   * Delete the account and cascade server-side. Password accounts pass
   * `password`; Google-only accounts pass a fresh `googleAccessToken`.
   */
  async deleteAccount(input: { password?: string; googleAccessToken?: string }): Promise<void> {
    await this.response("/v1/account", {
      method: "DELETE",
      body: JSON.stringify({ ...input, confirmation: "DELETE" })
    });
  }

  async *replies(
    sessionId: string,
    text: string,
    options: SendOptions = {}
  ): AsyncGenerator<ReplyEvent> {
    // One controller for the whole stream: the idle timer aborts it when
    // no chunk arrives within timeoutMs, and abandoning the generator
    // (break / return / throw in the consumer) aborts it in finally, so
    // the runtime stops the turn instead of generating into the void.
    const controller = new AbortController();
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const armIdleTimer = (): void => {
      if (idleTimer) clearTimeout(idleTimer);
      if (this.timeoutMs > 0) {
        idleTimer = setTimeout(() => {
          controller.abort(new Error("blud stream idle for " + this.timeoutMs + "ms"));
        }, this.timeoutMs);
        idleTimer.unref?.();
      }
    };

    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      armIdleTimer();
      const response = await this.response(
        "/v1/sessions/" + encodeURIComponent(sessionId) + "/messages",
        {
          method: "POST",
          headers: {
            accept: "text/event-stream",
            "idempotency-key": options.idempotencyKey ?? crypto.randomUUID()
          },
          body: JSON.stringify({ text })
        },
        { signal: controller.signal }
      );
      if (!response.body) throw new Error("Blud API did not return a streaming response body");

      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let eventName = "";
      let data: string[] = [];

      const dispatch = (): ReplyEvent | undefined => {
        // Data-less events (heartbeat/truncation) carry no answer;
        // yielding an empty delta would blank a consumer's buffer.
        if (data.length === 0 && eventName !== "error") {
          eventName = "";
          return undefined;
        }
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
        armIdleTimer();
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
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      // Consumer stopped listening (or we finished): cancel the request.
      // After a clean finish this is a no-op on an exhausted body.
      controller.abort();
      try {
        await reader?.cancel();
      } catch {
        /* already closed */
      }
    }
  }
}
