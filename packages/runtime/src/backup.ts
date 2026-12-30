/**
 * Encrypted snapshot backup/restore of the SQLite databases to a
 * private GitHub repo, for hosts with ephemeral disks (Render free:
 * every redeploy/restart wipes /app/data). Zero dependencies: node
 * crypto (AES-256-GCM) + fetch against the GitHub Contents API.
 *
 * What is snapshotted: every SQLite file the runtime owns —
 * blud.db (sessions/memories/jobs/state), accounts.db (accounts +
 * auth sessions) and connections.db (linked-provider tokens). All
 * three, or a restore would resurrect chats whose accounts no
 * longer exist. Snapshot v2 additionally carries workspace files
 * (uploads/artifacts/projects code) under a total cap
 * (BLUD_BACKUP_FILES_MAX_BYTES, default 48 MB, newest first;
 * node_modules/.git/data/.tmp and oversized files are skipped), so
 * a redeploy no longer wipes them. v1 bundles still restore (DBs
 * only), and v2 workspace files restore only where missing — local
 * files are never overwritten. NOT covered:
 * data/training/shares.jsonl (see docs/FREE-DEPLOY.md).
 *
 * Safety rules, in order:
 * - Unconfigured (any of repo/token/key missing) is a no-op with one
 *   log line. Partial/invalid config is a loud log + no-op, never a
 *   boot failure: a backup misconfiguration must not down the app.
 * - Restore runs before any store opens, only into missing/empty
 *   files, verifies the SQLite header + per-file SHA-256 from the
 *   bundle manifest, and writes atomically (tmp + rename).
 * - If a remote snapshot exists but cannot be restored (wrong key,
 *   corrupt, network), snapshots are BLOCKED for this process: the
 *   fresh empty databases must never overwrite the only good copy.
 *   Fix the cause and restart; the remote snapshot is untouched.
 * - Snapshot failures log and record lastError; they never throw
 *   into request handling or shutdown.
 * - Credential changes (any account's connect/disconnect/token
 *   refresh/sign-in) call requestSnapshot(): a debounced urgent
 *   snapshot that bypasses the min-interval throttle. Connect-once
 *   must not depend on the periodic timer surviving host sleep or
 *   suspension — the Dec 2026 loss was exactly that: connects landed
 *   after a forced boot snapshot, the only prompt trigger was
 *   throttled-and-dropped, and the host was suspended before the
 *   next periodic snapshot. Skip-unchanged keeps urgent snapshots
 *   bandwidth-cheap when nothing actually changed.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, renameSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { lstat, mkdtemp, readdir, readFile, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { brotliCompress, brotliDecompressSync, constants as zlibConstants, gunzipSync } from "node:zlib";
import { promisify } from "node:util";

const brotliAsync = promisify(brotliCompress);
import { applySqliteMemoryPragmas } from "@blud/core/store_sqlite.js";

export interface BackupConfig {
  enabled: boolean;
  /** Why backup is off, when it is. Safe to log (never contains secrets). */
  disabledReason?: string;
  repo?: string;
  token?: string;
  key?: Buffer;
  path: string;
  intervalMs: number;
  minIntervalMs: number;
  /** Total workspace-file bytes per snapshot (BLUD_BACKUP_FILES_MAX_BYTES; 0 disables). */
  filesMaxBytes: number;
  /** Per-file cap for workspace files (BLUD_BACKUP_FILE_MAX_BYTES). */
  fileMaxBytes: number;
  /**
   * RSS soft limit (MiB, BLUD_MEMORY_SOFT_LIMIT_MB; 0 disables):
   * above it a snapshot carries databases only that cycle, so a
   * big workspace pack cannot OOM a 512 MB host mid-turn.
   */
  memorySoftLimitMb?: number;
}

export interface BackupStatus {
  enabled: boolean;
  /**
   * Deep-health verdict. Unconfigured (no BLUD_BACKUP_* set) is ok —
   * a self-hoster without backup must not 503 — with the detail
   * saying so; partially/invalidly configured is not ok (the
   * operator clearly meant to have backup). Enabled is ok only
   * while a snapshot succeeded within ~2x the interval (the first
   * gets the same grace from process start) and no failure has
   * landed since that success; blocked/stale/failing is not ok.
   */
  ok: boolean;
  detail: string;
  repo?: string;
  path: string;
  intervalMs: number;
  lastBackupAt?: string;
  lastRestoreAt?: string;
  lastError?: string;
  blocked: boolean;
  /** An urgent credential-change snapshot is debouncing/retrying. */
  snapshotPending?: boolean;
  /** Workspace files in the last snapshot/restore, when known. Operator detail only. */
  workspaceFiles?: number;
  workspaceBytes?: number;
}

export interface BackupFile {
  /** Bundle member name, e.g. "accounts.db". Basename only. */
  name: string;
  path: string;
}

type FetchFn = typeof fetch;

const MAGIC = Buffer.from("BLUDBK1\0", "latin1"); // 8 bytes
const VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + 1 + IV_BYTES + TAG_BYTES;
const BUNDLE_MAGIC = "BLUDDB1\n";
const SQLITE_HEADER = "SQLite format 3\0";
const DEFAULT_PATH = "blud-snapshot.enc";
const DEFAULT_INTERVAL_MS = 1_800_000; // 30 min: 5-min snapshots burned Render free bandwidth
const DEFAULT_MIN_INTERVAL_MS = 300_000; // session-issued snapshots debounce to 5 min
const DEFAULT_FILES_MAX_BYTES = 48 * 1024 * 1024;
const DEFAULT_FILE_MAX_BYTES = 16 * 1024 * 1024;
/** Directory names never snapshotted from the workspace. */
const WORKSPACE_SKIP_DIRS = new Set(["node_modules", ".git", "data", ".tmp"]);
/** Regenerable dirs excluded at collect time only (restore set stays narrow so old bundles still unpack). */
const COLLECT_SKIP_DIRS = new Set([...WORKSPACE_SKIP_DIRS, "dist", "build", ".next", "coverage", "__pycache__", ".cache", "target", ".turbo", ".venv"]);
const WORKSPACE_MAX_FILES = 20000;
const FETCH_TIMEOUT_MS = 30_000;

function envInt(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = (env[name] ?? "").trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback;
}

function envIntAllowZero(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = (env[name] ?? "").trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : fallback;
}

/**
 * Parse BLUD_BACKUP_* env. All three of repo/token/key are required;
 * anything partial or malformed disables backup with a reason the
 * caller logs once. Never throws.
 */
export function parseBackupConfig(env: Record<string, string | undefined>): BackupConfig {
  const repo = (env.BLUD_BACKUP_GITHUB_REPO ?? "").trim();
  const token = (env.BLUD_BACKUP_GITHUB_TOKEN ?? "").trim();
  const keyRaw = (env.BLUD_BACKUP_KEY ?? "").trim();
  const path = (env.BLUD_BACKUP_PATH ?? "").trim() || DEFAULT_PATH;
  const intervalMs = envInt(env, "BLUD_BACKUP_INTERVAL_MS", DEFAULT_INTERVAL_MS);
  const minIntervalMs = Math.min(
    envInt(env, "BLUD_BACKUP_MIN_INTERVAL_MS", DEFAULT_MIN_INTERVAL_MS),
    intervalMs
  );
  const filesMaxBytes = envIntAllowZero(env, "BLUD_BACKUP_FILES_MAX_BYTES", DEFAULT_FILES_MAX_BYTES);
  const fileMaxBytes = envInt(env, "BLUD_BACKUP_FILE_MAX_BYTES", DEFAULT_FILE_MAX_BYTES);
  const memorySoftLimitMb = envIntAllowZero(env, "BLUD_MEMORY_SOFT_LIMIT_MB", 420);
  const base = { path, intervalMs, minIntervalMs, filesMaxBytes, fileMaxBytes, memorySoftLimitMb };
  const present = [
    repo ? "BLUD_BACKUP_GITHUB_REPO" : "",
    token ? "BLUD_BACKUP_GITHUB_TOKEN" : "",
    keyRaw ? "BLUD_BACKUP_KEY" : ""
  ].filter(Boolean);
  if (present.length === 0) {
    return { ...base, enabled: false, disabledReason: "not configured" };
  }
  if (present.length < 3) {
    const missing = [
      repo ? "" : "BLUD_BACKUP_GITHUB_REPO",
      token ? "" : "BLUD_BACKUP_GITHUB_TOKEN",
      keyRaw ? "" : "BLUD_BACKUP_KEY"
    ].filter(Boolean);
    return {
      ...base,
      enabled: false,
      disabledReason: "partially configured, missing " + missing.join(", ")
    };
  }
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    return { ...base, enabled: false, disabledReason: "BLUD_BACKUP_GITHUB_REPO must be owner/repo" };
  }
  if (path.startsWith("/") || path.split("/").includes("..")) {
    return { ...base, enabled: false, disabledReason: "BLUD_BACKUP_PATH must be a repo-relative path" };
  }
  const key = Buffer.from(keyRaw, "base64");
  if (key.length !== 32) {
    return {
      ...base,
      enabled: false,
      disabledReason: "BLUD_BACKUP_KEY must be base64 for 32 bytes (openssl rand -base64 32)"
    };
  }
  return { ...base, enabled: true, repo, token, key };
}

/**
 * AES-256-GCM encrypt: magic | version | iv | tag | ciphertext. Header
 * is AAD. Written into one preallocated output in 1 MiB chunks: a
 * snapshot bundle can be ~20 MB, and the naive
 * concat(update, final) + concat(header, tag, ciphertext) held three
 * full copies at once on a 512 MB host.
 */
export function encryptSnapshot(plain: Buffer, key: Buffer): Buffer {
  const iv = randomBytes(IV_BYTES);
  const header = Buffer.concat([MAGIC, Buffer.from([VERSION]), iv]);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(header);
  const out = Buffer.alloc(HEADER_BYTES + plain.length);
  header.copy(out, 0);
  let offset = HEADER_BYTES;
  for (let at = 0; at < plain.length; at += 1024 * 1024) {
    const piece = cipher.update(plain.subarray(at, at + 1024 * 1024));
    piece.copy(out, offset);
    offset += piece.length;
  }
  const tail = cipher.final();
  tail.copy(out, offset);
  cipher.getAuthTag().copy(out, MAGIC.length + 1 + IV_BYTES);
  return out;
}

/**
 * encryptSnapshot over brotli-compressed plaintext (format
 * version 3; v2 was gzip, v1 raw). Brotli beats gzip ~10-20% on
 * database/workspace text, and every snapshot byte is host egress
 * (Render free bandwidth), so ratio matters. Compression is async
 * (threadpool); decryptSnapshot reads all versions, so older
 * snapshots still restore.
 */
export async function encryptSnapshotCompressed(plain: Buffer, key: Buffer): Promise<Buffer> {
  const compressed = await brotliAsync(plain, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 6 } });
  const iv = randomBytes(IV_BYTES);
  const header = Buffer.concat([MAGIC, Buffer.from([3]), iv]);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(header);
  const out = Buffer.alloc(HEADER_BYTES + compressed.length);
  header.copy(out, 0);
  let offset = HEADER_BYTES;
  for (let at = 0; at < compressed.length; at += 1024 * 1024) {
    const piece = cipher.update(compressed.subarray(at, at + 1024 * 1024));
    piece.copy(out, offset);
    offset += piece.length;
  }
  const tail = cipher.final();
  tail.copy(out, offset);
  cipher.getAuthTag().copy(out, MAGIC.length + 1 + IV_BYTES);
  return out;
}

/** Inverse of encryptSnapshot. Throws on tamper, wrong key, or bad format. */
export function decryptSnapshot(blob: Buffer, key: Buffer): Buffer {
  if (blob.length < HEADER_BYTES || !blob.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error("not a blud backup snapshot (bad magic)");
  }
  const version = blob[MAGIC.length];
  if (version !== VERSION && version !== 2 && version !== 3) {
    throw new Error("unsupported backup snapshot version " + version);
  }
  const header = blob.subarray(0, MAGIC.length + 1 + IV_BYTES);
  const iv = blob.subarray(MAGIC.length + 1, MAGIC.length + 1 + IV_BYTES);
  const tag = blob.subarray(MAGIC.length + 1 + IV_BYTES, HEADER_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(header);
  decipher.setAuthTag(tag);
  // final() throws on auth failure: tampered or wrong-key snapshots
  // never yield partial plaintext. Chunked into one preallocated
  // buffer for the same peak-RAM reason as encryptSnapshot.
  const body = blob.subarray(HEADER_BYTES);
  const out = Buffer.alloc(body.length);
  let offset = 0;
  for (let at = 0; at < body.length; at += 1024 * 1024) {
    const piece = decipher.update(body.subarray(at, at + 1024 * 1024));
    piece.copy(out, offset);
    offset += piece.length;
  }
  const tail = decipher.final();
  tail.copy(out, offset);
  const plain = out.subarray(0, offset + tail.length);
  // v2 plaintext is gzip, v3 brotli; cap decompression so a
  // crafted snapshot cannot zip-bomb the boot restore.
  if (version === 2) return gunzipSync(plain, { maxOutputLength: 512 * 1024 * 1024 });
  if (version === 3) return brotliDecompressSync(plain, { maxOutputLength: 512 * 1024 * 1024 });
  return plain;
}

interface BundleManifest {
  /** 2 = databases + workspaceFiles. Absent on v1 bundles (databases only). */
  version?: number;
  createdAt: string;
  files: { name: string; size: number; sha256: string }[];
  /** Configured databases that did not exist at snapshot time. */
  absentFiles?: string[];
  /** Normalized content fingerprint (see snapshotFingerprint); seeds skip-unchanged after restore. */
  fingerprint?: string;
  workspaceFiles?: {
    path: string;
    size: number;
    sha256: string;
    mtimeMs?: number;
    /** Dedupe: payload is the earlier entry with this sha256, not stored again. */
    ref?: string;
  }[];
}

export interface BundleWorkspaceFile {
  /** Workspace-relative POSIX path, e.g. "accounts/<id>/uploads/x.png". */
  path: string;
  data: Buffer;
  mtimeMs?: number;
}

/**
 * A bundle workspace path must stay inside the workspace on restore:
 * relative, no empty/dot/dot-dot segments, no NUL, and no skipped
 * directory segment (a crafted snapshot must not plant node_modules
 * or .git content either).
 */
export function isSafeWorkspacePath(path: string): boolean {
  if (path.length === 0 || path.length > 1024 || path.includes("\0")) return false;
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return false;
  return path
    .split("/")
    .every(
      (segment) =>
        segment.length > 0 &&
        segment.length <= 255 &&
        segment !== "." &&
        segment !== ".." &&
        !WORKSPACE_SKIP_DIRS.has(segment)
    );
}

/**
 * Content fingerprint for skip-unchanged. Database hashes zero the
 * SQLite change-counter / schema-cookie / version-valid-for
 * header fields (bytes 24-27, 40-43, 92-95): VACUUM INTO bumps
 * them, so raw hashes differ
 * after every restore even when no row changed.
 */
export function snapshotFingerprint(
  databases: { name: string; data: Buffer }[],
  workspaceFiles: { path: string; data: Buffer }[]
): string {
  const hash = createHash("sha256");
  const zeros = Buffer.alloc(4);
  for (const db of databases) {
    const inner = createHash("sha256");
    inner.update(db.data.subarray(0, 24));
    inner.update(zeros);
    inner.update(db.data.subarray(28, 40));
    inner.update(zeros);
    inner.update(db.data.subarray(44, 92));
    inner.update(zeros);
    inner.update(db.data.subarray(96));
    hash.update(db.name + "\0" + inner.digest("hex") + "\n");
  }
  for (const file of workspaceFiles) {
    hash.update(file.path + "\0" + createHash("sha256").update(file.data).digest("hex") + "\n");
  }
  return hash.digest("hex");
}

/**
 * Pack database files (and, in v2, workspace files) into one
 * plaintext bundle (encrypted by caller). Databases come first in
 * the payload so a v1 reader still restores them and ignores the
 * trailing workspace bytes.
 */
export function packBundle(
  files: { name: string; data: Buffer }[],
  createdAt: string,
  workspaceFiles: BundleWorkspaceFile[] = [],
  absentFiles: string[] = []
): Buffer {
  // Dedupe identical workspace contents (copied assets, generated
  // duplicates): payload stored once, later entries ref its sha256.
  const storedByHash = new Map<string, BundleWorkspaceFile>();
  const entries = workspaceFiles.map((file) => {
    const sha256 = createHash("sha256").update(file.data).digest("hex");
    const duplicate = storedByHash.has(sha256);
    if (!duplicate) storedByHash.set(sha256, file);
    return {
      path: file.path,
      size: file.data.length,
      sha256,
      ...(file.mtimeMs !== undefined ? { mtimeMs: file.mtimeMs } : {}),
      ...(duplicate ? { ref: sha256 } : {})
    };
  });
  const deduped = entries.some((entry) => entry.ref !== undefined);
  const manifest: BundleManifest = {
    // Version 3 only when dedupe refs are present, so a bundle
    // without duplicates stays readable by the previous release.
    version: deduped ? 3 : 2,
    createdAt,
    files: files.map((file) => ({
      name: file.name,
      size: file.data.length,
      sha256: createHash("sha256").update(file.data).digest("hex")
    })),
    absentFiles,
    fingerprint: snapshotFingerprint(files, workspaceFiles),
    workspaceFiles: entries
  };
  const manifestJson = Buffer.from(JSON.stringify(manifest), "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(manifestJson.length);
  return Buffer.concat([
    Buffer.from(BUNDLE_MAGIC, "latin1"),
    length,
    manifestJson,
    ...files.map((file) => file.data),
    ...[...storedByHash.values()].map((file) => file.data)
  ]);
}

/** Unpack + verify a bundle. Throws on any inconsistency. */
export function unpackBundle(bundle: Buffer): {
  manifest: BundleManifest;
  files: Map<string, Buffer>;
  workspaceFiles: Map<string, { data: Buffer; mtimeMs?: number }>;
} {
  const magicBytes = Buffer.byteLength(BUNDLE_MAGIC, "latin1");
  if (bundle.length < magicBytes + 4 || bundle.subarray(0, magicBytes).toString("latin1") !== BUNDLE_MAGIC) {
    throw new Error("backup bundle has bad magic");
  }
  const manifestLength = bundle.readUInt32BE(magicBytes);
  const manifestStart = magicBytes + 4;
  const manifest = JSON.parse(
    bundle.subarray(manifestStart, manifestStart + manifestLength).toString("utf8")
  ) as BundleManifest;
  if (!Array.isArray(manifest.files) || manifest.files.length > 64) {
    throw new Error("backup bundle manifest is malformed");
  }
  if (!Number.isSafeInteger(manifestLength) || manifestLength < 0 || manifestLength > 16 * 1024 * 1024) {
    throw new Error("backup bundle manifest is malformed");
  }
  const files = new Map<string, Buffer>();
  let offset = manifestStart + manifestLength;
  for (const entry of manifest.files) {
    // Member names are basenames we chose; refuse anything that
    // could escape the data dir if a snapshot were ever crafted.
    if (
      typeof entry.name !== "string" ||
      !Number.isSafeInteger(entry.size) ||
      entry.size < 0 ||
      basename(entry.name) !== entry.name ||
      !entry.name.endsWith(".db") ||
      files.has(entry.name)
    ) {
      throw new Error("backup bundle contains unexpected member " + JSON.stringify(entry.name));
    }
    const data = bundle.subarray(offset, offset + entry.size);
    if (data.length !== entry.size) throw new Error("backup bundle truncated at " + entry.name);
    if (createHash("sha256").update(data).digest("hex") !== entry.sha256) {
      throw new Error("backup bundle checksum mismatch for " + entry.name);
    }
    if (data.subarray(0, SQLITE_HEADER.length).toString("latin1") !== SQLITE_HEADER) {
      throw new Error("backup member " + entry.name + " is not a SQLite database");
    }
    // View, not copy: the bundle buffer stays alive through these
    // references either way, so copying would only double the peak.
    files.set(entry.name, data);
    offset += entry.size;
  }
  // v2 workspace files (absent on v1 bundles). Paths are validated
  // here so no caller can be tricked into writing outside the
  // workspace by a crafted snapshot.
  const workspaceFiles = new Map<string, { data: Buffer; mtimeMs?: number }>();
  const workspaceEntries = manifest.workspaceFiles ?? [];
  if (!Array.isArray(workspaceEntries) || workspaceEntries.length > WORKSPACE_MAX_FILES) {
    throw new Error("backup bundle workspace manifest is malformed");
  }
  const payloadByHash = new Map<string, Buffer>();
  for (const entry of workspaceEntries) {
    if (
      typeof entry.path !== "string" ||
      !Number.isSafeInteger(entry.size) ||
      entry.size < 0 ||
      !isSafeWorkspacePath(entry.path)
    ) {
      throw new Error("backup bundle contains unsafe workspace path " + JSON.stringify(entry.path));
    }
    if (workspaceFiles.has(entry.path)) {
      throw new Error("backup bundle contains duplicate workspace path " + JSON.stringify(entry.path));
    }
    let data: Buffer;
    if (entry.ref !== undefined) {
      // Dedupe ref: must name an earlier stored payload with the
      // same hash/size; anything else is a crafted bundle.
      const shared = payloadByHash.get(entry.ref);
      if (!shared || entry.ref !== entry.sha256 || shared.length !== entry.size) {
        throw new Error("backup bundle contains dangling dedupe ref for " + entry.path);
      }
      data = shared;
    } else {
      data = bundle.subarray(offset, offset + entry.size);
      if (data.length !== entry.size) throw new Error("backup bundle truncated at " + entry.path);
      if (createHash("sha256").update(data).digest("hex") !== entry.sha256) {
        throw new Error("backup bundle checksum mismatch for " + entry.path);
      }
      payloadByHash.set(entry.sha256, data);
      offset += entry.size;
    }
    workspaceFiles.set(entry.path, {
      data,
      ...(typeof entry.mtimeMs === "number" ? { mtimeMs: entry.mtimeMs } : {})
    });
  }
  return { manifest, files, workspaceFiles };
}

/**
 * Write via a fresh O_EXCL tmp file (0600) + rename. A predictable
 * tmp name written with writeFileSync would follow a pre-planted
 * symlink out of the target directory; O_EXCL + random suffix
 * refuses that, and 0600 keeps restored databases (password hashes,
 * connection tokens) off other local users.
 */
function fsyncDirSync(dir: string): void {
  try {
    const fd = openSync(dir, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch { /* some filesystems refuse directory fsync */ }
}

/** Complete-write loop (writeSync may write partially) + fsync. */
function writeAllSync(fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.length) {
    const written = writeSync(fd, data, offset, data.length - offset);
    if (written <= 0) throw new Error("short write (" + written + " bytes)");
    offset += written;
  }
}

function writeFileAtomicExclusive(
  target: string,
  data: Buffer,
  verify?: (tmpPath: string) => void
): void {
  const tmp = target + ".restore-" + process.pid + "-" + randomBytes(8).toString("hex");
  try {
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeAllSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    verify?.(tmp);
    renameSync(tmp, target);
    fsyncDirSync(dirname(target));
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/** SQLite integrity_check on a restored temp file before it lands. */
function verifySqliteIntegrity(path: string, name: string): void {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = db.prepare("pragma integrity_check").get() as Record<string, unknown> | undefined;
    const verdict = row ? Object.values(row)[0] : undefined;
    if (verdict !== "ok") throw new Error("backup member " + name + " failed integrity_check: " + String(verdict));
  } finally {
    db.close();
  }
}

/** Read a fetch body with a hard byte cap (streaming, never unbounded). */
async function readBodyCapped(response: Response, maxBytes: number, what: string): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(what + " exceeds " + maxBytes + " byte cap (declared " + declared + ")");
  }
  if (!response.body) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > maxBytes) throw new Error(what + " exceeds " + maxBytes + " byte cap");
    return buf;
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error(what + " exceeds " + maxBytes + " byte cap");
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

export interface GithubBackupOptions {
  config: BackupConfig;
  files: BackupFile[];
  log: (message: string) => void;
  fetchFn?: FetchFn;
  now?: () => number;
  /**
   * Workspace root whose files ride the snapshot (v2). Defaults to
   * BLUD_WORKSPACE_DIR, else the "workspace" sibling of a "data"
   * directory holding the databases (the Render/default layout:
   * /app/data + /app/workspace, ./data + ./workspace). Undefined
   * when neither applies: databases only, as in v1.
   */
  workspaceDir?: string;
  /** Env for workspace-dir derivation. Defaults to process.env. */
  env?: Record<string, string | undefined>;
  /** Urgent (credential-change) snapshot debounce. Default 30s. */
  urgentDebounceMs?: number;
  /** Cap on total urgent debounce wait under a burst. Default 60s. */
  urgentMaxWaitMs?: number;
  /** First urgent-snapshot failure retry delay (doubles). Default 60s. */
  urgentRetryMs?: number;
}

function deriveWorkspaceDir(
  files: BackupFile[],
  env: Record<string, string | undefined>
): string | undefined {
  const configured = (env.BLUD_WORKSPACE_DIR ?? "").trim();
  if (configured) return resolve(configured);
  for (const file of files) {
    const dataDir = dirname(resolve(file.path));
    if (basename(dataDir) === "data") return join(dirname(dataDir), "workspace");
  }
  return undefined;
}

export class GithubBackup {
  private readonly config: BackupConfig;
  private readonly files: BackupFile[];
  private readonly log: (message: string) => void;
  private readonly fetchFn: FetchFn;
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | undefined;
  private initialTimer: ReturnType<typeof setTimeout> | undefined;
  private inFlight: Promise<boolean> | undefined;
  private lastBackupMs = 0;
  private lastBackupAt: string | undefined;
  /** When the last snapshot succeeded (upload or skip-unchanged). */
  private lastSuccessMs: number | undefined;
  /** Construction time: the first snapshot's staleness grace runs from here. */
  private readonly startedMs: number;
  private lastRestoreAt: string | undefined;
  private lastError: string | undefined;
  private lastErrorMs: number | undefined;
  private blocked = false;
  private loggedDisabled = false;
  private readonly workspaceDir: string | undefined;
  private lastWorkspaceFiles: number | undefined;
  /** Remote sha this process last restored from / successfully wrote. */
  private knownRemoteSha: string | undefined;
  private lastWorkspaceBytes: number | undefined;
  /** Content fingerprint of the last uploaded snapshot (skip-unchanged). */
  private lastFingerprint: string | undefined;
  private readonly urgentDebounceMs: number;
  private readonly urgentMaxWaitMs: number;
  private readonly urgentRetryMs: number;
  private urgentTimer: ReturnType<typeof setTimeout> | undefined;
  private urgentFirstMs: number | undefined;
  private urgentReason = "credential-change";
  private urgentRetries = 0;
  /** A credential changed while a snapshot was in flight: that
      snapshot may have read the databases before the change, so a
      follow-up urgent snapshot is owed when it lands. */
  private urgentDirty = false;

  constructor(options: GithubBackupOptions) {
    this.config = options.config;
    this.files = options.files;
    this.log = options.log;
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? Date.now;
    this.startedMs = this.now();
    this.workspaceDir =
      options.workspaceDir ?? deriveWorkspaceDir(options.files, options.env ?? process.env);
    this.urgentDebounceMs = options.urgentDebounceMs ?? 30_000;
    this.urgentMaxWaitMs = Math.max(this.urgentDebounceMs, options.urgentMaxWaitMs ?? 60_000);
    this.urgentRetryMs = options.urgentRetryMs ?? 60_000;
  }

  private recordError(message: string): void {
    this.lastError = message;
    this.lastErrorMs = this.now();
  }

  private recordSuccess(atMs: number, atIso: string): void {
    this.lastBackupMs = atMs;
    this.lastSuccessMs = atMs;
    this.lastBackupAt = atIso;
    this.lastError = undefined;
    this.lastErrorMs = undefined;
  }

  status(): BackupStatus {
    const { config } = this;
    if (!config.enabled) {
      const reason = config.disabledReason ?? "not configured";
      return {
        enabled: false,
        // Simply unconfigured, or explicitly off for the file store
        // (main.ts): ok, detail says so. Partial/invalid config
        // means backup was intended and is broken: not ok.
        ok: reason === "not configured" || reason.startsWith("BLUD_STORE=file"),
        detail: "disabled (" + reason + ")",
        path: config.path,
        intervalMs: config.intervalMs,
        blocked: false
      };
    }
    // Freshness: a success within ~2x the snapshot interval (the
    // first snapshot gets the same grace from process start, so a
    // just-booted runtime is pending, not failing). One success
    // long ago must not keep deep health green forever while every
    // later snapshot fails or the timer wedges.
    const staleAfterMs = 2 * config.intervalMs;
    const stale = this.now() - (this.lastSuccessMs ?? this.startedMs) > staleAfterMs;
    // A failure since the last success (recordSuccess clears the
    // error, so a standing error is by construction the newer one;
    // the timestamp check keeps that explicit).
    const failing =
      this.lastError !== undefined &&
      (this.lastSuccessMs === undefined || (this.lastErrorMs ?? 0) >= this.lastSuccessMs);
    const ok = !this.blocked && !stale && !failing;
    const filesDetail =
      this.lastWorkspaceFiles !== undefined
        ? "; workspace files " + this.lastWorkspaceFiles + " (" + (this.lastWorkspaceBytes ?? 0) + " bytes)"
        : this.workspaceDir
          ? "; workspace files pending"
          : "; workspace files not configured";
    return {
      enabled: true,
      ok,
      detail:
        (this.blocked
          ? "blocked: remote snapshot exists but restore failed; snapshots paused to protect it"
          : failing && !this.lastBackupAt
            ? "enabled, no successful snapshot yet: " + this.lastError
            : failing
              ? "enabled, last snapshot " + this.lastBackupAt + ", latest snapshot failed: " + this.lastError
              : stale && this.lastBackupAt
                ? "enabled, last snapshot " + this.lastBackupAt + " is stale (over " +
                  Math.round(staleAfterMs / 1000) + "s old)"
                : stale
                  ? "enabled, no successful snapshot within " + Math.round(staleAfterMs / 1000) +
                    "s of start"
                  : this.lastBackupAt
                    ? "enabled, last snapshot " + this.lastBackupAt
                    : "enabled, first snapshot pending") + filesDetail,
      ...(config.repo ? { repo: config.repo } : {}),
      path: config.path,
      intervalMs: config.intervalMs,
      ...(this.lastBackupAt ? { lastBackupAt: this.lastBackupAt } : {}),
      ...(this.lastRestoreAt ? { lastRestoreAt: this.lastRestoreAt } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
      ...(this.lastWorkspaceFiles !== undefined
        ? { workspaceFiles: this.lastWorkspaceFiles, workspaceBytes: this.lastWorkspaceBytes ?? 0 }
        : {}),
      ...(this.urgentTimer || this.urgentDirty ? { snapshotPending: true } : {}),
      blocked: this.blocked
    };
  }

  private apiUrl(): string {
    const encodedPath = this.config.path.split("/").map(encodeURIComponent).join("/");
    return "https://api.github.com/repos/" + this.config.repo + "/contents/" + encodedPath;
  }

  private headers(accept: string): Record<string, string> {
    return {
      accept,
      authorization: "Bearer " + this.config.token,
      "x-github-api-version": "2022-11-28",
      "user-agent": "blud-backup"
    };
  }

  /** Existing remote file sha, or undefined when absent. Throws on API errors. */
  private async remoteSha(): Promise<string | undefined> {
    const response = await this.fetchFn(this.apiUrl(), {
      headers: this.headers("application/vnd.github+json"),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    });
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error("GitHub contents GET answered " + response.status);
    const raw = await readBodyCapped(response, 1024 * 1024, "GitHub contents metadata");
    const body = JSON.parse(raw.toString("utf8")) as { sha?: string };
    return typeof body.sha === "string" ? body.sha : undefined;
  }


  /** Durable restore-blocked marker beside the databases. */
  private markerPath(): string | undefined {
    const first = this.files[0];
    return first ? join(dirname(resolve(first.path)), ".blud-restore-blocked.json") : undefined;
  }

  private readMarker(): { repo?: string; path?: string; reason?: string } | undefined {
    const marker = this.markerPath();
    if (!marker || !existsSync(marker)) return undefined;
    try {
      return JSON.parse(readFileSync(marker, "utf8")) as { repo?: string; path?: string; reason?: string };
    } catch {
      return {};
    }
  }

  private writeMarker(reason: string, remoteSha?: string): void {
    const marker = this.markerPath();
    if (!marker) return;
    try {
      mkdirSync(dirname(marker), { recursive: true });
      const payload = Buffer.from(JSON.stringify({
        repo: this.config.repo, path: this.config.path, remoteSha,
        reason, at: new Date(this.now()).toISOString()
      }), "utf8");
      writeFileAtomicExclusive(marker, payload);
    } catch (error) {
      this.log("backup: could not persist restore-blocked marker: " + String(error));
    }
  }

  private clearMarker(): void {
    const marker = this.markerPath();
    if (marker) rmSync(marker, { force: true });
  }

  /** Download cap: workspace cap + generous database headroom. */
  private downloadCap(): number {
    return Math.max(64 * 1024 * 1024, this.config.filesMaxBytes + 64 * 1024 * 1024);
  }

  private async downloadSnapshot(): Promise<Buffer> {
    const response = await this.fetchFn(this.apiUrl(), {
      headers: this.headers("application/vnd.github.raw+json"),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    });
    if (!response.ok) throw new Error("GitHub contents raw GET answered " + response.status);
    return readBodyCapped(response, this.downloadCap(), "backup snapshot download");
  }

  /**
   * Boot-time restore. Only missing/empty database files are filled,
   * from the same snapshot, before any store opens them. Never
   * throws; on failure with a remote snapshot present, snapshots are
   * blocked so the fresh databases cannot overwrite it.
   */
  async restoreIfEmpty(): Promise<void> {
    const { config } = this;
    if (!config.enabled || !config.key) {
      if (!this.loggedDisabled) {
        this.loggedDisabled = true;
        this.log("backup: disabled (" + (config.disabledReason ?? "not configured") + ")");
      }
      return;
    }
    const marker = this.readMarker();
    if (marker) {
      // A previous boot failed to restore and fresh databases were
      // created; that state must survive restarts, or the next boot
      // (DBs now present) would snapshot over the only good copy.
      this.blocked = true;
      this.recordError(marker.reason ?? "restore previously failed");
      this.log(
        "backup: BLOCKED by persisted restore-failure marker (" + this.markerPath() +
          ", snapshot " + (marker.repo ?? "?") + "/" + (marker.path ?? "?") +
          "). Fix the cause, remove the marker (and any fresh databases), then restart."
      );
      return;
    }
    const missing = this.files.filter((file) => {
      try {
        return statSync(file.path).size === 0;
      } catch {
        return true;
      }
    });
    // With databases present we still fetch when a workspace is
    // configured: v2 files restore wherever they are missing (the
    // fresh-container case has neither). A failure in that mode
    // never blocks snapshots — local state is already good.
    if (missing.length === 0 && !this.workspaceDir) {
      this.log("backup: local databases present, restore skipped");
      return;
    }
    try {
      // Metadata first (existence), then raw bytes: the JSON form
      // omits content for files over 1 MB, the raw form always works.
      const sha = await this.remoteSha();
      if (sha === undefined) {
        this.log("backup: no remote snapshot yet; starting fresh, first snapshot will create it");
        return;
      }
      const blob = await this.downloadSnapshot();
      this.knownRemoteSha = sha;
      const { manifest, files, workspaceFiles } = unpackBundle(decryptSnapshot(blob, config.key));
      // Seed skip-unchanged from the restored manifest: without it
      // every redeploy re-uploads a full snapshot even when nothing
      // changed since restore (pure egress).
      if (manifest.fingerprint) this.lastFingerprint = manifest.fingerprint;
      // A snapshot missing a database we need is a bad restore:
      // throwing here blocks snapshots (see catch) instead of
      // letting fresh empty DBs overwrite the only remote copy.
      const absent = new Set(Array.isArray(manifest.absentFiles) ? manifest.absentFiles : []);
      for (const file of missing) {
        if (!files.has(file.name) && manifest.absentFiles !== undefined && !absent.has(file.name)) {
          throw new Error("backup snapshot is missing " + file.name);
        }
      }
      // Per-user isolation / no cross-clobber: databases already
      // present locally (e.g. on a persistent volume) are NEVER
      // overwritten by the snapshot, whatever the timestamps say —
      // the snapshot is one generation of every account together,
      // and replacing a present database could roll back accounts
      // whose only newer state is local. Compare and log so an
      // operator can see which generation is newer; only
      // missing/empty files are filled, from the same generation.
      const manifestMs = Date.parse(manifest.createdAt);
      for (const file of this.files) {
        if (missing.includes(file)) continue;
        let localMs = 0;
        for (const suffix of ["", "-wal"]) {
          try { localMs = Math.max(localMs, statSync(file.path + suffix).mtimeMs); } catch { /* absent */ }
        }
        this.log(
          "backup: keeping local " + file.name + " (modified " +
            new Date(localMs).toISOString() + ", snapshot " + manifest.createdAt +
            (Number.isFinite(manifestMs) && localMs >= manifestMs
              ? "; local is newer)"
              : "; snapshot is newer but present local databases are never overwritten)")
        );
      }
      let restored = 0;
      for (const file of missing) {
        const data = files.get(file.name);
        if (!data) continue; // absent at snapshot time / legacy bundle
        mkdirSync(dirname(file.path), { recursive: true });
        // Stale WAL/journal sidecars from a previous incarnation must
        // not be replayed over the restored database.
        for (const suffix of ["-wal", "-shm", "-journal"]) {
          rmSync(file.path + suffix, { force: true });
        }
        writeFileAtomicExclusive(file.path, data, (tmp) => verifySqliteIntegrity(tmp, file.name));
        for (const suffix of ["-wal", "-shm", "-journal"]) {
          rmSync(file.path + suffix, { force: true });
        }
        restored += 1;
      }
      let restoredFiles = 0;
      let restoredBytes = 0;
      if (this.workspaceDir && workspaceFiles.size > 0) {
        const cap = config.filesMaxBytes;
        for (const [path, entry] of workspaceFiles) {
          if (cap > 0 && restoredBytes + entry.data.length > cap) continue;
          if (await this.restoreWorkspaceFile(path, entry.data, entry.mtimeMs)) {
            restoredFiles += 1;
            restoredBytes += entry.data.length;
          }
        }
        this.lastWorkspaceFiles = workspaceFiles.size;
        this.lastWorkspaceBytes = [...workspaceFiles.values()].reduce(
          (sum, entry) => sum + entry.data.length,
          0
        );
      }
      this.clearMarker();
      this.lastRestoreAt = new Date(this.now()).toISOString();
      this.log(
        "backup: restored " + restored + " database(s) and " + restoredFiles +
          " workspace file(s) from snapshot of " + manifest.createdAt +
          " (" + config.repo + "/" + config.path + ")"
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (missing.length === 0) {
        // Databases are present; only workspace-file restore failed.
        // Local state is good, so snapshots continue (they will
        // re-capture whatever files exist locally).
        this.log("backup: workspace file restore failed (" + message + "); continuing, snapshots not blocked");
        return;
      }
      // A snapshot may exist remotely and local state is empty: the
      // worst outcome is overwriting it with the fresh databases, so
      // block snapshots until an operator fixes this and restarts.
      this.blocked = true;
      this.recordError(message);
      this.writeMarker(message, this.knownRemoteSha);
      this.log(
        "backup: ERROR restore failed (" + this.lastError + "); continuing with fresh databases " +
          "and BLOCKING snapshots so the remote copy is not overwritten. " +
          "Check BLUD_BACKUP_KEY/token/repo, then restart."
      );
    }
  }

  /**
   * Write one restored workspace file, only where missing. Path was
   * validated by unpackBundle; parent segments are additionally
   * checked for symlinks so a planted link cannot redirect the
   * write outside the workspace. Atomic tmp + rename, mtime kept.
   */
  private async restoreWorkspaceFile(
    path: string,
    data: Buffer,
    mtimeMs: number | undefined
  ): Promise<boolean> {
    const root = this.workspaceDir as string;
    const segments = path.split("/");
    let current = root;
    for (const segment of segments.slice(0, -1)) {
      current = join(current, segment);
      const info = await lstat(current).catch(() => undefined);
      if (info?.isSymbolicLink() || (info && !info.isDirectory())) return false;
    }
    const target = join(root, ...segments);
    if (await lstat(target).catch(() => undefined)) return false; // only if missing
    mkdirSync(dirname(target), { recursive: true });
    writeFileAtomicExclusive(target, data);
    if (mtimeMs !== undefined) {
      const when = new Date(mtimeMs);
      await utimes(target, when, when).catch(() => undefined);
    }
    return true;
  }

  /**
   * Collect workspace files for the snapshot: recursive, symlinks
   * and skipped dirs (node_modules/.git/data/.tmp) excluded,
   * oversized files excluded, newest first until the total cap.
   * Read failures skip the file; they never fail the DB snapshot.
   */
  private async collectWorkspaceFiles(): Promise<BundleWorkspaceFile[]> {
    const root = this.workspaceDir;
    const cap = this.config.filesMaxBytes;
    if (!root || cap === 0) return [];
    const candidates: { path: string; abs: string; size: number; mtimeMs: number }[] = [];
    const walk = async (dirAbs: string, dirRel: string, depth: number): Promise<void> => {
      if (depth > 24 || candidates.length > WORKSPACE_MAX_FILES * 4) return;
      const children = await readdir(dirAbs, { withFileTypes: true }).catch(() => []);
      for (const child of children) {
        if (child.isSymbolicLink()) continue;
        const childRel = dirRel === "" ? child.name : dirRel + "/" + child.name;
        if (child.isDirectory()) {
          if (!COLLECT_SKIP_DIRS.has(child.name)) {
            await walk(join(dirAbs, child.name), childRel, depth + 1);
          }
        } else if (child.isFile()) {
          if (child.name.endsWith(".log") || child.name === ".DS_Store") continue;
          const info = await lstat(join(dirAbs, child.name)).catch(() => undefined);
          if (!info || info.size > this.config.fileMaxBytes) continue;
          candidates.push({
            path: childRel,
            abs: join(dirAbs, child.name),
            size: info.size,
            mtimeMs: info.mtimeMs
          });
        }
      }
    };
    await walk(root, "", 0);
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const selected: BundleWorkspaceFile[] = [];
    let total = 0;
    for (const candidate of candidates) {
      if (selected.length >= WORKSPACE_MAX_FILES) break;
      if (total + candidate.size > cap) continue;
      const data = await readFile(candidate.abs).catch(() => undefined);
      if (!data || data.length > this.config.fileMaxBytes) continue;
      if (total + data.length > cap) continue;
      selected.push({ path: candidate.path, data, mtimeMs: candidate.mtimeMs });
      total += data.length;
    }
    selected.sort((a, b) => a.path.localeCompare(b.path));
    return selected;
  }

  /** Consistent per-file copy via VACUUM INTO (WAL-safe, online). */
  private async readDatabases(): Promise<{ name: string; data: Buffer }[]> {
    const dir = await mkdtemp(join(tmpdir(), "blud-backup-"));
    try {
      const out: { name: string; data: Buffer }[] = [];
      for (const file of this.files) {
        if (!existsSync(file.path)) continue;
        const target = join(dir, file.name);
        const db = new DatabaseSync(file.path);
        applySqliteMemoryPragmas(db);
        try {
          db.exec("vacuum into '" + target.replace(/'/g, "''") + "'");
        } finally {
          db.close();
        }
        out.push({ name: file.name, data: await readFile(target) });
      }
      return out;
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * Take and upload a snapshot. Throttled by minIntervalMs unless
   * forced (shutdown). Returns whether a snapshot landed. Never throws.
   */
  async snapshotNow(force = false): Promise<boolean> {
    const { config } = this;
    if (!config.enabled || !config.key || this.blocked) return false;
    if (this.readMarker()) {
      this.blocked = true;
      this.recordError("persisted restore-failure marker present");
      this.log("backup: snapshot refused: persisted restore-failure marker present");
      return false;
    }
    if (this.inFlight) return this.inFlight;
    if (!force && this.now() - this.lastBackupMs < config.minIntervalMs) return false;
    this.inFlight = (async (): Promise<boolean> => {
      try {
        const databases = await this.readDatabases();
        if (databases.length === 0) return false;
        let workspaceFiles: BundleWorkspaceFile[] = [];
        const rssMb = process.memoryUsage().rss / (1024 * 1024);
        const memoryLimit = config.memorySoftLimitMb ?? 0;
        if (memoryLimit > 0 && rssMb > memoryLimit) {
          // Degrade, don't OOM: databases (the irreplaceable part)
          // still snapshot; workspace files ride the next cycle.
          this.log(
            "backup: RSS " + Math.round(rssMb) + "MB over soft limit " + memoryLimit +
              "MB; snapshotting databases only this cycle"
          );
        } else try {
          workspaceFiles = await this.collectWorkspaceFiles();
        } catch (error) {
          // Workspace collection must never lose the database snapshot.
          this.log(
            "backup: workspace file collection failed (" +
              (error instanceof Error ? error.message : String(error)) +
              "); snapshotting databases only"
          );
        }
        const createdAt = new Date(this.now()).toISOString();
        const present = new Set(databases.map((db) => db.name));
        const absentFiles = this.files.map((file) => file.name).filter((name) => !present.has(name));
        const databaseCount = databases.length;
        const workspaceFileCount = workspaceFiles.length;
        const workspaceBytes = workspaceFiles.reduce((sum, file) => sum + file.data.length, 0);
        // Skip-unchanged: identical content to the last upload needs
        // no new commit (repo history grew by a full snapshot every
        // 5 awake-minutes even when nothing changed). Fingerprint is
        // over names+content hashes, so createdAt churn cannot hide
        // or fake a change. Only skip when we know the remote holds
        // that generation (knownRemoteSha from restore/upload).
        const fingerprint = snapshotFingerprint(databases, workspaceFiles);
        if (fingerprint === this.lastFingerprint && this.knownRemoteSha) {
          // The remote already holds exactly this state, so this is
          // a successful snapshot for health purposes: refresh the
          // freshness timestamp (and clear any standing error) or a
          // quiet, unchanged deployment would read as stale.
          const atMs = this.now();
          this.recordSuccess(atMs, new Date(atMs).toISOString());
          this.lastWorkspaceFiles = workspaceFileCount;
          this.lastWorkspaceBytes = workspaceBytes;
          this.log("backup: snapshot unchanged since last upload; skipping");
          return true;
        }
        // Peak-RAM discipline (512 MB host): packBundle copies every
        // file into the bundle, so drop the per-file buffers before
        // compressing/encrypting, and build the base64 JSON body
        // once — the sha-retry below reuses it instead of re-encoding.
        let plain: Buffer | null = packBundle(databases, createdAt, workspaceFiles, absentFiles);
        databases.length = 0;
        workspaceFiles = [];
        let blob: Buffer | null = await encryptSnapshotCompressed(plain, config.key as Buffer);
        plain = null;
        const blobLength = blob.length;
        const contentBase64 = blob.toString("base64");
        blob = null;
        const put = async (sha: string | undefined): Promise<Response> =>
          this.fetchFn(this.apiUrl(), {
            method: "PUT",
            headers: { ...this.headers("application/vnd.github+json"), "content-type": "application/json" },
            body: JSON.stringify({
              message: "blud snapshot " + createdAt,
              content: contentBase64,
              ...(sha ? { sha } : {})
            }),
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
          });
        const remoteShaBefore = await this.remoteSha();
        // Generation compare: if we restored/wrote a known generation
        // and the remote has since moved, another instance owns newer
        // state — never overwrite it blind.
        if (this.knownRemoteSha && remoteShaBefore && remoteShaBefore !== this.knownRemoteSha) {
          this.blocked = true;
          throw new Error(
            "remote snapshot changed since this process restored/wrote it (" +
              this.knownRemoteSha + " -> " + remoteShaBefore + "); refusing to overwrite newer state"
          );
        }
        // Incomplete local set must not overwrite a complete remote:
        // verify the remote manifest only in this (rare) case.
        if (absentFiles.length > 0 && remoteShaBefore) {
          const remote = unpackBundle(
            decryptSnapshot(await this.downloadSnapshot(), config.key as Buffer)
          );
          const remoteNames = new Set(remote.files.keys());
          const lost = absentFiles.filter((name) => remoteNames.has(name));
          if (lost.length > 0) {
            throw new Error(
              "refusing snapshot: local database(s) missing (" + lost.join(", ") +
                ") but the remote snapshot has them; overwriting would destroy them"
            );
          }
        }
        let response = await put(remoteShaBefore);
        if (response.status === 409 || response.status === 422) {
          // Only retry when the remote generation is unchanged; a
          // changed sha means newer state landed — abort, don't clobber.
          const shaNow = await this.remoteSha();
          if (shaNow !== remoteShaBefore) {
            this.blocked = true;
            throw new Error("remote snapshot changed during upload; refusing blind retry over newer state");
          }
          response = await put(shaNow);
        }
        if (!response.ok) throw new Error("GitHub contents PUT answered " + response.status);
        try {
          const raw = await readBodyCapped(response, 1024 * 1024, "GitHub contents PUT response");
          const parsed = JSON.parse(raw.toString("utf8")) as { content?: { sha?: string } };
          if (typeof parsed.content?.sha === "string") this.knownRemoteSha = parsed.content.sha;
        } catch { /* sha tracking is best-effort; next snapshot re-reads */ }
        this.recordSuccess(this.now(), createdAt);
        this.lastFingerprint = fingerprint;
        this.lastWorkspaceFiles = workspaceFileCount;
        this.lastWorkspaceBytes = workspaceBytes;
        this.log(
          "backup: snapshot uploaded (" + blobLength + " bytes, " + databaseCount +
            " database(s), " + workspaceFileCount + " workspace file(s) " +
            this.lastWorkspaceBytes + " bytes) to " + config.repo + "/" + config.path
        );
        return true;
      } catch (error) {
        this.recordError(error instanceof Error ? error.message : String(error));
        this.log("backup: snapshot failed: " + this.lastError);
        return false;
      } finally {
        this.inFlight = undefined;
        if (this.urgentDirty) {
          this.urgentDirty = false;
          this.requestSnapshot(this.urgentReason);
        }
      }
    })();
    return this.inFlight;
  }

  /**
   * Prompt snapshot after a credential change (any account's
   * connect/disconnect/token-refresh/sign-in/session-revoke).
   * Debounced (trailing, capped) so a burst of connects uploads
   * once; bypasses minIntervalMs — that throttle silently dropping
   * the prompt snapshot is how connected providers were lost when
   * the host slept/suspended before the next periodic snapshot.
   * Skip-unchanged fingerprinting inside snapshotNow keeps a
   * no-op request at zero egress. Failures retry with backoff
   * (bounded), because the next periodic tick may never come on a
   * sleeping/suspended host. Never throws.
   */
  requestSnapshot(reason = "credential-change"): void {
    if (!this.config.enabled || !this.config.key || this.blocked) return;
    this.urgentReason = reason;
    if (this.inFlight) {
      this.urgentDirty = true;
      return;
    }
    const nowMs = this.now();
    if (this.urgentTimer && this.urgentFirstMs !== undefined) {
      // Trailing debounce, but never push past the max wait: a
      // steady stream of changes must still land promptly.
      if (nowMs - this.urgentFirstMs + this.urgentDebounceMs > this.urgentMaxWaitMs) return;
      clearTimeout(this.urgentTimer);
    } else {
      this.urgentFirstMs = nowMs;
    }
    this.urgentTimer = setTimeout(() => {
      this.urgentTimer = undefined;
      this.urgentFirstMs = undefined;
      void this.snapshotNow(true).then((ok) => {
        if (ok) {
          this.urgentRetries = 0;
          return;
        }
        if (this.blocked || this.urgentRetries >= 3) {
          this.urgentRetries = 0;
          return;
        }
        this.urgentRetries += 1;
        const delay = this.urgentRetryMs * 2 ** (this.urgentRetries - 1);
        this.log(
          "backup: urgent snapshot (" + this.urgentReason + ") failed; retry " +
            this.urgentRetries + "/3 in " + Math.round(delay / 1000) + "s"
        );
        this.urgentFirstMs = this.now();
        this.urgentTimer = setTimeout(() => {
          this.urgentTimer = undefined;
          this.urgentFirstMs = undefined;
          this.requestSnapshot(this.urgentReason);
        }, delay);
        this.urgentTimer.unref();
      });
    }, this.urgentDebounceMs);
    this.urgentTimer.unref();
  }

  /** Periodic snapshots plus one shortly after boot. Timers unref'd. */
  start(): void {
    if (!this.config.enabled || this.timer) return;
    this.initialTimer = setTimeout(() => void this.snapshotNow(true), 30_000);
    this.initialTimer.unref();
    this.timer = setInterval(() => void this.snapshotNow(), this.config.intervalMs);
    this.timer.unref();
    this.log(
      "backup: enabled -> " + this.config.repo + "/" + this.config.path +
        " every " + Math.round(this.config.intervalMs / 1000) + "s"
    );
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.initialTimer) clearTimeout(this.initialTimer);
    // The shutdown path takes a final forced snapshot itself, which
    // covers any pending urgent request.
    if (this.urgentTimer) clearTimeout(this.urgentTimer);
    this.timer = undefined;
    this.initialTimer = undefined;
    this.urgentTimer = undefined;
    this.urgentFirstMs = undefined;
  }
}
