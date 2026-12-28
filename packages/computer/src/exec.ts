import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { egressProxyEnv } from "./egress.js";
import {
  isForbiddenChildEnvName,
  JailUnavailableError,
  jailedCommand,
  logJailModeOnce,
  scrubbedPath,
  unjailedAllowed,
  UnjailedOperatorOnlyError
} from "./jail.js";

export interface ExecOptions {
  cwd: string;
  timeoutMs: number;
  maxBytes: number;
  /**
   * Explicit extra environment for the child. The parent environment is
   * NOT inherited (see scrubbedEnv); anything passed here is a deliberate
   * decision by the caller, never an implicit leak of runtime secrets.
   */
  env?: Record<string, string | undefined>;
  /**
   * Allow the shell to use the network. Default: BLUD_EXEC_NETWORK=1
   * in the runtime environment, otherwise off. Enforced by the
   * bubblewrap jail's network namespace. Without a working bwrap the
   * command is REFUSED (fail closed, see jail.ts) unless unjailed
   * execution was explicitly allowed, in which case the network
   * cannot be withheld either.
   */
  network?: boolean;
  /** Aborting kills the whole process tree, like the timeout does. */
  signal?: AbortSignal;
  /** Operator scope: mask accounts/ tenant workspaces under cwd. */
  maskAccounts?: boolean;
  /** Extra dirs inside cwd to mask (operator accounts/ under the workspace root). */
  maskDirs?: string[];
  /**
   * Caller is exec-privileged (operator principal or owner
   * account). Required for unjailed spawns when
   * BLUD_ALLOW_UNJAILED=1 and no jail is available; other signed-in
   * accounts are refused there (see jail.ts). Omitted = not privileged.
   */
  operator?: boolean;
  /** Text written to the child's stdin, then EOF. Absent = no stdin. */
  input?: string;
  /**
   * Global concurrent-subprocess cap; excess calls queue FIFO
   * (abort-aware) instead of spawning. Absent/0 = ungated (direct
   * library callers); the agent tools pass the configured cap so
   * parallel delegates cannot OOM a small host with parallel builds.
   */
  maxConcurrent?: number;
}

/* Global exec concurrency gate (see ExecOptions.maxConcurrent). */
let execActive = 0;
const execWaiters: { limit: number; grant: () => void }[] = [];

function drainExecWaiters(): void {
  while (execWaiters.length > 0 && execActive < (execWaiters[0] as { limit: number }).limit) {
    const waiter = execWaiters.shift() as { limit: number; grant: () => void };
    execActive += 1;
    waiter.grant();
  }
}

/**
 * Acquire a subprocess slot. Resolves to an idempotent release, or
 * null when the caller's signal aborted while queued (nothing was
 * spawned). FIFO: a queued call is never overtaken by a later one
 * with a larger limit, so one tenant's burst cannot starve others
 * already waiting.
 */
function acquireExecSlot(limit: number, signal?: AbortSignal): Promise<(() => void) | null> {
  return new Promise((resolve) => {
    let granted = false;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      execActive -= 1;
      drainExecWaiters();
    };
    const grant = (): void => {
      granted = true;
      signal?.removeEventListener("abort", onAbort);
      resolve(release);
    };
    const onAbort = (): void => {
      const index = execWaiters.findIndex((waiter) => waiter.grant === grant);
      if (index >= 0) execWaiters.splice(index, 1);
      if (!granted) resolve(null);
      drainExecWaiters();
    };
    if (signal?.aborted) {
      resolve(null);
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    execWaiters.push({ limit, grant });
    drainExecWaiters();
  });
}

/** Live exec-gate depth, for tests/diagnostics. */
export function execGateStats(): { active: number; queued: number } {
  return { active: execActive, queued: execWaiters.length };
}

/**
 * Environment for model-run shell commands: an allowlist, never the
 * runtime's own environment. BLUD_API_KEY, SMTP passwords, channel tokens
 * and model credentials live in process.env and must not be readable by
 * `env` in a chat turn. HOME and TMPDIR point inside the workspace so
 * tools that write dotfiles or temp files stay in the tenant's directory.
 */
function scrubbedEnv(cwd: string, extra?: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {
    PATH: scrubbedPath(),
    HOME: cwd,
    TMPDIR: join(cwd, ".tmp")
  };
  for (const name of ["LANG", "LC_ALL", "TERM", "TZ", "USER", "LOGNAME"]) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  // Windows-only env allowlist (uncovered on Linux CI/dev).
  if (process.platform === "win32") {
    for (const name of ["SystemRoot", "windir", "ComSpec", "PATHEXT"]) {
      const value = process.env[name];
      if (value) env[name] = value;
    }
    env.TEMP = env.TMPDIR;
    env.TMP = env.TMPDIR;
  }
  for (const [name, value] of Object.entries(extra ?? {})) {
    // Caller extras are deliberate, but never a route for runtime
    // secrets, planted proxy vars (egress filtering owns those), or
    // loader injection knobs to reach the child.
    if (isForbiddenChildEnvName(name)) continue;
    if (value === undefined) delete env[name];
    else env[name] = value;
  }
  // PATH pinned after extras: a caller-supplied PATH must never
  // hide the toolchain (node/npm/npx/corepack/python3/git). This
  // was the "npm isn't available" route — extras applied last could
  // replace or delete the constructed PATH. (HOME/TMPDIR keep
  // explicit-deletion semantics; only PATH is pinned.)
  env.PATH = scrubbedPath();
  // Never leak the runtime's coverage dir into tenant children: a
  // node child would write V8 coverage into it (and pollute gates).
  env.NODE_V8_COVERAGE = "";
  return env;
}

export interface ExecResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  truncated: boolean;
  /** True when options.signal aborted the command. */
  aborted?: boolean;
}

function killProcessTree(child: ReturnType<typeof spawn>): void {
  if (!child.pid) {
    child.kill("SIGKILL");
    return;
  }

  // Windows process-tree kill (uncovered on Linux CI/dev).
  if (process.platform === "win32") {
    let fallbackStarted = false;
    const fallback = () => child.kill("SIGKILL");
    const legacyKill = () => {
      if (fallbackStarted) return;
      fallbackStarted = true;
      const legacy = spawn("taskkill.exe", ["/pid", String(child.pid), "/t", "/f"], {
        stdio: "ignore",
        windowsHide: true
      });
      legacy.on("error", fallback);
      legacy.on("close", (code) => {
        if (code !== 0) fallback();
      });
    };
    const killer = spawn("pwsh.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `([System.Diagnostics.Process]::GetProcessById(${child.pid})).Kill($true)`
    ], {
      stdio: "ignore",
      windowsHide: true
    });
    killer.on("error", legacyKill);
    killer.on("close", (code) => {
      if (code !== 0) legacyKill();
    });
    return;
  }

  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

function appendCapped(state: { text: string; bytes: number; truncated: boolean }, chunk: Buffer, maxBytes: number): void {
  if (state.bytes >= maxBytes) {
    state.truncated = true;
    return;
  }
  const room = maxBytes - state.bytes;
  const slice = chunk.length > room ? chunk.subarray(0, room) : chunk;
  state.text += slice.toString("utf8");
  state.bytes += slice.length;
  if (chunk.length > room) state.truncated = true;
}

/**
 * Run a shell command with a hard timeout and an output cap.
 *
 * The child is started in its own process group so a timeout kills the whole
 * tree, not only the shell wrapper. On Linux with a working bubblewrap
 * the shell additionally runs jailed: workspace read-write at its real
 * path, /usr read-only, tmpfs /tmp, no network unless allowed (see
 * jail.ts). HOME/TMPDIR then point at the workspace's real path, the
 * only spelling that resolves inside the jail.
 */
export async function execCommand(command: string, options: ExecOptions): Promise<ExecResult> {
  const limit = Math.trunc(options.maxConcurrent ?? 0);
  if (limit > 0) {
    const startedAt = Date.now();
    const release = await acquireExecSlot(limit, options.signal);
    if (!release) {
      return {
        code: null,
        signal: null,
        stdout: "",
        stderr: "aborted while queued for a shell slot",
        durationMs: Date.now() - startedAt,
        timedOut: false,
        aborted: true,
        truncated: false
      };
    }
    try {
      return await execCommandInner(command, options);
    } finally {
      release();
    }
  }
  return execCommandInner(command, options);
}

async function execCommandInner(command: string, options: ExecOptions): Promise<ExecResult> {
  options = {
    ...options,
    timeoutMs: Math.min(Math.max(options.timeoutMs || 30000, 100), 3_600_000),
    maxBytes: Math.min(Math.max(options.maxBytes || 65536, 1), 8 * 1024 * 1024)
  };
  const startedAt = Date.now();
  const refusal = (message: string): ExecResult => ({
    code: null,
    signal: null,
    stdout: "",
    stderr: message,
    durationMs: Date.now() - startedAt,
    timedOut: false,
    aborted: false,
    truncated: false
  });
  const shell = process.platform === "win32"
    ? (process.env.ComSpec ?? "cmd.exe")
    : "/bin/bash";
  const args = process.platform === "win32"
    ? ["/d", "/s", "/c", `"${command}"`]
    // NOT a login shell: /etc/profile(.d) and ~/.bash_profile run
    // before the command and can overwrite the scrubbed env —
    // including the egress proxy vars (hosts commonly export
    // HTTP_PROXY/NO_PROXY from profile.d, which would route around
    // filtering) or inject anything else. PATH is constructed
    // (scrubbedPath), so no profile is needed to find tools.
    : ["-c", command];
  const network = options.network ?? process.env.BLUD_EXEC_NETWORK === "1";
  let wrapped: { file: string; args: string[]; jailed: boolean; workspaceDir: string };
  try {
    if (process.platform === "win32") {
      if (!unjailedAllowed()) {
        throw new JailUnavailableError("bubblewrap jail is Linux-only");
      }
      if (process.env.BLUD_ALLOW_UNJAILED === "1" && options.operator !== true) {
        throw new UnjailedOperatorOnlyError();
      }
    }
    wrapped =
      process.platform === "win32"
        ? { file: shell, args, jailed: false, workspaceDir: options.cwd }
        : jailedCommand(shell, args, {
            workspaceDir: options.cwd,
            network,
            operator: options.operator,
            maskDirs: [
              ...(options.maskAccounts ? [join(options.cwd, "accounts")] : []),
              ...(options.maskDirs ?? [])
            ]
          });
  } catch (error) {
    if (error instanceof JailUnavailableError || error instanceof UnjailedOperatorOnlyError) {
      if (process.platform !== "win32") logJailModeOnce();
      return refusal(error.message);
    }
    throw error;
  }
  if (process.platform !== "win32") logJailModeOnce();
  const env = scrubbedEnv(wrapped.workspaceDir, options.env);
  // Egress filtering: whenever the child can reach the network —
  // network granted inside the jail (--share-net), or unjailed where
  // the network cannot be withheld — cooperative tools (curl, npm,
  // git, Node fetch) go through the filtering proxy, which blocks
  // private/loopback/link-local/metadata destinations. Jailed with
  // network off there is no route to the proxy (separate netns), so
  // no proxy vars are set. Proxy vars override caller extras. If the
  // proxy cannot start, fail closed rather than spawn unfiltered.
  if (network || !wrapped.jailed) {
    try {
      Object.assign(env, await egressProxyEnv());
    } catch (error) {
      // Operator log (console.error, like jail.ts): the refusal below
      // is deliberately generic, so the reason must land somewhere
      // the operator can see or this failure is undiagnosable.
      console.error(
        "exec: egress filtering proxy unavailable (" +
          (error instanceof Error ? error.message : String(error)) +
          "); refusing to run with unfiltered network access"
      );
      return refusal(
        "refusing to run: the network safety filter isn't available right now, " +
          "so commands that need network access are paused. Try again in a moment."
      );
    }
  }
  return new Promise((resolve) => {
    try {
      mkdirSync(env.TMPDIR as string, { recursive: true });
    } catch {
      // A missing TMPDIR only breaks tools that need it; the spawn below
      // reports the real problem if cwd itself is unusable.
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(wrapped.file, wrapped.args, {
        cwd: wrapped.workspaceDir,
        detached: process.platform !== "win32",
        windowsVerbatimArguments: process.platform === "win32",
        stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        env
      });
    } catch (error) {
      // spawn throws synchronously for some bad-cwd cases (ENOTDIR)
      // instead of emitting "error"; report it as a failed result,
      // never as a rejection callers don't expect.
      resolve({
        code: null,
        signal: null,
        stdout: "",
        stderr: "spawn error: " + (error instanceof Error ? error.message : String(error)),
        durationMs: Date.now() - startedAt,
        timedOut: false,
        aborted: false,
        truncated: false
      });
      return;
    }

    if (options.input !== undefined && child.stdin) {
      // A child that exits before reading stdin EPIPEs; that is the
      // child's outcome to report via exit code/stderr, not a crash.
      child.stdin.on("error", () => undefined);
      child.stdin.end(options.input);
    }
    const out = { text: "", bytes: 0, truncated: false };
    const err = { text: "", bytes: 0, truncated: false };
    let settled = false;
    let timedOut = false;
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      killProcessTree(child);
    };
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
    }, options.timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => appendCapped(out, chunk, options.maxBytes));
    child.stderr?.on("data", (chunk: Buffer) => appendCapped(err, chunk, options.maxBytes));

    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({
        code,
        signal,
        stdout: out.text,
        stderr: err.text,
        durationMs: Date.now() - startedAt,
        timedOut,
        aborted,
        truncated: out.truncated || err.truncated
      });
    };

    child.on("error", (error) => {
      err.text += (err.text.length > 0 ? "\n" : "") + "spawn error: " + error.message;
      finish(null, null);
    });
    // Resolve on exit + short pipe grace, not only "close": a
    // grandchild inheriting stdout/stderr can hold the pipes open
    // forever after the shell exits, hanging the turn past timeout
    // (timeout kill targets the group, but a setsid escapee survives).
    let graceTimer: NodeJS.Timeout | undefined;
    child.on("exit", (code, signal) => {
      graceTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(code, signal);
      }, 250);
      graceTimer.unref?.();
    });
    child.on("close", (code, signal) => {
      if (graceTimer) clearTimeout(graceTimer);
      finish(code, signal);
    });
  });
}
