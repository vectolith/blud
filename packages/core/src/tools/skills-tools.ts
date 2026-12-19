import { runInSandbox } from "@blud/computer/sandbox.js";
import type { SkillCallContext, SkillRegistry } from "@blud/skills";
import { hasExecPrivilege, numberArg, stringArg, ToolError, type ToolContext, type ToolRegistry } from "../tools.js";

const STATE = "session_state";

interface StateRecord {
  id: string;
  sessionId: string;
  key: string;
  value: unknown;
  updatedAt: string;
}

function stateId(sessionId: string, key: string): string {
  return sessionId + ":" + key;
}

/** Stash bounds: one value, and the whole session's scratch space. */
export const STASH_VALUE_MAX_BYTES = 1024 * 1024;
export const STASH_SESSION_MAX_BYTES = 8 * 1024 * 1024;
const STASH_KEY_MAX_CHARS = 200;

function serializedBytes(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "null", "utf8");
  } catch {
    throw new ToolError("stash value must be JSON-serializable");
  }
}

/** Session-scoped scratch: a skill can park a big result and read it next turn. */
export function skillState(store: ToolContext["store"], sessionId: string) {
  return {
    async stash(key: string, value: unknown): Promise<void> {
      if (key.length === 0 || key.length > STASH_KEY_MAX_CHARS) {
        throw new ToolError("stash key must be 1-" + STASH_KEY_MAX_CHARS + " characters");
      }
      const bytes = serializedBytes(value);
      if (bytes > STASH_VALUE_MAX_BYTES) {
        throw new ToolError(
          "stash value is " + bytes + " bytes; the per-value cap is " + STASH_VALUE_MAX_BYTES
        );
      }
      const existing = await store.list<StateRecord>(STATE);
      const sessionBytes = existing
        .filter((record) => record.sessionId === sessionId && record.key !== key)
        .reduce((sum, record) => sum + serializedBytes(record.value), 0);
      if (sessionBytes + bytes > STASH_SESSION_MAX_BYTES) {
        throw new ToolError(
          "stash session cap exceeded (" + STASH_SESSION_MAX_BYTES + " bytes); recall or overwrite a key first"
        );
      }
      await store.put<StateRecord>(STATE, {
        id: stateId(sessionId, key),
        sessionId,
        key,
        value,
        updatedAt: new Date().toISOString()
      });
    },
    async recall(key: string): Promise<unknown> {
      const record = await store.get<StateRecord>(STATE, stateId(sessionId, key));
      return record?.value;
    }
  };
}

function skillNamesArg(args: Record<string, unknown>): string[] | undefined {
  if (args.skills === undefined) return undefined;
  if (!Array.isArray(args.skills) || args.skills.some((name) => typeof name !== "string")) {
    throw new ToolError("argument skills must be an array of strings");
  }
  return args.skills as string[];
}

async function sessionSkillNames(ctx: ToolContext, explicit?: string[]): Promise<string[]> {
  const session = ctx.sessionId
    ? await ctx.store.get<{ id: string; skills?: string[] }>("sessions", ctx.sessionId)
    : undefined;
  const own = session?.skills ?? [];
  if (explicit && explicit.length > 0) {
    // An explicit list may only NARROW the session's skills. Loading
    // arbitrary skills by name would widen a skill-scoped session to
    // functions its scope never granted. Sessions with no skills of
    // their own (plain chat) keep the explicit-list behaviour.
    if (own.length > 0) {
      const widened = explicit.filter((name) => !own.includes(name));
      if (widened.length > 0) {
        throw new ToolError(
          "skills not loaded in this session: " + widened.join(", ") +
            " (session skills: " + own.join(", ") + ")"
        );
      }
    }
    return explicit;
  }
  return own;
}

/**
 * The code path: the model writes one program and calls skill functions as
 * globals inside the sandbox. Only the session's loaded skills appear there.
 *
 * The JSON path stays for small models: call_skill_function takes name + args
 * and runs the handler in-process with the same context.
 */
export function registerSkillTools(registry: ToolRegistry, skills: SkillRegistry): void {
  registry.register({
    name: "run_code",
    description:
      "Write and run JavaScript that calls your loaded skill functions as globals, then returns a value. " +
      "Use console.log for notes; the return value comes back to you. This is the main way to do multi-step work.",
    parameters: {
      type: "object",
      properties: {
        code: { type: "string", description: "JavaScript body. Skill functions are async globals; return a value." },
        skills: { type: "array", items: { type: "string" }, description: "Optional skill names to load for this run." },
        timeout_ms: { type: "number" }
      },
      required: ["code"]
    },
    async run(args, ctx) {
      const names = await sessionSkillNames(ctx, skillNamesArg(args));
      const sessionId = ctx.sessionId ?? "ad-hoc";
      const state = skillState(ctx.store, sessionId);
      const callCtx: SkillCallContext = {
        sessionId,
        workspaceDir: ctx.workspaceDir,
        stash: state.stash,
        recall: state.recall
      };
      const skillGlobals = skills.sandboxGlobals(names, callCtx);
      const globals: Record<string, (...callArgs: unknown[]) => Promise<unknown>> = {
        ...skillGlobals,
        stash: async (key: unknown, value: unknown) => {
          await state.stash(String(key), value);
          return { stored: true, key: String(key) };
        },
        recall: async (key: unknown) => ({ key: String(key), value: await state.recall(String(key)) })
      };
      const code = stringArg(args, "code");
      if (code.length > 262144) throw new ToolError("argument code too long (max 262144 chars)");
      const result = await runInSandbox({
        code,
        functions: globals,
        cwd: ctx.workspaceDir,
        timeoutMs: Math.min(Math.max(numberArg(args, "timeout_ms", ctx.config.exec.timeoutMs), 1), ctx.config.exec.maxTimeoutMs),
        maxBytes: ctx.config.exec.maxBytes,
        signal: ctx.signal,
        // Operator scope masks tenant workspaces; the owner account
        // runs in its own workspace with nothing to mask, but shares
        // the operator's unjailed-exec privilege (lane A wiring:
        // without `operator` here run_code refused even the operator
        // under BLUD_ALLOW_UNJAILED=1).
        maskAccounts: !ctx.accountId,
        operator: hasExecPrivilege(ctx)
      });
      return {
        ok: result.ok,
        value: result.value,
        logs: result.logs,
        error: result.error,
        loadedSkills: names,
        availableFunctions: Object.keys(globals),
        durationMs: result.durationMs
      };
    }
  });

  registry.register({
    name: "call_skill_function",
    description: "JSON fallback for small models: call one skill function by name with an arguments object.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        arguments: { type: "object" },
        skills: { type: "array", items: { type: "string" } }
      },
      required: ["name"]
    },
    async run(args, ctx) {
      const names = await sessionSkillNames(ctx, skillNamesArg(args));
      const sessionId = ctx.sessionId ?? "ad-hoc";
      const state = skillState(ctx.store, sessionId);
      const fnName = stringArg(args, "name");
      const globals = skills.sandboxGlobals(names, {
        sessionId,
        workspaceDir: ctx.workspaceDir,
        stash: state.stash,
        recall: state.recall
      });
      if (
        args.arguments !== undefined &&
        (!args.arguments || typeof args.arguments !== "object" || Array.isArray(args.arguments))
      ) {
        throw new ToolError("argument arguments must be an object");
      }
      const fn = Object.hasOwn(globals, fnName) ? globals[fnName] : undefined;
      if (!fn) throw new Error("no function " + fnName + " in skills " + (names.join(", ") || "(none)"));
      const payload = (args.arguments as Record<string, unknown> | undefined) ?? {};
      return await fn(payload);
    }
  });

  registry.register({
    name: "stash",
    description: "Save a value for this conversation so a later turn (or a skill) can read it.",
    parameters: {
      type: "object",
      properties: { key: { type: "string" }, value: { description: "Any JSON value." } },
      required: ["key"]
    },
    async run(args, ctx) {
      if (!ctx.sessionId) throw new Error("stash needs a session");
      await skillState(ctx.store, ctx.sessionId).stash(stringArg(args, "key"), args.value);
      return { stored: true, key: stringArg(args, "key") };
    }
  });

  registry.register({
    name: "recall",
    description: "Read a value saved with stash in this conversation.",
    parameters: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
    async run(args, ctx) {
      if (!ctx.sessionId) throw new Error("recall needs a session");
      const value = await skillState(ctx.store, ctx.sessionId).recall(stringArg(args, "key"));
      return { key: stringArg(args, "key"), found: value !== undefined, value };
    }
  });
}
