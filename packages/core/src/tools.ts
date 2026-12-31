import type { Config } from "./config.js";
import type { Store } from "./store.js";
import type { ToolSpec } from "./model.js";

export interface ToolContext {
  workspaceDir: string;
  store: Store;
  config: Config;
  sessionId?: string;
  /** Session channel ("web", "delegate", "cron", ...), when known. */
  channel?: string;
  /**
   * Account that owns the session running this turn. Undefined for operator,
   * legacy and channel-originated sessions, which share the operator scope
   * (workspace root, unscoped memories).
   */
  accountId?: string;
  /**
   * The owner account (runtime Accounts.isOwner): exec-gate privilege
   * only — may run unjailed subprocesses under BLUD_ALLOW_UNJAILED=1
   * like the operator principal. Data scope stays the account's own
   * (accountId above); this never widens workspace/memory tenancy.
   * Undefined/false for every other account and channel scope.
   */
  owner?: boolean;
  signal?: AbortSignal;
  /**
   * Token for a platform the account running this turn has connected
   * (see the runtime's Connections store). Undefined when not connected.
   */
  connectionToken?(provider: string): Promise<string | undefined>;
  /**
   * Mark the turn account's stored connection for `provider` as
   * stale/needs-reconnect (e.g. GitHub answered 401 for its token).
   * Best-effort: tools call it so connection status can surface the
   * reconnect prompt instead of claiming a healthy connection.
   */
  connectionStale?(provider: string): Promise<void> | void;
  /**
   * Clear the turn account's stale mark for `provider` after a live
   * provider call just succeeded with its stored credential — a
   * connection falsely marked stale (or since healed) must stop
   * prompting a reconnect once it demonstrably works. Best-effort.
   */
  connectionVerified?(provider: string): Promise<void> | void;
  /** Lazy tool groups: activate named tools for the rest of this turn. */
  activateTools?(names: string[]): string[];
}

/**
 * May this turn run unjailed subprocesses under BLUD_ALLOW_UNJAILED=1?
 * The operator principal (no accountId) and the owner account
 * (ctx.owner) may; every other signed-in account and channel scope
 * may not. Exec-gate only — data-scope checks keep using accountId.
 */
export function hasExecPrivilege(ctx: ToolContext): boolean {
  return !ctx.accountId || ctx.owner === true;
}

export interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /**
   * Lazy-loading group. Ungrouped (or "core") tools are always offered;
   * grouped tools are offered only when the user's message matches their
   * keywords, they were used recently in the session, or tool_search
   * activates them. Keeps schema tokens bounded on small-context models
   * (Groq free tier: 7k input tokens/minute) as the toolset grows.
   */
  group?: string;
  keywords?: string[];
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<unknown>;
}

/**
 * Machine-readable, user-safe description of a classified failure.
 * `message` is the ONLY text a client may headline: plain copy with
 * no provider status, env var names or internal detail (that lives
 * in ToolError.detail / the operator log). `retryable` says whether
 * re-running the same turn could plausibly succeed — auth/config
 * failures are never retryable, so clients must not offer Retry.
 * `action` names the recovery affordance, e.g. "reconnect_github".
 */
export interface ToolErrorInfo {
  code: string;
  message: string;
  action?: string;
  retryable: boolean;
}

export interface ToolErrorOptions {
  code?: string;
  action?: string;
  retryable?: boolean;
  /** Operator-only detail (raw provider status/body). Never shown to users or the model. */
  detail?: string;
  /**
   * User-facing copy for info.message when the error's own message
   * carries model-useful detail (endpoint, status) that must not
   * headline to the user. Defaults to the message itself.
   */
  userMessage?: string;
}

export class ToolError extends Error {
  readonly code?: string;
  readonly action?: string;
  readonly retryable?: boolean;
  readonly detail?: string;
  readonly userMessage?: string;

  constructor(message: string, options: ToolErrorOptions = {}) {
    super(message);
    this.name = "ToolError";
    if (options.code !== undefined) this.code = options.code;
    if (options.action !== undefined) this.action = options.action;
    if (options.retryable !== undefined) this.retryable = options.retryable;
    if (options.detail !== undefined) this.detail = options.detail;
    if (options.userMessage !== undefined) this.userMessage = options.userMessage;
  }

  /** The classified, user-safe payload, when this error carries one. */
  get info(): ToolErrorInfo | undefined {
    if (!this.code) return undefined;
    return {
      code: this.code,
      message: this.userMessage ?? this.message,
      ...(this.action ? { action: this.action } : {}),
      retryable: this.retryable ?? true
    };
  }
}

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();

  register(tool: Tool): void {
    if (this.tools.has(tool.name)) throw new ToolError("duplicate tool: " + tool.name);
    this.tools.set(tool.name, tool);
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  /** Rank tools by query match over name, group, keywords, description. */
  search(query: string, limit = 12): Tool[] {
    const terms = query.toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    if (terms.length === 0) return [];
    return [...this.tools.values()]
      .map((tool) => {
        const hay = {
          name: tool.name.replace(/_/g, " "),
          group: tool.group ?? "",
          keywords: (tool.keywords ?? []).join(" "),
          description: tool.description.toLocaleLowerCase()
        };
        let score = 0;
        for (const term of terms) {
          if (hay.name.includes(term)) score += 4;
          if (hay.group.includes(term)) score += 3;
          if (hay.keywords.toLocaleLowerCase().includes(term)) score += 3;
          if (hay.description.includes(term)) score += 1;
        }
        return { tool, score };
      })
      .filter(({ score }) => score > 0)
      .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
      .slice(0, Math.max(1, limit))
      .map(({ tool }) => tool);
  }

  names(): string[] {
    return [...this.tools.keys()].sort();
  }

  specs(): ToolSpec[] {
    return [...this.tools.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters }));
  }

  async call(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<unknown> {
    const tool = this.tools.get(name);
    if (!tool) throw new ToolError("unknown tool: " + name);

    const required = tool.parameters.required;
    if (Array.isArray(required)) {
      for (const key of required) {
        if (typeof key === "string" && !(key in args)) {
          throw new ToolError("missing required argument for " + name + ": " + key);
        }
      }
    }
    return tool.run(args, ctx);
  }
}

export function stringArg(args: Record<string, unknown>, key: string, fallback?: string): string {
  const value = args[key];
  if (typeof value === "string") return value;
  if (fallback !== undefined) return fallback;
  throw new ToolError("argument " + key + " must be a string");
}

export function numberArg(args: Record<string, unknown>, key: string, fallback: number): number {
  const value = args[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

/**
 * Meta-tool for lazy groups: search the full tool catalogue and activate
 * matches for the rest of the turn. Always offered (core group).
 */
export function registerToolSearchTool(registry: ToolRegistry): void {
  registry.register({
    name: "tool_search",
    description:
      "Search for additional tools by capability (e.g. 'code git repository', 'browser', 'weather', 'todo', 'places', 'image') and activate them for this conversation. ALWAYS use this before claiming you cannot do something — most capabilities exist but are hidden to save context.",
    parameters: {
      type: "object",
      properties: { query: { type: "string", description: "Capability to find, in plain words." } },
      required: ["query"]
    },
    async run(args, ctx) {
      const found = registry.search(stringArg(args, "query"));
      const activated = ctx.activateTools ? ctx.activateTools(found.map((tool) => tool.name)) : [];
      // Never disclose withheld tools (skill/exclude/GitHub gates): only
      // tools that actually activated in this session are reported.
      const visible = found.filter((tool) => activated.includes(tool.name));
      return {
        activated,
        tools: visible.map((tool) => ({
          name: tool.name,
          group: tool.group ?? "core",
          description: tool.description,
          active: activated.includes(tool.name)
        })),
        note: activated.length
          ? "Activated tools are available from your next step."
          : "No matching tools could be activated in this conversation."
      };
    }
  });
}
