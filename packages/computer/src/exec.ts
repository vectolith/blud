import { spawn } from "node:child_process";

export interface ExecOptions {
  cwd: string;
  timeoutMs: number;
  maxBytes: number;
  env?: Record<string, string | undefined>;
}

export interface ExecResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  truncated: boolean;
}

function killProcessTree(child: ReturnType<typeof spawn>): void {
  if (!child.pid) {
    child.kill("SIGKILL");
    return;
  }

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
 * tree, not only the shell wrapper.
 */
export function execCommand(command: string, options: ExecOptions): Promise<ExecResult> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const shell = process.platform === "win32"
      ? (process.env.ComSpec ?? "cmd.exe")
      : "/bin/bash";
    const args = process.platform === "win32"
      ? ["/d", "/s", "/c", `"${command}"`]
      : ["-lc", command];
    const child = spawn(shell, args, {
      cwd: options.cwd,
      detached: process.platform !== "win32",
      windowsVerbatimArguments: process.platform === "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...options.env }
    });

    const out = { text: "", bytes: 0, truncated: false };
    const err = { text: "", bytes: 0, truncated: false };
    let settled = false;
    let timedOut = false;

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
      resolve({
        code,
        signal,
        stdout: out.text,
        stderr: err.text,
        durationMs: Date.now() - startedAt,
        timedOut,
        truncated: out.truncated || err.truncated
      });
    };

    child.on("error", (error) => {
      err.text += (err.text.length > 0 ? "\n" : "") + "spawn error: " + error.message;
      finish(null, null);
    });
    child.on("close", (code, signal) => finish(code, signal));
  });
}
