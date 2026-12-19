import { fetchLimited } from "@blud/computer/http.js";
import { listDir, readTextFile, resolveWithinReal, writeTextFile } from "@blud/computer/fs.js";
import { execCommand } from "@blud/computer/exec.js";
import { operatorOnlyUnjailedRefusal } from "@blud/computer/jail.js";
import { hasExecPrivilege, numberArg, stringArg, ToolError, type ToolRegistry } from "../tools.js";
import { mkdir, stat } from "node:fs/promises";

/** Computer tools: shell, files and HTTP, all confined to the agent workspace. */
export function registerComputerTools(
  registry: ToolRegistry,
  fetchFn: typeof fetchLimited = fetchLimited
): void {
  registry.register({
    name: "exec",
    description: "Run a shell command in the agent workspace (real shell: git clone, curl, npm install, builds, lint, tests) and return stdout, stderr and the exit code. cwd is a workspace-relative directory; env adds variables (secrets/proxy/loader names are refused by the scrubber); input is fed to stdin.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to run." },
        timeout_ms: { type: "number", description: "Optional timeout in milliseconds (clamped to the operator ceiling, default 600s)." },
        cwd: { type: "string", description: "Workspace-relative working directory (default: workspace root)." },
        env: { type: "object", description: "Extra environment variables (string values, max 32)." },
        input: { type: "string", description: "Text fed to the command's stdin." }
      },
      required: ["command"]
    },
    async run(args, ctx) {
      const command = stringArg(args, "command");
      if (!command.trim()) throw new ToolError("argument command must not be empty");
      if (command.length > 32768) throw new ToolError("argument command too long (max 32768 chars)");
      // Timeouts are clamped to the operator's ceiling (default 600s,
      // BLUD_EXEC_MAX_TIMEOUT_MS) — model-chosen and configured alike.
      const timeoutMs = Math.min(
        Math.max(numberArg(args, "timeout_ms", ctx.config.exec.timeoutMs), 1),
        ctx.config.exec.maxTimeoutMs
      );
      // Unjailed under BLUD_ALLOW_UNJAILED=1 is operator/owner-only;
      // any other signed-in account gets an honest 403-style tool
      // error instead of a host-wide shell (see @blud/computer jail.ts).
      // maskAccounts stays operator-scope-only: the owner account's
      // workspace is its own accounts/<id> dir, with nothing to mask.
      const refusal = operatorOnlyUnjailedRefusal(hasExecPrivilege(ctx));
      if (refusal) throw new ToolError(refusal);
      await mkdir(ctx.workspaceDir, { recursive: true });
      // cwd stays inside the caller's workspace (symlink-aware, and
      // operator scope still cannot enter accounts/): a relative
      // project dir is capacity, an escape hatch is not.
      let cwd = ctx.workspaceDir;
      if (args.cwd !== undefined) {
        const rel = stringArg(args, "cwd");
        cwd = await resolveWithinReal(ctx.workspaceDir, rel, {
          maskAccounts: !ctx.accountId
        }).catch(() => {
          throw new ToolError("cwd must be a directory inside the workspace: " + rel);
        });
        const info = await stat(cwd).catch(() => undefined);
        if (!info?.isDirectory()) {
          throw new ToolError("cwd must be a directory inside the workspace: " + rel);
        }
      }
      let env: Record<string, string> | undefined;
      if (args.env !== undefined) {
        if (!args.env || typeof args.env !== "object" || Array.isArray(args.env)) {
          throw new ToolError("argument env must be an object of strings");
        }
        const entries = Object.entries(args.env as Record<string, unknown>);
        if (entries.length > 32) throw new ToolError("argument env must have at most 32 entries");
        env = {};
        for (const [key, value] of entries) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== "string" || value.length > 8192) {
            throw new ToolError("argument env." + key + " must be a valid name with a string value (max 8192 chars)");
          }
          env[key] = value;
        }
      }
      if (args.input !== undefined && (typeof args.input !== "string" || args.input.length > 262144)) {
        throw new ToolError("argument input must be a string of at most 262144 chars");
      }
      const result = await execCommand(command, {
        cwd,
        ...(env ? { env } : {}),
        ...(typeof args.input === "string" ? { input: args.input } : {}),
        maxConcurrent: ctx.config.exec.maxConcurrent,
        timeoutMs,
        maxBytes: ctx.config.exec.maxBytes,
        // Default off (BLUD_EXEC_NETWORK=1 opts in); see ExecConfig.
        network: ctx.config.exec.network,
        signal: ctx.signal,
        maskAccounts: !ctx.accountId,
        operator: hasExecPrivilege(ctx)
      });
      return {
        code: result.code,
        signal: result.signal,
        timedOut: result.timedOut,
        aborted: result.aborted ?? false,
        truncated: result.truncated,
        durationMs: result.durationMs,
        stdout: result.stdout,
        stderr: result.stderr
      };
    }
  });

  registry.register({
    name: "fs_read",
    description: "Read a text file from the workspace. Paths are relative to the workspace root. For a file larger than one read, page through it with offset_bytes (the result's truncated flag and bytes total say how far to go).",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        offset_bytes: { type: "number", description: "Byte offset to start reading at (default 0)." },
        max_bytes: { type: "number", description: "Bytes to read this call (clamped to the operator cap)." }
      },
      required: ["path"]
    },
    async run(args, ctx) {
      const maxBytes = Math.min(
        Math.max(numberArg(args, "max_bytes", ctx.config.exec.maxBytes), 1),
        ctx.config.exec.maxBytes
      );
      return readTextFile(ctx.workspaceDir, stringArg(args, "path"), maxBytes, {
        maskAccounts: !ctx.accountId,
        offsetBytes: Math.max(0, numberArg(args, "offset_bytes", 0))
      });
    }
  });

  registry.register({
    name: "fs_write",
    description: "Create or overwrite a text file in the workspace. Paths are relative to the workspace root.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"]
    },
    async run(args, ctx) {
      return writeTextFile(ctx.workspaceDir, stringArg(args, "path"), stringArg(args, "content"), {
        maskAccounts: !ctx.accountId
      });
    }
  });

  registry.register({
    name: "fs_list",
    description: "List a directory in the workspace.",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "Directory, defaults to the workspace root." } },
      required: []
    },
    async run(args, ctx) {
      return listDir(ctx.workspaceDir, args.path === undefined ? "." : stringArg(args, "path"), {
        maskAccounts: !ctx.accountId
      });
    }
  });

  registry.register({
    name: "http_fetch",
    description: "Fetch an http or https URL and return its status and body text (size capped).",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string" },
        method: { type: "string", enum: ["GET", "POST", "PUT", "DELETE", "PATCH"] },
        body: { type: "string" },
        headers: { type: "object" }
      },
      required: ["url"]
    },
    async run(args, ctx) {
      const methods = ["GET", "POST", "PUT", "DELETE", "PATCH"] as const;
      const method = args.method === undefined ? "GET" : stringArg(args, "method");
      if (!(methods as readonly string[]).includes(method)) {
        throw new ToolError("argument method must be one of " + methods.join(", "));
      }
      let headers: Record<string, string> | undefined;
      if (args.headers !== undefined) {
        if (!args.headers || typeof args.headers !== "object" || Array.isArray(args.headers)) {
          throw new ToolError("argument headers must be an object of strings");
        }
        headers = {};
        const entries = Object.entries(args.headers as Record<string, unknown>);
        if (entries.length > 32) throw new ToolError("argument headers must have at most 32 entries");
        for (const [key, value] of entries) {
          if (typeof value !== "string") throw new ToolError("argument headers." + key + " must be a string");
          // Header injection / request smuggling shapes, and hop-by-hop
          // headers the fetcher must own itself.
          if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key) || /[\r\n]/.test(value) || value.length > 8192) {
            throw new ToolError("argument headers." + key + " is not a valid header");
          }
          if (["host", "content-length", "transfer-encoding", "connection"].includes(key.toLowerCase())) {
            throw new ToolError("argument headers." + key + " is managed by the fetcher and cannot be set");
          }
          headers[key] = value;
        }
      }
      if (args.body !== undefined && typeof args.body !== "string") {
        throw new ToolError("argument body must be a string");
      }
      if (typeof args.body === "string" && args.body.length > 262144) {
        throw new ToolError("argument body too long (max 262144 chars)");
      }
      if ((method === "GET" || method === "DELETE") && typeof args.body === "string" && args.body.length > 0) {
        throw new ToolError("argument body is not sent with " + method + " requests");
      }
      // Deliberately no lookup/allowPrivate passthrough: those are
      // test-only seams in @blud/computer and must never be reachable
      // from model-supplied arguments.
      const result = await fetchFn(stringArg(args, "url"), {
        timeoutMs: ctx.config.fetch.timeoutMs,
        maxBytes: ctx.config.fetch.maxBytes,
        method: method as (typeof methods)[number],
        headers,
        body: args.body as string | undefined,
        signal: ctx.signal
      });
      return {
        url: result.url,
        status: result.status,
        contentType: result.contentType,
        truncated: result.truncated,
        bytes: result.bytes,
        text: result.text
      };
    }
  });
}
