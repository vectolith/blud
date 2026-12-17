import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";

/**
 * Bubblewrap jail for model-run processes (exec shell, run_code child).
 *
 * When a working `bwrap` is present, those processes run with:
 *   - the workspace bind-mounted read-write at its real path (the only
 *     writable, readable user data; HOME points there);
 *   - /usr read-only (bash, coreutils, node in the Docker image) plus
 *     the usual /bin, /lib, /lib64, /sbin symlinks or binds, the Node
 *     install prefix read-only when node lives outside /usr, and a
 *     handful of /etc files tools legitimately need (TLS roots,
 *     resolver config) — NOT /etc as a whole, so /etc/passwd and
 *     friends are absent;
 *   - a fresh tmpfs /tmp and a minimal /dev;
 *   - all namespaces unshared (--unshare-all): no network unless the
 *     caller explicitly allows it (exec only, BLUD_EXEC_NETWORK=1),
 *     no host PID/IPC/UTS visibility, capabilities dropped;
 *   - --die-with-parent so a killed runtime never orphans a jail.
 *
 * Detection is a real probe, not a PATH check: bwrap can be installed
 * yet unusable (user namespaces disabled, container seccomp/AppArmor
 * policy — plain Docker often blocks it without
 * --security-opt seccomp=unconfined / apparmor=unconfined). The probe
 * runs bwrap once (cached) and records whether /proc can be mounted
 * (some container runtimes mask it; the jail works without it, a few
 * tools like ps degrade). BLUD_JAIL=0 disables the jail outright
 * (operator escape hatch; the weaker fallback isolation then applies
 * and is logged).
 *
 * Fallback when no working bwrap: exec runs unjailed (scrubbed env,
 * workspace cwd — but it CAN read the host filesystem and use the
 * network) and run_code keeps its Node permission-model isolation.
 * That fallback is logged once, loudly, on first use.
 */

export interface JailProbe {
  available: boolean;
  /** Absolute path to bwrap when found. */
  path?: string;
  /** Whether --proc /proc works in this environment. */
  proc: boolean;
  /** Why the jail is unavailable, when it is. */
  reason?: string;
}

let cachedProbe: JailProbe | undefined;
let loggedMode = false;

/** Find an executable on PATH without spawning a shell. */
function findOnPath(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      if (lstatSync(candidate).isFile()) return candidate;
    } catch {
      // Not here; keep looking.
    }
  }
  return undefined;
}

/**
 * /bin, /lib, /lib64, /sbin: recreate the host layout — symlink where
 * the host symlinks into /usr (Debian/Ubuntu), read-only bind where
 * they are real directories. Without /lib64 the dynamic loader is
 * missing and every exec fails with ENOENT.
 */
function systemLayoutArgs(): string[] {
  const args: string[] = [];
  for (const name of ["bin", "lib", "lib64", "sbin"]) {
    const hostPath = "/" + name;
    try {
      const stat = lstatSync(hostPath);
      if (stat.isSymbolicLink()) {
        args.push("--symlink", readlinkSync(hostPath).replace(/^\//, ""), hostPath);
      } else if (stat.isDirectory()) {
        args.push("--ro-bind", hostPath, hostPath);
      }
    } catch {
      // Absent on this host; nothing to recreate.
    }
  }
  return args;
}

function probeOnce(): JailProbe {
  if (process.platform !== "linux") {
    return { available: false, proc: false, reason: "bubblewrap jail is Linux-only" };
  }
  if (process.env.BLUD_JAIL === "0") {
    return { available: false, proc: false, reason: "disabled by BLUD_JAIL=0" };
  }
  const path = findOnPath("bwrap");
  if (!path) return { available: false, proc: false, reason: "bwrap not found on PATH" };

  const base = [
    "--unshare-all",
    "--die-with-parent",
    "--cap-drop",
    "ALL",
    "--ro-bind",
    "/usr",
    "/usr",
    ...systemLayoutArgs(),
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp"
  ];
  const run = (args: string[]) =>
    spawnSync(path, args, { stdio: "ignore", timeout: 10_000 });
  // Prefer a real /proc; fall back to none where the runtime masks it.
  const trueBin = existsSync("/usr/bin/true") ? "/usr/bin/true" : "/bin/true";
  if (run([...base, "--proc", "/proc", trueBin]).status === 0) {
    return { available: true, path, proc: true };
  }
  if (run([...base, trueBin]).status === 0) {
    return { available: true, path, proc: false };
  }
  return {
    available: false,
    path,
    proc: false,
    reason: "bwrap present but probe failed (user namespaces or container policy?)"
  };
}

/** Cached jail probe. The first call actually runs bwrap; later calls are free. */
export function detectJail(): JailProbe {
  cachedProbe ??= probeOnce();
  return cachedProbe;
}

/** Test seam: forget the cached probe (e.g. after changing BLUD_JAIL). */
export function resetJailProbeForTests(): void {
  cachedProbe = undefined;
  loggedMode = false;
}

/** How run_code is isolated right now. */
export function sandboxMode(): "bubblewrap" | "permission-model" {
  return detectJail().available ? "bubblewrap" : "permission-model";
}

/** How exec is isolated right now. */
export function execMode(): "bubblewrap" | "unjailed" {
  return detectJail().available ? "bubblewrap" : "unjailed";
}

/**
 * One-time operator log of the isolation actually in force. Called on
 * first exec/run_code use, not at import, so library consumers and
 * --check runs stay quiet. The fallback line is deliberately blunt:
 * without the jail, exec can read the host and use the network.
 */
export function logJailModeOnce(): void {
  if (loggedMode) return;
  loggedMode = true;
  const probe = detectJail();
  if (probe.available) {
    console.error(
      "jail: bubblewrap active (" +
        probe.path +
        (probe.proc ? ", /proc mounted" : ", no /proc in this environment") +
        "); exec network " +
        (process.env.BLUD_EXEC_NETWORK === "1" ? "ON (BLUD_EXEC_NETWORK=1)" : "off (BLUD_EXEC_NETWORK=1 to allow)")
    );
  } else {
    console.error(
      "jail: WARNING bubblewrap unavailable (" +
        (probe.reason ?? "unknown") +
        ") — exec runs UNJAILED (host filesystem and network reachable, env still scrubbed) " +
        "and run_code relies on the Node permission model only. Install bubblewrap and allow " +
        "user namespaces to enable the jail."
    );
  }
}

export interface JailArgsOptions {
  /** Workspace directory (real path); bound read-write at the same path. */
  workspaceDir: string;
  /** Share the host network namespace (exec with BLUD_EXEC_NETWORK=1 only). */
  network: boolean;
  /** Mount a fresh /proc (only when the probe proved it works). */
  proc: boolean;
  /** Extra single files/dirs to bind read-only at their own path (e.g. the sandbox runner). */
  extraRoBinds?: string[];
  /** Node binary whose install prefix must be readable; defaults to process.execPath. */
  nodeExecPath?: string;
  /**
   * Directories inside the workspace to mask with a fresh tmpfs
   * (operator scope: accounts/ tenant workspaces under the root).
   * Only existing dirs are masked.
   */
  maskDirs?: string[];
}

/**
 * The bwrap argv (without the bwrap binary itself and without the
 * command to run). Pure apart from stat-ing the host layout, so unit
 * tests can pin the confinement shape.
 */
export function buildJailArgs(options: JailArgsOptions): string[] {
  const workspace = options.workspaceDir;
  const args: string[] = [
    "--unshare-all",
    ...(options.network ? ["--share-net"] : []),
    "--die-with-parent",
    "--cap-drop",
    "ALL",
    "--ro-bind",
    "/usr",
    "/usr"
  ];

  args.push(...systemLayoutArgs());

  // Node outside /usr (dev machines, nvm, this repo's node26): bind
  // its install prefix read-only so the binary, npm and corepack
  // resolve. In the Docker image node is under /usr/local, already
  // covered by the /usr bind. Never bind "/" itself.
  const nodePath = options.nodeExecPath ?? process.execPath;
  let nodeReal = nodePath;
  try {
    nodeReal = realpathSync(nodePath);
  } catch {
    // Keep the unresolved path; the bind below is best-effort.
  }
  if (!nodeReal.startsWith("/usr/")) {
    const prefix = dirname(dirname(nodeReal));
    if (prefix !== "/" && existsSync(prefix)) {
      args.push("--ro-bind", prefix, prefix);
    } else if (existsSync(nodeReal)) {
      args.push("--ro-bind", nodeReal, nodeReal);
    }
  }

  // The few /etc entries legitimate tools need: TLS roots, resolver
  // and hosts for the network-enabled exec case, timezone. Anything
  // else in /etc (passwd, shadow, app config) stays invisible.
  for (const etcPath of [
    "/etc/ssl",
    "/etc/resolv.conf",
    "/etc/hosts",
    "/etc/nsswitch.conf",
    "/etc/localtime",
    "/etc/timezone"
  ]) {
    if (existsSync(etcPath)) args.push("--ro-bind-try", etcPath, etcPath);
  }

  for (const extra of options.extraRoBinds ?? []) {
    args.push("--ro-bind", extra, extra);
  }

  args.push("--dev", "/dev", "--tmpfs", "/tmp");
  if (options.proc) args.push("--proc", "/proc");

  // Workspace last so it wins over any earlier bind it overlaps.
  args.push("--bind", workspace, workspace);
  for (const mask of options.maskDirs ?? []) {
    if (mask.startsWith(workspace + "/") && existsSync(mask)) {
      args.push("--tmpfs", mask);
    }
  }
  args.push("--chdir", workspace);
  return args;
}

/**
 * Wrap a command in the jail when available. Returns the spawn
 * target/args plus the workspace's real path (binds and HOME must use
 * it: a symlinked workspace path would not resolve inside the jail).
 * A workspace of "/" is never jailed — binding it read-write would
 * defeat the point; the operator chose that layout explicitly.
 */
export function jailedCommand(
  command: string,
  commandArgs: string[],
  options: Omit<JailArgsOptions, "proc">
): { file: string; args: string[]; jailed: boolean; workspaceDir: string } {
  let workspace = options.workspaceDir;
  try {
    workspace = realpathSync(workspace);
  } catch {
    // Workspace may not exist yet; callers create it before spawning.
  }
  const probe = detectJail();
  if (!probe.available || !probe.path || workspace === "/") {
    return { file: command, args: commandArgs, jailed: false, workspaceDir: workspace };
  }
  return {
    file: probe.path,
    args: [...buildJailArgs({ ...options, workspaceDir: workspace, proc: probe.proc }), "--", command, ...commandArgs],
    jailed: true,
    workspaceDir: workspace
  };
}
