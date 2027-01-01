/**
 * The runtime endpoints @blud/sdk does not wrap yet: artifacts, memory
 * and people, goals/todos, projects, account settings (personality),
 * main/side sessions and their queue, approvals, activity, ideas,
 * usage, scheduled jobs, the workspace file tree, and the workspace
 * terminal stream.
 *
 * Same bearer session token the SDK client carries, same error shape
 * (BludError) so describeError/formatError treat both identically.
 * A 401 here surfaces as an error on the screen that asked; the SDK
 * client's own next call is what drops the dead session back to
 * sign-in, so this module never signs anyone out by itself.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { BludError } from "@blud/sdk";
import { useMemo } from "react";

import { baseUrlProblem } from "./client";
import { useRuntime } from "./runtime";

export interface ArtifactEntry {
  path: string;
  name: string;
  /** Runtime kind string ("document", "app", "chart", …); unknown kinds
      still render with a generic icon rather than being dropped. */
  kind: string;
  /** Human title from the runtime (filename-derived), when sent. */
  label?: string;
  size: number;
  updatedAt: string;
}

export type SessionKind = "main" | "side";
export type Proactivity = "off" | "quiet" | "proactive";
export type Caution = "cautious" | "balanced" | "autonomous";
export type QueueKind = "steer" | "task";

export interface ServerSession {
  id: string;
  channel: string;
  kind: SessionKind;
  title?: string;
  preview?: string;
  updatedAt: string;
  messages: number;
  archived: boolean;
  tags: string[];
  pinned: boolean;
}

export interface QueueEntry {
  id: string;
  text: string;
  kind: QueueKind;
  createdAt?: string;
  status?: string;
}

export interface ApprovalEntry {
  id: string;
  title: string;
  detail?: string;
  message?: string;
  chatTitle?: string;
  requestedBy?: string;
  expiresAt?: string;
  action?: string;
  risk?: string;
  createdAt?: string;
  status?: string;
}

export interface ActivityEntry {
  id: string;
  title: string;
  detail?: string;
  kind?: string;
  status?: string;
  at?: string;
}

export interface PersonEntry {
  id: string;
  name: string;
  relationship?: string;
  notes?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface IdeaEntry {
  id: string;
  title: string;
  prompt: string;
  why?: string;
  source?: string;
  createdAt?: string;
}

export interface MemoryEntry {
  id: string;
  text: string;
  tags: string[];
  source: string;
  createdAt: string;
  updatedAt?: string;
}

export interface GoalEntry {
  id: string;
  title: string;
  why?: string;
  status: "active" | "done" | "paused";
  targetDate?: string;
  progress?: { note: string; at: string }[];
  /** 0–100 when the runtime tracks a percentage; absent otherwise. */
  progressPercent?: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface GoalPatch {
  title?: string;
  why?: string;
  status?: GoalEntry["status"];
  targetDate?: string | null;
  progressNote?: string;
  progressPercent?: number;
}

export interface TodoEntry {
  id: string;
  title: string;
  status: "open" | "done";
  priority?: "low" | "normal" | "high";
  due?: string;
  notes?: string;
  createdAt?: string;
  updatedAt?: string;
  completedAt?: string;
}

export interface ProjectEntry {
  id: string;
  name: string;
  instructions: string;
  createdAt: string;
  updatedAt: string;
}

export interface AccountSettings {
  customInstructions: string;
  persona: string | null;
  showTools: boolean;
  assistantName: string;
  mascotVariant: string;
  proactivity: Proactivity;
  caution: Caution;
  morningBriefing: boolean;
}

export type AccountSettingsPatch = Partial<
  Pick<
    AccountSettings,
    | "customInstructions"
    | "persona"
    | "assistantName"
    | "mascotVariant"
    | "proactivity"
    | "caution"
    | "morningBriefing"
  >
>;

export const DEFAULT_SETTINGS: AccountSettings = {
  customInstructions: "",
  persona: null,
  showTools: false,
  assistantName: "blud",
  mascotVariant: "classic",
  proactivity: "quiet",
  caution: "balanced",
  morningBriefing: false
};

export interface UsageEntry {
  sessions: number;
  messages: number;
  uploads: number;
  uploadsBytes: number;
  /** Equal per-user daily quota slice; null/absent on older runtimes. */
  quota?: {
    requestsUsed: number;
    requestsBudget: number | null;
    tokensUsed: number;
    tokensBudget: number | null;
    overQuota: boolean;
    resetAt: string | null;
  } | null;
}

export interface JobEntry {
  id: string;
  name: string;
  expression: string;
  prompt: string;
  enabled: boolean;
  createdAt: string;
  lastRunAt?: string;
  lastError?: string;
}

export interface WorkspaceEntry {
  path: string;
  name: string;
  type: "file" | "dir" | "symlink" | "other";
  size: number;
  modifiedAt: string;
}

export interface WorkspaceFile {
  path: string;
  size: number;
  modifiedAt: string;
  content: string;
  binary: boolean;
}

export interface ConnectorEntry {
  id: string;
  name: string;
  description: string;
  /** Emoji, short label, or an https icon URL, as the runtime sends it. */
  icon?: string;
  /** Raw runtime status; the UI normalises it, never invents it. */
  status: string;
  /** How the live connection was made, as sent (e.g. "oauth", "device"). */
  auth?: string;
  /**
   * Connectors are OAuth only: the one connect path is one-tap
   * sign-in. Absent on older runtimes and on the GitHub fallback
   * entry, whose device-flow sign-in lives in Settings.
   */
  connectMethod?: "oauth";
  /**
   * OAuth readiness: ready means the server can start sign-in and
   * Connect is one tap; not ready (or absent) means this connector
   * is not available on this server yet. Unconfigured connectors
   * are normally hidden by the server catalog; an older server may
   * still send one, and the UI then says so without setup guidance.
   * needsShop marks Shopify-style flows that ask for the shop
   * domain as part of sign-in.
   */
  oauth?: {
    ready: boolean;
    needsShop?: boolean;
    /** GitHub client-id-only: device sign-in in Settings, not oauth/start. */
    deviceOnly?: boolean;
  } | null;
  stale?: boolean;
  needsReconnect?: boolean;
  sharedWith?: string[];
  /**
   * Already wired before OAuth-only (e.g. with a pasted key/token).
   * Such a connection keeps working and can be tested/disconnected;
   * reconnecting goes through sign-in when oauth.ready. Unknown
   * fields from newer servers are ignored.
   */
  legacy?: boolean;
  accountLabel?: string;
  accessLevel?: string;
  accessWarning?: string;
}

const TIMEOUT_MS = 20_000;

/* Defensive parsing: the runtime is built against the same contract but
   response wrapping/field aliases are not pinned, so every list/object
   below accepts the plausible shapes and drops entries it cannot read
   rather than crashing or inventing values. */

type Record_ = Record<string, unknown>;

function asRecord(value: unknown): Record_ {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record_)
    : {};
}

function str(record: Record_, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return undefined;
}

function num(record: Record_, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) {
      return Number(value);
    }
  }
  return undefined;
}

function listFrom(body: unknown, ...keys: string[]): Record_[] {
  if (Array.isArray(body)) return body.map(asRecord);
  const record = asRecord(body);
  for (const key of keys) {
    if (Array.isArray(record[key])) return (record[key] as unknown[]).map(asRecord);
  }
  return [];
}

function objectFrom(body: unknown, ...keys: string[]): Record_ {
  const record = asRecord(body);
  for (const key of keys) {
    const nested = record[key];
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      return nested as Record_;
    }
  }
  return record;
}

function normalizeSettings(raw: unknown): AccountSettings {
  const record = objectFrom(raw, "settings", "accountSettings", "data");
  const proactivity = str(record, "proactivity");
  const caution = str(record, "caution");
  return {
    customInstructions:
      typeof record.customInstructions === "string" ? record.customInstructions : "",
    persona: typeof record.persona === "string" ? record.persona : null,
    showTools: record.showTools === true,
    assistantName: str(record, "assistantName", "name") ?? DEFAULT_SETTINGS.assistantName,
    mascotVariant: str(record, "mascotVariant", "mascot") ?? DEFAULT_SETTINGS.mascotVariant,
    proactivity:
      proactivity === "off" || proactivity === "proactive" ? proactivity : "quiet",
    caution:
      caution === "cautious" || caution === "autonomous" ? caution : "balanced",
    // Morning briefing is opt-in: anything but an explicit true is off.
    morningBriefing: record.morningBriefing === true
  };
}

function normalizeSession(record: Record_): ServerSession | null {
  const id = str(record, "id", "sessionId");
  if (!id) return null;
  return {
    id,
    channel: str(record, "channel") ?? "api",
    kind: record.kind === "main" ? "main" : "side",
    title: str(record, "title", "name"),
    preview: str(record, "preview", "firstMessage"),
    updatedAt: str(record, "updatedAt", "createdAt") ?? new Date(0).toISOString(),
    messages: num(record, "messages", "messageCount") ?? 0,
    archived: record.archived === true || record.status === "archived",
    tags: Array.isArray(record.tags) ? record.tags.filter((t): t is string => typeof t === "string") : [],
    pinned: record.pinned === true
  };
}

function normalizeGoal(record: Record_): GoalEntry | null {
  const id = str(record, "id");
  const title = str(record, "title", "name");
  if (!id || !title) return null;
  const status = str(record, "status");
  const progressRaw = Array.isArray(record.progress) ? record.progress : [];
  const progress = progressRaw
    .map((entry) => {
      if (typeof entry === "string") return { note: entry, at: "" };
      const item = asRecord(entry);
      const note = str(item, "note", "text", "entry");
      return note ? { note, at: str(item, "at", "createdAt") ?? "" } : null;
    })
    .filter((entry): entry is { note: string; at: string } => entry !== null);
  const percent = num(record, "progressPercent", "percent", "progressPct");
  return {
    id,
    title,
    why: str(record, "why", "reason", "description"),
    status: status === "done" || status === "paused" ? status : "active",
    targetDate: str(record, "targetDate", "due", "dueDate"),
    progress,
    progressPercent:
      percent === undefined ? undefined : Math.max(0, Math.min(100, Math.round(percent))),
    createdAt: str(record, "createdAt"),
    updatedAt: str(record, "updatedAt")
  };
}

function normalizeMemory(record: Record_): MemoryEntry | null {
  const id = str(record, "id");
  const text = str(record, "text", "content", "memory");
  if (!id || !text) return null;
  return {
    id,
    text,
    tags: Array.isArray(record.tags)
      ? record.tags.filter((tag): tag is string => typeof tag === "string")
      : [],
    source: str(record, "source") ?? "",
    createdAt: str(record, "createdAt") ?? "",
    updatedAt: str(record, "updatedAt")
  };
}

/** "goal:<id>" -> "Goal"; already-human sources pass through. */
function friendlyIdeaSource(source: string | undefined): string | undefined {
  if (!source) return undefined;
  const prefix = source.split(":")[0]?.toLowerCase() ?? "";
  const known: Record<string, string> = {
    goal: "Goal",
    todo: "To-do",
    tracking: "Tracking",
    memory: "Memory",
    artifact: "Library"
  };
  return known[prefix] ?? (source.includes(":") ? undefined : source);
}

function normalizePerson(record: Record_): PersonEntry | null {
  const id = str(record, "id");
  const name = str(record, "name", "title");
  if (!id || !name) return null;
  return {
    id,
    name,
    relationship: str(record, "relationship", "relation", "role"),
    notes: str(record, "notes", "note", "details", "facts"),
    createdAt: str(record, "createdAt"),
    updatedAt: str(record, "updatedAt")
  };
}

/**
 * One NDJSON event from POST /v1/workspace/terminal — the same stream
 * the web Computer terminal consumes. `meta` arrives first and says
 * honestly whether the command is jailed and whether it has network;
 * `exit` is last and carries the code/signal/duration.
 */
export type TerminalEvent =
  | { type: "meta"; cwd: string; jailed: boolean; network: boolean }
  | { type: "stdout" | "stderr"; data: string }
  | {
      type: "exit";
      code: number | null;
      signal: string | null;
      timedOut: boolean;
      truncated: boolean;
      durationMs: number;
      cwd: string;
    };

export interface TerminalHandle {
  /** Resolves when the stream ends; rejects with BludError on a
   *  non-200 (e.g. the owner-only 403), an AbortError-named Error
   *  after abort(), or a plain Error when the request never landed. */
  promise: Promise<void>;
  /** Aborts the request; the server kills the whole process group. */
  abort: () => void;
}

function parseTerminalEvent(line: string): TerminalEvent | null {
  let msg: unknown;
  try {
    msg = JSON.parse(line) as unknown;
  } catch {
    return null;
  }
  if (!msg || typeof msg !== "object") return null;
  const record = msg as Record<string, unknown>;
  if (record.type === "meta") {
    return {
      type: "meta",
      cwd: typeof record.cwd === "string" ? record.cwd : "",
      jailed: record.jailed === true,
      network: record.network === true
    };
  }
  if (record.type === "stdout" || record.type === "stderr") {
    return { type: record.type, data: typeof record.data === "string" ? record.data : "" };
  }
  if (record.type === "exit") {
    return {
      type: "exit",
      code: typeof record.code === "number" ? record.code : null,
      signal: typeof record.signal === "string" ? record.signal : null,
      timedOut: record.timedOut === true,
      truncated: record.truncated === true,
      durationMs: typeof record.durationMs === "number" ? record.durationMs : 0,
      cwd: typeof record.cwd === "string" ? record.cwd : ""
    };
  }
  return null;
}

export class RuntimeApi {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string
  ) {}

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetch(this.baseUrl + path, {
        ...init,
        signal: controller.signal,
        headers: {
          authorization: "Bearer " + this.token,
          ...(init.body ? { "content-type": "application/json" } : {}),
          ...init.headers
        }
      });
    } catch (caught) {
      if (caught instanceof Error && caught.name === "AbortError") {
        throw new Error("That took too long — check your connection and try again.");
      }
      throw caught;
    } finally {
      clearTimeout(timer);
    }
    const text = await response.text().catch(() => "");
    let body: unknown = null;
    try {
      body = text ? (JSON.parse(text) as unknown) : null;
    } catch {
      body = text;
    }
    if (!response.ok) {
      const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const message =
        typeof record.error === "string"
          ? record.error
          : typeof record.message === "string"
            ? record.message
            : "Request failed (" + response.status + ").";
      const code = typeof record.code === "string" ? record.code : "http_" + response.status;
      throw new BludError(response.status, code, message, body);
    }
    return body as T;
  }

  /** Liveness only; the public /healthz needs no token but carries none either. */
  async health(): Promise<{ version?: string; uptimeSeconds?: number }> {
    return this.request("/healthz");
  }

  async artifacts(): Promise<ArtifactEntry[]> {
    const body = await this.request<unknown>("/v1/artifacts");
    return listFrom(body, "artifacts", "items")
      .map((record): ArtifactEntry | null => {
        const path = str(record, "path", "id");
        if (!path) return null;
        return {
          path,
          name: str(record, "name", "title") ?? path.split("/").pop() ?? path,
          kind: str(record, "kind", "type") ?? "document",
          label: str(record, "label", "kindLabel"),
          size: num(record, "size", "bytes") ?? 0,
          updatedAt: str(record, "updatedAt", "modifiedAt", "createdAt") ?? ""
        };
      })
      .filter((entry): entry is ArtifactEntry => entry !== null);
  }

  async artifactContent(path: string): Promise<{ path: string; content: string; truncated: boolean }> {
    const body = await this.request<unknown>(
      "/v1/artifacts/content?path=" + encodeURIComponent(path)
    );
    const record = objectFrom(body, "artifact", "file", "data");
    return {
      path: str(record, "path") ?? path,
      content: typeof record.content === "string" ? record.content : "",
      truncated: record.truncated === true
    };
  }

  async saveArtifactContent(path: string, content: string): Promise<void> {
    await this.request("/v1/artifacts/content", {
      method: "PUT",
      body: JSON.stringify({ path, content })
    });
  }

  async memories(): Promise<MemoryEntry[]> {
    const body = await this.request<unknown>("/v1/memory");
    return listFrom(body, "memories", "items", "entries")
      .map(normalizeMemory)
      .filter((entry): entry is MemoryEntry => entry !== null);
  }

  async createMemory(text: string, tags: string[] = []): Promise<MemoryEntry | null> {
    const body = await this.request<unknown>("/v1/memory", {
      method: "POST",
      body: JSON.stringify(tags.length > 0 ? { text, tags } : { text })
    });
    return normalizeMemory(objectFrom(body, "memory", "entry", "data"));
  }

  async updateMemory(id: string, text: string, tags?: string[]): Promise<MemoryEntry | null> {
    const body = await this.request<unknown>("/v1/memory/" + encodeURIComponent(id), {
      method: "PUT",
      body: JSON.stringify(tags ? { text, tags } : { text })
    });
    return normalizeMemory(objectFrom(body, "memory", "entry", "data"));
  }

  async deleteMemory(id: string): Promise<void> {
    await this.request("/v1/memory/" + encodeURIComponent(id), { method: "DELETE" });
  }

  /** Raw export payload: JSON object, or a text/markdown string as sent. */
  async memoryExport(): Promise<unknown> {
    return this.request<unknown>("/v1/memory/export");
  }

  async people(): Promise<PersonEntry[]> {
    const body = await this.request<unknown>("/v1/personal/people");
    return listFrom(body, "people", "items", "entries")
      .map(normalizePerson)
      .filter((entry): entry is PersonEntry => entry !== null);
  }

  async createPerson(input: {
    name: string;
    relationship?: string;
    notes?: string;
  }): Promise<PersonEntry | null> {
    const body = await this.request<unknown>("/v1/personal/people", {
      method: "POST",
      body: JSON.stringify(input)
    });
    return normalizePerson(objectFrom(body, "person", "entry", "data"));
  }

  async updatePerson(
    id: string,
    patch: { name?: string; relationship?: string; notes?: string }
  ): Promise<PersonEntry | null> {
    const body = await this.request<unknown>("/v1/personal/people/" + encodeURIComponent(id), {
      method: "PATCH",
      body: JSON.stringify(patch)
    });
    return normalizePerson(objectFrom(body, "person", "entry", "data"));
  }

  async deletePerson(id: string): Promise<void> {
    await this.request("/v1/personal/people/" + encodeURIComponent(id), { method: "DELETE" });
  }

  async goals(): Promise<GoalEntry[]> {
    const body = await this.request<unknown>("/v1/personal/goals");
    return listFrom(body, "goals", "items", "entries")
      .map(normalizeGoal)
      .filter((entry): entry is GoalEntry => entry !== null);
  }

  async createGoal(input: {
    title: string;
    why?: string;
    targetDate?: string;
  }): Promise<GoalEntry | null> {
    const body = await this.request<unknown>("/v1/personal/goals", {
      method: "POST",
      body: JSON.stringify(input)
    });
    return normalizeGoal(objectFrom(body, "goal", "entry", "data"));
  }

  async updateGoal(id: string, patch: GoalPatch): Promise<GoalEntry | null> {
    const body = await this.request<unknown>("/v1/personal/goals/" + encodeURIComponent(id), {
      method: "PATCH",
      body: JSON.stringify(patch)
    });
    return normalizeGoal(objectFrom(body, "goal", "entry", "data"));
  }

  async deleteGoal(id: string): Promise<void> {
    await this.request("/v1/personal/goals/" + encodeURIComponent(id), { method: "DELETE" });
  }

  /* Sessions: one pinned main chat plus side chats. */

  async listSessions(): Promise<ServerSession[]> {
    const body = await this.request<unknown>("/v1/sessions?archived=all&limit=200");
    return listFrom(body, "sessions", "items")
      .map(normalizeSession)
      .filter((entry): entry is ServerSession => entry !== null);
  }

  /** Get-or-create the pinned main chat. */
  async ensureMainSession(): Promise<ServerSession | null> {
    const body = await this.request<unknown>("/v1/sessions/main", {
      method: "POST",
      body: JSON.stringify({ channel: "api" })
    });
    const session = normalizeSession(objectFrom(body, "session", "data"));
    return session ? { ...session, kind: "main" } : null;
  }

  async createSession(input: {
    channel?: string;
    kind: SessionKind;
    title?: string;
  }): Promise<ServerSession | null> {
    const body = await this.request<unknown>("/v1/sessions", {
      method: "POST",
      body: JSON.stringify({ channel: input.channel ?? "api", kind: input.kind, title: input.title })
    });
    return normalizeSession(objectFrom(body, "session", "data"));
  }

  async renameSession(id: string, title: string): Promise<void> {
    await this.request("/v1/sessions/" + encodeURIComponent(id), {
      method: "PATCH",
      body: JSON.stringify({ title })
    });
  }

  async archiveSession(id: string, archived: boolean): Promise<void> {
    await this.request("/v1/sessions/" + encodeURIComponent(id), {
      method: "PATCH",
      body: JSON.stringify({ archived })
    });
  }

  async setSessionTags(id: string, tags: string[]): Promise<string[]> {
    const body = await this.request<unknown>("/v1/sessions/" + encodeURIComponent(id), {
      method: "PATCH",
      body: JSON.stringify({ tags })
    });
    const record = asRecord(body);
    return Array.isArray(record.tags)
      ? record.tags.filter((t): t is string => typeof t === "string")
      : tags;
  }

  async setSessionPinned(id: string, pinned: boolean): Promise<void> {
    await this.request("/v1/sessions/" + encodeURIComponent(id), {
      method: "PATCH",
      body: JSON.stringify({ pinned })
    });
  }

  async sendFeedback(sessionId: string, messageKey: string, rating: 1 | -1 | 0): Promise<void> {
    await this.request("/v1/sessions/" + encodeURIComponent(sessionId) + "/feedback", {
      method: "POST",
      body: JSON.stringify({ messageKey, rating })
    });
  }

  async importConversations(conversations: unknown): Promise<{ id: string; title: string; messages: number }[]> {
    const body = await this.request<unknown>("/v1/sessions/import", {
      method: "POST",
      body: JSON.stringify({ conversations })
    });
    return listFrom(body, "imported").flatMap((record) => {
      const id = str(record, "id");
      if (!id) return [];
      return [{ id, title: str(record, "title") ?? "Imported chat", messages: num(record, "messages") ?? 0 }];
    });
  }

  /* Message queue for a session (steer the current turn, or queue a task). */

  async listQueue(sessionId: string): Promise<QueueEntry[]> {
    const body = await this.request<unknown>(
      "/v1/sessions/" + encodeURIComponent(sessionId) + "/queue"
    );
    return listFrom(body, "queue", "items", "entries")
      .map((record): QueueEntry | null => {
        const id = str(record, "id");
        const text = str(record, "text", "prompt", "message");
        if (!id || !text) return null;
        return {
          id,
          text,
          kind: record.kind === "steer" ? "steer" : "task",
          createdAt: str(record, "createdAt"),
          status: str(record, "status")
        };
      })
      .filter((entry): entry is QueueEntry => entry !== null);
  }

  async enqueue(sessionId: string, text: string, kind: QueueKind): Promise<QueueEntry | null> {
    const body = await this.request<unknown>(
      "/v1/sessions/" + encodeURIComponent(sessionId) + "/queue",
      { method: "POST", body: JSON.stringify({ text, kind }) }
    );
    const record = objectFrom(body, "item", "queueItem", "entry", "data");
    const id = str(record, "id");
    if (!id) return null;
    return {
      id,
      text: str(record, "text", "prompt") ?? text,
      kind: record.kind === "steer" || record.kind === "task" ? record.kind : kind,
      createdAt: str(record, "createdAt"),
      status: str(record, "status")
    };
  }

  /** False when the item was already gone (drained or cancelled). */
  async deleteQueueItem(sessionId: string, itemId: string): Promise<boolean> {
    const body = await this.request<unknown>(
      "/v1/sessions/" +
        encodeURIComponent(sessionId) +
        "/queue/" +
        encodeURIComponent(itemId),
      { method: "DELETE" }
    );
    return asRecord(body).removed !== false;
  }

  /* Approvals, activity, ideas. */

  async approvals(): Promise<ApprovalEntry[]> {
    const body = await this.request<unknown>("/v1/approvals");
    return listFrom(body, "approvals", "items", "pending")
      .map((record): ApprovalEntry | null => {
        const id = str(record, "id");
        const title = str(record, "title", "summary", "action", "name");
        if (!id || !title) return null;
        return {
          id,
          title,
          // Runtime shape: action + why + target. The raw tool name
          // is deliberately not surfaced.
          detail: str(record, "why", "detail", "description", "reason", "body"),
          message: str(record, "message"),
          chatTitle: str(record, "chatTitle"),
          requestedBy: str(record, "requestedBy"),
          expiresAt: str(record, "expiresAt"),
          action: str(record, "target", "actionLabel"),
          risk: str(record, "risk", "riskLevel"),
          createdAt: str(record, "createdAt", "requestedAt"),
          status: str(record, "status")
        };
      })
      .filter((entry): entry is ApprovalEntry => entry !== null)
      .filter(
        (entry) =>
          (!entry.status || entry.status === "pending") &&
          (!entry.expiresAt || Date.parse(entry.expiresAt) > Date.now())
      );
  }

  async decideApproval(id: string, decision: "approve" | "reject"): Promise<void> {
    await this.request("/v1/approvals/" + encodeURIComponent(id), {
      method: "POST",
      body: JSON.stringify({ decision })
    });
  }

  async activity(): Promise<ActivityEntry[]> {
    const body = await this.request<unknown>("/v1/activity");
    return listFrom(body, "activity", "items", "entries", "events")
      .map((record, index): ActivityEntry | null => {
        const title = str(record, "title", "summary", "label", "action", "name", "detail");
        if (!title) return null;
        return {
          id: str(record, "id") ?? "activity-" + index,
          title,
          detail: str(record, "detail", "description", "body"),
          kind: str(record, "kind", "type")?.replace(/_/g, " "),
          status: str(record, "status"),
          at: str(record, "at", "createdAt", "updatedAt", "timestamp")
        };
      })
      .filter((entry): entry is ActivityEntry => entry !== null);
  }

  async ideas(): Promise<IdeaEntry[]> {
    const body = await this.request<unknown>("/v1/ideas");
    return listFrom(body, "ideas", "items", "entries")
      .map((record): IdeaEntry | null => {
        const id = str(record, "id");
        const title = str(record, "title", "name", "summary");
        const prompt = str(record, "prompt", "text", "action");
        if (!id || (!title && !prompt)) return null;
        return {
          id,
          title: title ?? (prompt as string),
          prompt: prompt ?? (title as string),
          why: str(record, "why", "reason", "rationale", "detail", "description"),
          source: friendlyIdeaSource(str(record, "source", "origin")),
          createdAt: str(record, "createdAt")
        };
      })
      .filter((entry): entry is IdeaEntry => entry !== null);
  }

  async dismissIdea(id: string): Promise<void> {
    await this.request("/v1/ideas/" + encodeURIComponent(id) + "/dismiss", {
      method: "POST",
      body: JSON.stringify({})
    });
  }

  async todos(): Promise<TodoEntry[]> {
    const body = await this.request<{ todos?: TodoEntry[] }>("/v1/personal/todos");
    return body.todos ?? [];
  }

  async projects(): Promise<ProjectEntry[]> {
    const body = await this.request<{ projects?: ProjectEntry[] }>("/v1/projects");
    return body.projects ?? [];
  }

  async createProject(name: string, instructions: string): Promise<ProjectEntry> {
    const body = await this.request<{ project: ProjectEntry }>("/v1/projects", {
      method: "POST",
      body: JSON.stringify({ name, instructions })
    });
    return body.project;
  }

  async updateProject(id: string, patch: { name?: string; instructions?: string }): Promise<ProjectEntry> {
    const body = await this.request<{ project: ProjectEntry }>("/v1/projects/" + encodeURIComponent(id), {
      method: "PATCH",
      body: JSON.stringify(patch)
    });
    return body.project;
  }

  async deleteProject(id: string): Promise<void> {
    await this.request("/v1/projects/" + encodeURIComponent(id), { method: "DELETE" });
  }

  async accountSettings(): Promise<AccountSettings> {
    return normalizeSettings(await this.request<unknown>("/v1/account/settings"));
  }

  /** Saved settings, or null when the runtime answered with a bare ack
      (callers then keep their own values, which the server accepted). */
  async saveAccountSettings(patch: AccountSettingsPatch): Promise<AccountSettings | null> {
    const body = await this.request<unknown>("/v1/account/settings", {
      method: "PUT",
      body: JSON.stringify(patch)
    });
    // A runtime that answers with only an ack keeps the caller's values:
    // merge the patch over defaults rather than resetting the form.
    const record = objectFrom(body, "settings", "data");
    const looksLikeSettings = Object.keys(record).some((key) =>
      [
        "customInstructions",
        "persona",
        "assistantName",
        "mascotVariant",
        "proactivity",
        "caution",
        "morningBriefing"
      ].includes(key)
    );
    return looksLikeSettings ? normalizeSettings(body) : null;
  }

  async usage(): Promise<UsageEntry> {
    return this.request<UsageEntry>("/v1/account/usage");
  }

  async jobs(): Promise<JobEntry[]> {
    const body = await this.request<{ jobs?: JobEntry[] }>("/v1/jobs");
    return body.jobs ?? [];
  }

  async workspaceTree(path = ""): Promise<{ path: string; entries: WorkspaceEntry[]; truncated: boolean }> {
    const query = path ? "?path=" + encodeURIComponent(path) : "";
    return this.request("/v1/workspace/tree" + query);
  }

  async workspaceFile(path: string): Promise<WorkspaceFile> {
    return this.request("/v1/workspace/file?path=" + encodeURIComponent(path));
  }

  async saveWorkspaceFile(path: string, content: string): Promise<void> {
    await this.request("/v1/workspace/file", {
      method: "PUT",
      body: JSON.stringify({ path, content })
    });
  }

  /**
   * The connectors catalog. Throws BludError 404 on runtimes without
   * the endpoint — callers fall back to the GitHub-only status rather
   * than showing a catalog that does not exist.
   */
  async connectors(): Promise<ConnectorEntry[]> {
    const body = await this.request<{ connectors?: ConnectorEntry[] }>("/v1/connectors");
    return body.connectors ?? [];
  }

  /**
   * Start one-tap OAuth: the runtime returns the provider authorize
   * URL to open in the browser; the server callback completes the
   * connection, and the catalog is refetched when the app foregrounds.
   * Shopify-style flows pass the shop domain.
   */
  async startOAuth(id: string, shop?: string): Promise<{ authorizeUrl: string }> {
    return this.request("/v1/connectors/" + encodeURIComponent(id) + "/oauth/start", {
      method: "POST",
      body: JSON.stringify(shop ? { shop } : {})
    });
  }

  async testConnector(id: string): Promise<{ ok?: boolean; message?: string }> {
    return this.request("/v1/connectors/" + encodeURIComponent(id) + "/test", { method: "POST" });
  }

  async disconnectConnector(id: string): Promise<void> {
    await this.request("/v1/connectors/" + encodeURIComponent(id), { method: "DELETE" });
  }

  async workspaceSearch(
    query: string
  ): Promise<{ matches: { path: string; line: number; text: string }[]; truncated: boolean }> {
    const body = await this.request<{
      matches?: { path: string; line: number; text: string }[];
      truncated?: boolean;
    }>("/v1/workspace/search", { method: "POST", body: JSON.stringify({ query, limit: 100 }) });
    return { matches: body.matches ?? [], truncated: body.truncated ?? false };
  }

  /**
   * Run one command in the server workspace, streaming NDJSON events
   * to onEvent as they arrive — the mobile twin of the web terminal.
   *
   * XMLHttpRequest + onprogress rather than fetch: React Native's
   * fetch cannot reliably stream a response body, while XHR exposes
   * the partial responseText as chunks land. cwd is workspace-relative
   * ("" is the root) and is passed on every call, exactly like web;
   * the caller tracks it (including intercepting `cd`, as web does).
   * timeoutMs matches web's 120s ask; the XHR timeout sits just above
   * it so the server's own kill/exit event wins over a client abort.
   */
  terminal(command: string, cwd: string, onEvent: (event: TerminalEvent) => void): TerminalHandle {
    const xhr = new XMLHttpRequest();
    let settled = false;
    const promise = new Promise<void>((resolve, reject) => {
      let consumed = 0;
      let buffer = "";
      const drain = (final: boolean) => {
        const text = xhr.responseText ?? "";
        if (text.length > consumed) {
          buffer += text.slice(consumed);
          consumed = text.length;
        }
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (line.trim()) {
            const event = parseTerminalEvent(line);
            if (event) onEvent(event);
          }
          newline = buffer.indexOf("\n");
        }
        if (final && buffer.trim()) {
          const event = parseTerminalEvent(buffer);
          if (event) onEvent(event);
          buffer = "";
        }
      };
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      xhr.open("POST", this.baseUrl + "/v1/workspace/terminal");
      xhr.setRequestHeader("authorization", "Bearer " + this.token);
      xhr.setRequestHeader("content-type", "application/json");
      xhr.timeout = 130_000;
      xhr.onprogress = () => {
        // Only a 200 carries the NDJSON stream; an error body is
        // parsed whole in onload so it can surface as a BludError.
        if (xhr.status === 200) drain(false);
      };
      xhr.onload = () => {
        if (settled) return;
        if (xhr.status === 200) {
          drain(true);
          settled = true;
          resolve();
          return;
        }
        let body: unknown = null;
        try {
          body = xhr.responseText ? (JSON.parse(xhr.responseText) as unknown) : null;
        } catch {
          body = xhr.responseText;
        }
        const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
        const message =
          typeof record.error === "string"
            ? record.error
            : typeof record.message === "string"
              ? record.message
              : "Request failed (" + xhr.status + ").";
        const code = typeof record.code === "string" ? record.code : "http_" + xhr.status;
        fail(new BludError(xhr.status, code, message, body));
      };
      xhr.onerror = () => {
        fail(new Error("Command failed — check your connection and try again."));
      };
      xhr.ontimeout = () => {
        fail(new Error("That took too long — check your connection and try again."));
      };
      xhr.onabort = () => {
        const error = new Error("Stopped.");
        error.name = "AbortError";
        fail(error);
      };
      xhr.send(JSON.stringify({ command, cwd, timeoutMs: 120_000 }));
    });
    return {
      promise,
      abort: () => {
        if (!settled) xhr.abort();
      }
    };
  }
}

/**
 * The API for the signed-in session, or null when there is no usable
 * runtime URL (the app still works on-device; server panels say so).
 */
export function useRuntimeApi(): RuntimeApi | null {
  const { config, session, allowInsecureHttp } = useRuntime();
  return useMemo(() => {
    if (!session || config.baseUrl.length === 0) return null;
    if (baseUrlProblem(config.baseUrl, allowInsecureHttp) !== null) return null;
    return new RuntimeApi(config.baseUrl, session.token);
  }, [allowInsecureHttp, config.baseUrl, session]);
}
