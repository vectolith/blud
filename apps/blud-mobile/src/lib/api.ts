/**
 * The runtime endpoints @blud/sdk does not wrap yet: artifacts, memory,
 * goals/todos, projects, account settings (persona / custom
 * instructions), usage, scheduled jobs, the workspace file tree, and
 * the workspace terminal stream.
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
  kind: "document" | "app" | "chart";
  size: number;
  updatedAt: string;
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
  createdAt?: string;
  updatedAt?: string;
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
}

export interface UsageEntry {
  sessions: number;
  messages: number;
  uploads: number;
  uploadsBytes: number;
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
  /** How it connects: "api-key", "oauth", "device", … as sent. */
  auth?: string;
  setupSteps?: string[];
  /** Multi-field credential form, when connect needs more than one value. */
  credentialFields?: {
    key: string;
    label: string;
    secret?: boolean;
    placeholder?: string;
    optional?: boolean;
  }[];
  accountLabel?: string;
  accessLevel?: string;
  accessWarning?: string;
}

const TIMEOUT_MS = 20_000;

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
    const body = await this.request<{ artifacts?: ArtifactEntry[] }>("/v1/artifacts");
    return body.artifacts ?? [];
  }

  async artifactContent(path: string): Promise<{ path: string; content: string; truncated: boolean }> {
    return this.request("/v1/artifacts/content?path=" + encodeURIComponent(path));
  }

  async memories(): Promise<MemoryEntry[]> {
    const body = await this.request<{ memories?: MemoryEntry[] }>("/v1/memory");
    return body.memories ?? [];
  }

  async updateMemory(id: string, text: string): Promise<MemoryEntry> {
    const body = await this.request<{ memory: MemoryEntry }>("/v1/memory/" + encodeURIComponent(id), {
      method: "PUT",
      body: JSON.stringify({ text })
    });
    return body.memory;
  }

  async deleteMemory(id: string): Promise<void> {
    await this.request("/v1/memory/" + encodeURIComponent(id), { method: "DELETE" });
  }

  async goals(): Promise<GoalEntry[]> {
    const body = await this.request<{ goals?: GoalEntry[] }>("/v1/personal/goals");
    return body.goals ?? [];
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
    const body = await this.request<{ settings: AccountSettings }>("/v1/account/settings");
    return body.settings;
  }

  async saveAccountSettings(patch: {
    customInstructions?: string;
    persona?: string | null;
  }): Promise<AccountSettings> {
    const body = await this.request<{ settings: AccountSettings }>("/v1/account/settings", {
      method: "PUT",
      body: JSON.stringify(patch)
    });
    return body.settings;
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

  /** Credentials go straight to the runtime; never stored on the phone. */
  async connectConnector(id: string, credential: string | Record<string, string>): Promise<void> {
    await this.request("/v1/connectors/" + encodeURIComponent(id) + "/connect", {
      method: "POST",
      body: JSON.stringify(
        typeof credential === "string" ? { token: credential } : { fields: credential }
      )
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
