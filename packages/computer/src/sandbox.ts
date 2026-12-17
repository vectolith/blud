import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { jailedCommand, logJailModeOnce } from "./jail.js";

/**
 * Run model-written code in a child process with a named set of functions
 * injected as globals. Every call travels as one JSON line each way.
 *
 * Isolation, outermost first: when bubblewrap works (see jail.ts) the
 * child runs jailed — workspace read-write, /usr and the runner file
 * read-only, no network namespace access, host filesystem absent.
 * Inside that, the child is spawned under Node's permission model
 * (--permission), which denies filesystem, child-process, worker, addon
 * and network access at the runtime level; the environment is empty (not
 * inherited); and the code itself runs in a vm context with eval/Function
 * code generation and dynamic import disabled, with process/fetch and
 * friends deleted from the host globals (see runner.mjs).
 *
 * Without bubblewrap this is capability limitation, not a jail: vm
 * contexts are escapable by determined code via host-function
 * constructors, and while the permission model still blocks
 * files/network/processes after such an escape, the child runs as the
 * same uid and could e.g. signal processes. sandboxMode() reports
 * which isolation is actually in force; the fallback is logged once.
 * Untrusted multi-tenant code belongs in a container or VM per tenant.
 */

export type SandboxFunction = (...args: unknown[]) => Promise<unknown>;

export interface SandboxOptions {
  code: string;
  /** Globals the code may call. Only these names exist in the sandbox. */
  functions: Record<string, SandboxFunction>;
  cwd: string;
  timeoutMs?: number;
  maxBytes?: number;
  /** Extra env for the child. The parent environment is NOT inherited. */
  env?: Record<string, string>;
  /** Aborting kills the sandbox child immediately. */
  signal?: AbortSignal;
  /** Operator scope: mask accounts/ tenant workspaces under cwd. */
  maskAccounts?: boolean;
}

export interface SandboxResult {
  ok: boolean;
  value?: unknown;
  logs: string[];
  error?: string;
  durationMs: number;
  timedOut: boolean;
}

type Wire = {
  t?: string;
  id?: number;
  name?: string;
  args?: unknown;
  ok?: boolean;
  value?: unknown;
  error?: string;
  logs?: string[];
};

const RUNNER_PATH = fileURLToPath(new URL("./runner.mjs", import.meta.url));

export async function runInSandbox(options: SandboxOptions): Promise<SandboxResult> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const maxBytes = options.maxBytes ?? 262_144;
  const startedAt = Date.now();
  const logs: string[] = [];

  // run_code never gets the network, jailed or not. The runner file
  // is bound read-only at its own path (it lives outside the
  // workspace); node is invoked by its real path so it resolves
  // inside the jail even when execPath traverses a symlink.
  let nodePath = process.execPath;
  try {
    nodePath = realpathSync(nodePath);
  } catch {
    // Keep execPath; the unjailed spawn still works.
  }
  const wrapped = jailedCommand(
    nodePath,
    ["--permission", "--no-addons", "--no-warnings", "--max-old-space-size=256", RUNNER_PATH],
    {
      workspaceDir: options.cwd,
      network: false,
      extraRoBinds: [RUNNER_PATH],
      ...(options.maskAccounts ? { maskDirs: [options.cwd + "/accounts"] } : {})
    }
  );
  logJailModeOnce();

  return new Promise<SandboxResult>((resolve) => {
    const child = spawn(wrapped.file, wrapped.args, {
      cwd: wrapped.workspaceDir,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
      // Empty environment: no inherited secrets, no PATH. HOME/TMPDIR
      // point at the workspace/tmpfs so anything that insists on them
      // stays inside the jail. Callers may add explicit values via
      // options.env; nothing in-tree does.
      env: { HOME: wrapped.workspaceDir, TMPDIR: "/tmp", ...options.env }
    });

    let settled = false;
    let timedOut = false;
    let stderr = "";
    let buffer = "";
    let stdoutBytes = 0;

    const onAbort = () => {
      finish({
        ok: false,
        logs,
        error: "sandbox aborted",
        durationMs: Date.now() - startedAt,
        timedOut
      });
    };
    const finish = (value: SandboxResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      resolve(value);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      finish({
        ok: false,
        logs,
        error: "sandbox timed out after " + timeoutMs + " ms",
        durationMs: Date.now() - startedAt,
        timedOut: true
      });
    }, timeoutMs);
    timer.unref?.();

    const write = (payload: unknown) => {
      if (child.stdin.writable) child.stdin.write(JSON.stringify(payload) + "\n");
    };

    const handle = (line: string) => {
      if (line.trim().length === 0) return;
      let msg: Wire;
      try {
        msg = JSON.parse(line) as Wire;
      } catch {
        return;
      }

      if (msg.t === "call") {
        const fn = msg.name ? options.functions[msg.name] : undefined;
        if (!fn) {
          write({ t: "reply", id: msg.id, ok: false, error: "no such function: " + msg.name });
          return;
        }
        fn(...(Array.isArray(msg.args) ? msg.args : [msg.args]))
          .then((value) => write({ t: "reply", id: msg.id, ok: true, value }))
          .catch((error: Error) => write({ t: "reply", id: msg.id, ok: false, error: error.message }));
        return;
      }

      if (msg.t === "done") {
        if (Array.isArray(msg.logs)) logs.push(...msg.logs);
        finish({
          ok: Boolean(msg.ok),
          ...(msg.ok ? { value: msg.value } : { error: msg.error ?? "sandbox failed" }),
          logs,
          durationMs: Date.now() - startedAt,
          timedOut
        });
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBytes) {
        finish({
          ok: false,
          logs,
          error: "sandbox output exceeded " + maxBytes + " bytes",
          durationMs: Date.now() - startedAt,
          timedOut
        });
        return;
      }
      buffer += chunk.toString("utf8");
      let index = buffer.indexOf("\n");
      while (index !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        handle(line);
        index = buffer.indexOf("\n");
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-4000);
    });

    child.on("error", (error) => {
      finish({ ok: false, logs, error: "sandbox spawn failed: " + error.message, durationMs: Date.now() - startedAt, timedOut });
    });

    child.on("close", (code) => {
      finish({
        ok: false,
        logs,
        error: stderr.trim() || "sandbox exited with code " + code + " before returning a result",
        durationMs: Date.now() - startedAt,
        timedOut
      });
    });

    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });
    write({ code: options.code, names: Object.keys(options.functions) });
  });
}
