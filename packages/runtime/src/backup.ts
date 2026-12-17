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
 * longer exist. What is NOT covered: workspace files and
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
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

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
}

export interface BackupStatus {
  enabled: boolean;
  /** Deep-health verdict: disabled is ok; blocked/failed is not. */
  ok: boolean;
  detail: string;
  repo?: string;
  path: string;
  intervalMs: number;
  lastBackupAt?: string;
  lastRestoreAt?: string;
  lastError?: string;
  blocked: boolean;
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
const DEFAULT_INTERVAL_MS = 300_000;
const DEFAULT_MIN_INTERVAL_MS = 60_000;
const FETCH_TIMEOUT_MS = 30_000;

function envInt(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = (env[name] ?? "").trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback;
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
  const base = { path, intervalMs, minIntervalMs };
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

/** AES-256-GCM encrypt: magic | version | iv | tag | ciphertext. Header is AAD. */
export function encryptSnapshot(plain: Buffer, key: Buffer): Buffer {
  const iv = randomBytes(IV_BYTES);
  const header = Buffer.concat([MAGIC, Buffer.from([VERSION]), iv]);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(header);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([header, cipher.getAuthTag(), ciphertext]);
}

/** Inverse of encryptSnapshot. Throws on tamper, wrong key, or bad format. */
export function decryptSnapshot(blob: Buffer, key: Buffer): Buffer {
  if (blob.length < HEADER_BYTES || !blob.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error("not a blud backup snapshot (bad magic)");
  }
  if (blob[MAGIC.length] !== VERSION) {
    throw new Error("unsupported backup snapshot version " + blob[MAGIC.length]);
  }
  const header = blob.subarray(0, MAGIC.length + 1 + IV_BYTES);
  const iv = blob.subarray(MAGIC.length + 1, MAGIC.length + 1 + IV_BYTES);
  const tag = blob.subarray(MAGIC.length + 1 + IV_BYTES, HEADER_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(header);
  decipher.setAuthTag(tag);
  // final() throws on auth failure: tampered or wrong-key snapshots
  // never yield partial plaintext.
  return Buffer.concat([decipher.update(blob.subarray(HEADER_BYTES)), decipher.final()]);
}

interface BundleManifest {
  createdAt: string;
  files: { name: string; size: number; sha256: string }[];
}

/** Pack database files into one plaintext bundle (encrypted by caller). */
export function packBundle(files: { name: string; data: Buffer }[], createdAt: string): Buffer {
  const manifest: BundleManifest = {
    createdAt,
    files: files.map((file) => ({
      name: file.name,
      size: file.data.length,
      sha256: createHash("sha256").update(file.data).digest("hex")
    }))
  };
  const manifestJson = Buffer.from(JSON.stringify(manifest), "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(manifestJson.length);
  return Buffer.concat([
    Buffer.from(BUNDLE_MAGIC, "latin1"),
    length,
    manifestJson,
    ...files.map((file) => file.data)
  ]);
}

/** Unpack + verify a bundle. Throws on any inconsistency. */
export function unpackBundle(bundle: Buffer): { manifest: BundleManifest; files: Map<string, Buffer> } {
  const magicBytes = Buffer.byteLength(BUNDLE_MAGIC, "latin1");
  if (bundle.length < magicBytes + 4 || bundle.subarray(0, magicBytes).toString("latin1") !== BUNDLE_MAGIC) {
    throw new Error("backup bundle has bad magic");
  }
  const manifestLength = bundle.readUInt32BE(magicBytes);
  const manifestStart = magicBytes + 4;
  const manifest = JSON.parse(
    bundle.subarray(manifestStart, manifestStart + manifestLength).toString("utf8")
  ) as BundleManifest;
  if (!Array.isArray(manifest.files)) throw new Error("backup bundle manifest is malformed");
  const files = new Map<string, Buffer>();
  let offset = manifestStart + manifestLength;
  for (const entry of manifest.files) {
    // Member names are basenames we chose; refuse anything that
    // could escape the data dir if a snapshot were ever crafted.
    if (basename(entry.name) !== entry.name || !entry.name.endsWith(".db")) {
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
    files.set(entry.name, Buffer.from(data));
    offset += entry.size;
  }
  return { manifest, files };
}

export interface GithubBackupOptions {
  config: BackupConfig;
  files: BackupFile[];
  log: (message: string) => void;
  fetchFn?: FetchFn;
  now?: () => number;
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
  private lastRestoreAt: string | undefined;
  private lastError: string | undefined;
  private blocked = false;
  private loggedDisabled = false;

  constructor(options: GithubBackupOptions) {
    this.config = options.config;
    this.files = options.files;
    this.log = options.log;
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? Date.now;
  }

  status(): BackupStatus {
    const { config } = this;
    if (!config.enabled) {
      return {
        enabled: false,
        ok: true,
        detail: "disabled (" + (config.disabledReason ?? "not configured") + ")",
        path: config.path,
        intervalMs: config.intervalMs,
        blocked: false
      };
    }
    const ok = !this.blocked && !(this.lastError && !this.lastBackupAt);
    return {
      enabled: true,
      ok,
      detail: this.blocked
        ? "blocked: remote snapshot exists but restore failed; snapshots paused to protect it"
        : this.lastError && !this.lastBackupAt
          ? "enabled, no successful snapshot yet: " + this.lastError
          : this.lastBackupAt
            ? "enabled, last snapshot " + this.lastBackupAt
            : "enabled, first snapshot pending",
      ...(config.repo ? { repo: config.repo } : {}),
      path: config.path,
      intervalMs: config.intervalMs,
      ...(this.lastBackupAt ? { lastBackupAt: this.lastBackupAt } : {}),
      ...(this.lastRestoreAt ? { lastRestoreAt: this.lastRestoreAt } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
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
    const body = (await response.json()) as { sha?: string };
    return body.sha;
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
    const missing = this.files.filter((file) => {
      try {
        return statSync(file.path).size === 0;
      } catch {
        return true;
      }
    });
    if (missing.length === 0) {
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
      const response = await this.fetchFn(this.apiUrl(), {
        headers: this.headers("application/vnd.github.raw+json"),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      });
      if (!response.ok) throw new Error("GitHub contents raw GET answered " + response.status);
      const blob = Buffer.from(await response.arrayBuffer());
      const { manifest, files } = unpackBundle(decryptSnapshot(blob, config.key));
      let restored = 0;
      for (const file of missing) {
        const data = files.get(file.name);
        if (!data) continue;
        mkdirSync(dirname(file.path), { recursive: true });
        const tmp = file.path + ".restore-" + process.pid;
        writeFileSync(tmp, data);
        renameSync(tmp, file.path);
        restored += 1;
      }
      this.lastRestoreAt = new Date(this.now()).toISOString();
      this.log(
        "backup: restored " + restored + " database(s) from snapshot of " + manifest.createdAt +
          " (" + config.repo + "/" + config.path + ")"
      );
    } catch (error) {
      // A snapshot may exist remotely and local state is empty: the
      // worst outcome is overwriting it with the fresh databases, so
      // block snapshots until an operator fixes this and restarts.
      this.blocked = true;
      this.lastError = error instanceof Error ? error.message : String(error);
      this.log(
        "backup: ERROR restore failed (" + this.lastError + "); continuing with fresh databases " +
          "and BLOCKING snapshots so the remote copy is not overwritten. " +
          "Check BLUD_BACKUP_KEY/token/repo, then restart."
      );
    }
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
    if (this.inFlight) return this.inFlight;
    if (!force && this.now() - this.lastBackupMs < config.minIntervalMs) return false;
    this.inFlight = (async (): Promise<boolean> => {
      try {
        const databases = await this.readDatabases();
        if (databases.length === 0) return false;
        const createdAt = new Date(this.now()).toISOString();
        const blob = encryptSnapshot(packBundle(databases, createdAt), config.key as Buffer);
        const put = async (sha: string | undefined): Promise<Response> =>
          this.fetchFn(this.apiUrl(), {
            method: "PUT",
            headers: { ...this.headers("application/vnd.github+json"), "content-type": "application/json" },
            body: JSON.stringify({
              message: "blud snapshot " + createdAt,
              content: blob.toString("base64"),
              ...(sha ? { sha } : {})
            }),
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
          });
        let response = await put(await this.remoteSha());
        if (response.status === 409 || response.status === 422) {
          // Someone (or a previous process) updated the file between
          // our sha read and PUT; re-read and retry exactly once.
          response = await put(await this.remoteSha());
        }
        if (!response.ok) throw new Error("GitHub contents PUT answered " + response.status);
        this.lastBackupMs = this.now();
        this.lastBackupAt = createdAt;
        this.lastError = undefined;
        this.log(
          "backup: snapshot uploaded (" + blob.length + " bytes, " + databases.length +
            " database(s)) to " + config.repo + "/" + config.path
        );
        return true;
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error);
        this.log("backup: snapshot failed: " + this.lastError);
        return false;
      } finally {
        this.inFlight = undefined;
      }
    })();
    return this.inFlight;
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
    this.timer = undefined;
    this.initialTimer = undefined;
  }
}
