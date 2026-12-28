import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";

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
 * tools like ps degrade). BLUD_JAIL=0 disables the jail outright.
 *
 * FAIL CLOSED: without a working jail, exec/terminal/dev-server/git/
 * run_code are REFUSED unless unjailed execution was explicitly
 * allowed — BLUD_ALLOW_UNJAILED=1 (operator decision, any mode), or a
 * deterministic dev/test context (NODE_ENV=development|test, or the
 * Node test runner's NODE_TEST_CONTEXT). Production
 * (NODE_ENV=production, as the Docker image sets) and multi-account
 * mode (BLUD_MULTI_ACCOUNT=1) never fall back silently: an unjailed
 * shell can read the host filesystem (other tenants, data dir,
 * secrets in files) and use the network, so "bwrap broke" must mean
 * "exec is down", not "exec is host-wide". The dev/test fallback is
 * logged once, loudly, on first use.
 *
 * OPERATOR/OWNER-ONLY UNJAILED: when the fallback in force is the
 * explicit BLUD_ALLOW_UNJAILED=1 opt-in (the deployed-host case,
 * e.g. a PaaS where user namespaces are blocked), unjailed
 * subprocesses are restricted to exec-privileged callers: the
 * operator principal (BLUD_API_KEY / operator scope) and the owner
 * account (runtime Accounts.isOwner — BLUD_OWNER_EMAIL if set, else
 * the earliest-created verified account; exec-gate privilege only,
 * never operator data scope). Callers pass that as `operator: true`
 * below. Every other signed-in account gets an honest 403-style
 * refusal: an unjailed shell is host-wide, so one tenant must never
 * hold it while others' workspaces and the data dir sit on the same
 * filesystem. With a working jail nothing changes for anyone. The
 * dev/test fallback (no BLUD_ALLOW_UNJAILED) is a single-developer
 * local context and is not gated.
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

/**
 * PATH for jailed/scrubbed child processes, constructed — never the
 * host's PATH inherited verbatim. The host PATH may omit the Node
 * install's bin dir entirely (node invoked by absolute path, a
 * service manager's minimal PATH), which made `npm: command not
 * found` inside the jail even though buildJailArgs binds the Node
 * prefix read-only; it may also name host dirs that do not exist
 * inside the jail (or should not be advertised to a tenant shell).
 * The realpath'd Node bin dir comes first (node/npm/corepack, on
 * Render's Docker image that is /usr/local/bin, already under the
 * /usr bind), then the standard system dirs the jail binds.
 * npm/npx do not always live beside node, though (a distro node in
 * /usr/bin with npm from a separate prefix on the host PATH), so
 * the dirs that actually contain npm/npx on the host PATH follow
 * nodeBin, deduped. Inside the jail an unbound dir is harmless
 * (nothing resolves there); unjailed, those dirs were already on
 * the host PATH the operator gave this process.
 */
export function scrubbedPath(): string {
  let nodeBin = dirname(process.execPath);
  try {
    nodeBin = dirname(realpathSync(process.execPath));
  } catch {
    // Keep the unresolved execPath dir; best effort.
  }
  const toolNames = process.platform === "win32" ? ["npm.cmd", "npx.cmd"] : ["npm", "npx"];
  const toolDirs = toolNames
    .map((name) => findOnPath(name))
    .filter((found): found is string => found !== undefined)
    .map((found) => dirname(found));
  const dirs =
    process.platform === "win32"
      ? [
          nodeBin,
          ...toolDirs,
          ...(process.env.SystemRoot
            ? [join(process.env.SystemRoot, "System32"), process.env.SystemRoot]
            : [])
        ]
      : [nodeBin, ...toolDirs, "/usr/local/bin", "/usr/bin", "/bin"];
  return [...new Set(dirs)].join(delimiter);
}

/** Find an executable on PATH without spawning a shell. */
function findOnPath(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      // statSync, not lstatSync: npm/npx (and often bwrap) are
      // symlinks into a package prefix, and a symlink to a regular
      // file is exactly what PATH lookup would execute.
      if (statSync(candidate).isFile()) return candidate;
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
 * missing and every exec fails with ENOENT. `root` exists so tests
 * can exercise the real-directory/absent layouts hosts here do not
 * have; production always uses the host root.
 */
export function systemLayoutArgs(root = "/"): string[] {
  const args: string[] = [];
  for (const name of ["bin", "lib", "lib64", "sbin"]) {
    const hostPath = root === "/" ? "/" + name : join(root, name);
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

/**
 * Whether running WITHOUT the jail is explicitly allowed in this
 * environment. Deterministic, no heuristics: BLUD_ALLOW_UNJAILED=1
 * always allows (the operator said so); NODE_ENV=production or
 * BLUD_MULTI_ACCOUNT=1 never allows implicitly; NODE_ENV=development
 * or test, or running under `node --test` (NODE_TEST_CONTEXT, which
 * the test runner sets in every test process and which spawned test
 * servers inherit), allows so local dev and the test suite keep
 * working on hosts without bubblewrap. Anything else (NODE_ENV unset
 * outside tests — a bare server start) refuses: set
 * NODE_ENV=development for local work or BLUD_ALLOW_UNJAILED=1 if you
 * truly mean it.
 */
export function unjailedAllowed(env: Record<string, string | undefined> = process.env): boolean {
  if (env.BLUD_ALLOW_UNJAILED === "1") return true;
  if (env.NODE_ENV === "production" || env.BLUD_MULTI_ACCOUNT === "1") return false;
  if (env.NODE_ENV === "development" || env.NODE_ENV === "test") return true;
  if (env.NODE_TEST_CONTEXT) return true;
  return false;
}

/**
 * Refused when the jail is unavailable, BLUD_ALLOW_UNJAILED=1 is the
 * fallback in force, and the caller is not exec-privileged
 * (operator principal or owner account).
 * statusCode lets HTTP layers answer an honest 403.
 */
export class UnjailedOperatorOnlyError extends Error {
  readonly statusCode = 403;
  constructor() {
    // User-facing (workspace routes and tool results show it
    // verbatim): no env-var or sandbox-implementation jargon. The
    // mechanism is documented at operatorOnlyUnjailedRefusal below.
    super(
      "The terminal, dev server, git and code runs are only available to this " +
        "blud's owner on this server, because the sandbox that would isolate " +
        "them for other accounts isn't available here."
    );
    this.name = "UnjailedOperatorOnlyError";
  }
}

/**
 * The refusal message when it applies to this caller, else
 * undefined. Applies exactly when: no working jail AND the explicit
 * BLUD_ALLOW_UNJAILED=1 opt-in is set AND the caller is not
 * exec-privileged (`operator` = operator or owner account).
 * Callers that can refuse cleanly up front (tool
 * layer, HTTP routes) use this; jailedCommand enforces it again at
 * spawn time so no path can forget.
 */
export function operatorOnlyUnjailedRefusal(
  operator: boolean | undefined,
  env: Record<string, string | undefined> = process.env
): string | undefined {
  if (operator === true) return undefined;
  if (env.BLUD_ALLOW_UNJAILED !== "1") return undefined;
  if (detectJail().available) return undefined;
  return new UnjailedOperatorOnlyError().message;
}

/**
 * True for environment variable names that carry runtime secrets
 * (model/backup/SMTP/operator keys and tokens). Child-process env
 * builders drop caller-supplied extras with these names so a secret
 * can never ride into a model-run shell through an options.env
 * passthrough; the parent environment is never inherited at all
 * (allowlist builders in exec.ts / workspace.ts / sandbox.ts).
 * Deliberate, single-purpose injections (the git-push token in
 * workspace.ts) do not go through this filter and are named in
 * their own comments.
 */
export function isSecretEnvName(name: string): boolean {
  // Secret-shaped names only: a blanket BLUD_* strip would also
  // block deliberate non-secret extras (BLUD_EXPLICIT in tests).
  // Every runtime secret name (BLUD_API_KEY, BLUD_BACKUP_KEY,
  // BLUD_MODEL_API_KEY, BLUD_WORKSPACE_ENV_KEY, BLUD_CONNECTIONS_KEY,
  // BLUD_BACKUP_GITHUB_TOKEN, SMTP_PASSWORD, ...) matches the
  // suffix shapes below.
  return /(_API_KEY|_ACCESS_KEY|_SECRET|_TOKEN|_PASSWORD|_PASSWD|_PRIVATE_KEY|_CREDENTIALS?|_AUTH|_KEY)$/i.test(
    name
  );
}

/**
 * Names a caller-supplied extra env must never set on a child:
 * secrets (above), proxy vars (only the egress proxy sets those —
 * a planted HTTP_PROXY/NO_PROXY would route around filtering), and
 * loader/runtime injection knobs.
 */
export function isForbiddenChildEnvName(name: string): boolean {
  return (
    isSecretEnvName(name) ||
    /^(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|NODE_USE_ENV_PROXY)$/i.test(name) ||
    /^(NODE_OPTIONS|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_INSERT_LIBRARIES|DYLD_LIBRARY_PATH|BASH_ENV|ENV|ZDOTDIR)$/i.test(name)
  );
}

/**
 * Thrown/refused when the jail is unavailable and unjailed runs are
 * not allowed. The message is user-facing (tool results / workspace
 * 503 show it verbatim), so it carries no env-var instructions; the
 * raw reason rides along for operator logs.
 */
export class JailUnavailableError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(
      "refusing to run unjailed: the sandbox isn't available on this server, " +
        "so the terminal, dev server, git and code runs are turned off rather " +
        "than run without isolation."
    );
    this.name = "JailUnavailableError";
    this.reason = reason;
  }
}

/**
 * Operator-health view of the jail: actual isolation in force and
 * whether a jail failure would refuse (failClosed) or fall back.
 * No paths beyond the bwrap binary, no env values.
 */
export function jailHealth(env: Record<string, string | undefined> = process.env): {
  available: boolean;
  mode: "bubblewrap" | "unjailed" | "refused";
  execMode: "bubblewrap" | "unjailed" | "refused";
  sandboxMode: "bubblewrap" | "permission-model" | "refused";
  failClosed: boolean;
  unjailedAllowed: boolean;
  proc: boolean;
  execNetwork: boolean;
  reason?: string;
} {
  const probe = detectJail();
  const allowed = unjailedAllowed(env);
  const mode = probe.available ? "bubblewrap" : allowed ? "unjailed" : "refused";
  return {
    available: probe.available,
    mode,
    execMode: mode,
    sandboxMode: probe.available ? "bubblewrap" : allowed ? "permission-model" : "refused",
    failClosed: !allowed,
    unjailedAllowed: allowed,
    proc: probe.proc,
    execNetwork: env.BLUD_EXEC_NETWORK === "1",
    ...(probe.available ? {} : { reason: probe.reason ?? "unknown" })
  };
}

/** Test seam: forget the cached probe (e.g. after changing BLUD_JAIL). */
export function resetJailProbeForTests(): void {
  cachedProbe = undefined;
  loggedMode = false;
}

/** How run_code is isolated right now ("refused" = fail-closed, will not run). */
export function sandboxMode(): "bubblewrap" | "permission-model" | "refused" {
  if (detectJail().available) return "bubblewrap";
  return unjailedAllowed() ? "permission-model" : "refused";
}

/** How exec is isolated right now ("refused" = fail-closed, will not run). */
export function execMode(): "bubblewrap" | "unjailed" | "refused" {
  if (detectJail().available) return "bubblewrap";
  return unjailedAllowed() ? "unjailed" : "refused";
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
  } else if (!unjailedAllowed()) {
    console.error(
      "jail: ERROR bubblewrap unavailable (" +
        (probe.reason ?? "unknown") +
        ") — exec/terminal/dev-server/git/run_code are REFUSED (fail closed). " +
        "Install bubblewrap and allow user namespaces, or set BLUD_ALLOW_UNJAILED=1 " +
        "to explicitly accept host-wide exec."
    );
  } else {
    console.error(
      "jail: WARNING bubblewrap unavailable (" +
        (probe.reason ?? "unknown") +
        ") — exec runs UNJAILED (host filesystem and network reachable, env still scrubbed, " +
        "egress proxy-filtered for cooperative tools) " +
        "and run_code relies on the Node permission model only. This fallback is allowed " +
        "only because BLUD_ALLOW_UNJAILED=1 or a dev/test context is in force." +
        (process.env.BLUD_ALLOW_UNJAILED === "1"
          ? " With BLUD_ALLOW_UNJAILED=1, unjailed subprocesses are OPERATOR/OWNER-ONLY; " +
            "other signed-in accounts are refused (403)."
          : "")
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
  /**
   * Caller is exec-privileged: the operator principal
   * (BLUD_API_KEY / operator scope) or the owner account. Only
   * consulted when the jail is unavailable and
   * BLUD_ALLOW_UNJAILED=1: then unjailed spawns are
   * operator/owner-only and everyone else is refused
   * (UnjailedOperatorOnlyError). Callers must pass this
   * explicitly; omitted means not privileged.
   */
  operator?: boolean;
}

/**
 * Binds that make npm/npx resolve inside the jail when they live
 * outside /usr and away from node (distro node in /usr/bin, npm
 * from a separate prefix on the host PATH — scrubbedPath advertises
 * that dir, so the jail must actually populate it or `npm: command
 * not found` in dev servers). Narrow on purpose: only the npm
 * package root (the cli's ../..) is bound read-only, never the
 * whole bin dir it shares with unrelated host tools, and the shim
 * symlink is recreated as a symlink (bind-mounting it would follow
 * it and break the cli's relative requires). Only the standard
 * layout qualifies — a symlink to <root>/bin/(npm|npx)-cli.js;
 * anything else is left unbound rather than guessed at.
 */
function npmToolBindArgs(): string[] {
  const args: string[] = [];
  const boundRoots = new Set<string>();
  for (const name of ["npm", "npx"]) {
    const found = findOnPath(name);
    if (!found || found.startsWith("/usr/")) continue;
    // findOnPath just stat'd it, so these cannot race in practice.
    if (!lstatSync(found).isSymbolicLink()) continue;
    const linkTarget = readlinkSync(found);
    const real = realpathSync(found);
    if (real.startsWith("/usr/")) continue;
    if (basename(real) !== name + "-cli.js" || basename(dirname(real)) !== "bin") continue;
    const root = dirname(dirname(real));
    if (root === "/" || !existsSync(root)) continue;
    if (!boundRoots.has(root)) {
      boundRoots.add(root);
      args.push("--ro-bind-try", root, root);
    }
    args.push("--symlink", linkTarget, found);
  }
  return args;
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
    "/usr",
    // Explicit: node/npm/npx/corepack live in /usr/local/bin in the
    // node:slim image. /usr already covers it, but pinning the bind
    // keeps the toolchain visible if the layout ever splits.
    "--ro-bind-try",
    "/usr/local",
    "/usr/local"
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

  args.push(...npmToolBindArgs());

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
    // Fail closed: every jailed-process caller (exec tool, run_code,
    // workspace terminal/dev-server/git) funnels through here, so
    // refusing here refuses all of them. Callers that return result
    // objects (execCommand/runInSandbox) convert this to a refusal
    // result; direct spawners surface the error.
    if (!unjailedAllowed()) {
      throw new JailUnavailableError(
        workspace === "/" ? "workspace is / (never jailed)" : (probe.reason ?? "unknown")
      );
    }
    // Explicit BLUD_ALLOW_UNJAILED=1 on a host without a jail is the
    // deployed multi-account risk case: unjailed = host-wide, so
    // only operator/owner may spawn. (Dev/test fallback without the
    // opt-in is a local single-developer context, ungated.)
    if (process.env.BLUD_ALLOW_UNJAILED === "1" && options.operator !== true) {
      throw new UnjailedOperatorOnlyError();
    }
    return { file: command, args: commandArgs, jailed: false, workspaceDir: workspace };
  }
  return {
    file: probe.path,
    args: [...buildJailArgs({ ...options, workspaceDir: workspace, proc: probe.proc }), "--", command, ...commandArgs],
    jailed: true,
    workspaceDir: workspace
  };
}
