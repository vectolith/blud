import { lstat, mkdir, open, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";

export class PathGuardError extends Error {}

/** Resolve a user-supplied relative path, refusing anything that escapes root. */
export function resolveWithin(root: string, requested: string): string {
  if (requested.length === 0) return root;
  if (isAbsolute(requested)) throw new PathGuardError("absolute paths are not allowed: " + requested);
  if (requested.includes("\0")) throw new PathGuardError("nul byte in path");

  const base = resolve(root);
  const target = resolve(base, normalize(requested));
  if (target !== base && !target.startsWith(base + sep)) {
    throw new PathGuardError("path escapes the workspace: " + requested);
  }
  return target;
}

function isWithin(base: string, target: string): boolean {
  return target === base || target.startsWith(base + sep);
}

/**
 * Realpath of the nearest existing ancestor of `path`, with the
 * not-yet-existing remainder appended back. Lets us check where a write
 * target will really land before its parent directories are created.
 */
async function realpathNearest(path: string): Promise<string> {
  let current = path;
  const remainder: string[] = [];
  for (;;) {
    try {
      const real = await realpath(current);
      return remainder.length === 0 ? real : join(real, ...remainder.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return path;
      remainder.push(relative(parent, current));
      current = parent;
    }
  }
}

/**
 * Like resolveWithin, but symlink-aware: the real location of the target
 * (or of its nearest existing ancestor, for write targets that do not exist
 * yet) must stay inside the real workspace root. A symlink planted in the
 * workspace therefore cannot redirect reads, writes or listings outside it.
 * Symlinks that stay inside the workspace keep working.
 *
 * Residual risk: a symlink swapped in between this check and the actual
 * open (TOCTOU) is not covered; closing that needs openat2-style dirfd
 * traversal, which Node does not expose. The workspace is per-account, so
 * the swap would have to come from the same account's own shell.
 */
export interface ResolveOptions {
  /**
   * Operator scope: the workspace root contains accounts/<id>/
   * tenant workspaces, which operator file access must never reach
   * (mirrors the runtime download/workspace routes).
   */
  maskAccounts?: boolean;
}

export async function resolveWithinReal(
  root: string,
  requested: string,
  options: ResolveOptions = {}
): Promise<string> {
  const target = resolveWithin(root, requested);
  const realRoot = await realpathNearest(resolve(root));
  const realTarget = await realpathNearest(target);
  if (!isWithin(realRoot, realTarget)) {
    throw new PathGuardError("path escapes the workspace: " + requested);
  }
  if (options.maskAccounts) {
    const rel = relative(realRoot, realTarget);
    if (rel === "accounts" || rel.startsWith("accounts" + sep)) {
      throw new PathGuardError("path escapes the workspace: " + requested);
    }
  }
  return target;
}

export interface FileEntry {
  path: string;
  type: "file" | "dir" | "other";
  size: number;
}

export async function listDir(root: string, requested: string, options: ResolveOptions = {}): Promise<FileEntry[]> {
  const target = await resolveWithinReal(root, requested, options);
  const entries = await readdir(target, { withFileTypes: true });
  const out: FileEntry[] = [];
  const LIST_CAP = 5000;
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name)).slice(0, LIST_CAP)) {
    if (options.maskAccounts && resolve(target) === resolve(root) && entry.name === "accounts") continue;
    const full = join(target, entry.name);
    // lstat, not stat: a symlinked entry must not leak the size (or type)
    // of a file outside the workspace.
    const info = await lstat(full).catch(() => undefined);
    out.push({
      path: entry.name + (entry.isDirectory() ? "/" : ""),
      type: entry.isDirectory() ? "dir" : entry.isFile() ? "file" : "other",
      size: info?.size ?? 0
    });
  }
  return out;
}

/**
 * Secret-looking basenames fs_read must never return: env files, keys,
 * credential stores. Mirrors the code tools' isSecretPath. Templates
 * (.env.example etc.) stay readable — they are documentation.
 */
export function isSecretBasename(name: string): boolean {
  if (/^\.env($|\.)/.test(name) && !/\.(example|sample|template|dist)$/.test(name)) return true;
  if (/\.(pem|key|p12|pfx|keystore)$/i.test(name)) return true;
  if (/^(id_rsa|id_ed25519|id_ecdsa|id_dsa)(\.pub)?$/.test(name)) return true;
  if (/^(credentials|secrets?)(\..*)?$/i.test(name) && !/\.(example|sample|template|dist)$/.test(name)) return true;
  if (name === ".netrc" || name === ".npmrc" || name === ".git-credentials") return true;
  return false;
}

export async function readTextFile(
  root: string,
  requested: string,
  maxBytes: number,
  options: ResolveOptions & { offsetBytes?: number } = {}
): Promise<{ path: string; content: string; truncated: boolean; bytes: number; offsetBytes: number }> {
  const target = await resolveWithinReal(root, requested, options);
  // Secret-path refusal on BOTH the requested basename and the
  // symlink-resolved real basename: a link named notes.txt pointing
  // at .env (inside the workspace, so the path guard passes) must
  // not become a read primitive for the secret file.
  if (isSecretBasename(basename(requested))) {
    throw new PathGuardError("refusing to read a secret-looking file: " + requested);
  }
  const realTarget = await realpath(target).catch(() => target);
  if (isSecretBasename(basename(realTarget))) {
    throw new PathGuardError("refusing to read a secret-looking file: " + requested);
  }
  const info = await stat(target);
  if (!info.isFile()) throw new PathGuardError("not a regular file: " + requested);
  const cap = Math.max(0, Math.min(maxBytes, 16 * 1024 * 1024));
  // Paged read: offsetBytes lets a caller walk a file larger than
  // one capped read instead of only ever seeing its head.
  const start = Math.min(Math.max(0, Math.trunc(options.offsetBytes ?? 0)), info.size);
  // Bounded read: never load a whole (possibly huge) file to slice it.
  const handle = await open(target, "r");
  try {
    const buffer = Buffer.alloc(cap);
    let offset = 0;
    while (offset < cap) {
      const { bytesRead } = await handle.read(buffer, offset, cap - offset, start + offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const slice = buffer.subarray(0, offset);
    return {
      path: requested,
      content: slice.toString("utf8"),
      truncated: info.size > start + offset,
      bytes: info.size,
      offsetBytes: start
    };
  } finally {
    await handle.close();
  }
}

export async function writeTextFile(root: string, requested: string, content: string, options: ResolveOptions = {}): Promise<{ path: string; bytes: number }> {
  const target = await resolveWithinReal(root, requested, options);
  await mkdir(dirname(target), { recursive: true });
  // Re-check after creating parents: if the target itself exists as a
  // symlink, its real location must still be inside the workspace.
  await resolveWithinReal(root, requested, options);
  const buffer = Buffer.from(content, "utf8");
  // Atomic write: tmp in same dir + fsync + rename, so a crash never
  // leaves a torn file; tmp cleaned on failure.
  const tmp = target + ".tmp-" + process.pid + "-" + randomBytes(6).toString("hex");
  try {
    const handle = await open(tmp, "wx", 0o600);
    try {
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, offset);
        if (bytesWritten <= 0) throw new Error("short write");
        offset += bytesWritten;
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    await resolveWithinReal(root, requested, options);
    await rename(tmp, target);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
  return { path: requested, bytes: buffer.length };
}
