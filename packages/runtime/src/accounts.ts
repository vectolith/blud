/**
 * Accounts for the Blud runtime: email + password sign-in and session tokens.
 * New accounts must confirm the 6-digit code mailed to their address before a
 * session is issued.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { createHash, randomBytes, randomInt, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { applySqliteMemoryPragmas } from "@blud/core/store_sqlite.js";

export interface Account {
  id: string;
  email: string;
}

export interface AuthSession {
  token: string;
  account: Account;
}

export type LoginResult =
  | { ok: true; session: AuthSession }
  | { ok: false; reason: "invalid" | "unverified" | "reset-required" | "suspended" };

export type VerifyResult =
  | { ok: true; session: AuthSession }
  | { ok: false; reason: "invalid" | "unknown" | "suspended" };

export type StartVerificationResult =
  | { ok: true; code: string }
  | { ok: false; reason: "unknown" | "verified" | "cooldown" };

export interface AccountDetails extends Account {
  /**
   * The owner account (see Accounts.isOwner): exec-gate privilege
   * only — unjailed subprocesses under BLUD_ALLOW_UNJAILED=1 — never
   * operator data scope.
   */
  isOwner: boolean;
  hasPassword: boolean;
  /** Password login is refused until the owner resets via emailed code
      (pre-fix pre-registered-password accounts; see PRE_FIX_CUTOFF). */
  mustResetPassword: boolean;
  googleLinked: boolean;
  /** Operator-suspended: cannot sign in or use any session. */
  suspended: boolean;
  sharing: boolean;
  /** True when sharing is on from the old default-on era and the user has not seen the notice. */
  sharingNoticeRequired: boolean;
}

export interface AccountSessionInfo {
  /** Short opaque id (prefix of the token hash); never the token itself. */
  id: string;
  createdAt: string;
  expiresAt: string;
  current: boolean;
}

/** One account as the owner/moderation list sees it (no secrets). */
export interface AccountSummary {
  id: string;
  email: string;
  createdAt: string;
  emailVerified: boolean;
  isOwner: boolean;
  googleLinked: boolean;
  hasPassword: boolean;
  suspended: boolean;
  suspendedAt: string | null;
}

interface AccountRow {
  id: string;
  email: string;
  password_hash: string;
  email_verified: number;
}

interface VerifyRow extends AccountRow {
  verify_code_hash: string | null;
  verify_expires_at: string | null;
}

interface SessionRow {
  account_id: string;
  expires_at: string;
  revoked_at: string | null;
  email: string;
}

const SESSION_DAYS = 30;
const KEY_LEN = 64;
/** Passwords longer than this are refused at set time and never hashed whole. */
export const PASSWORD_MAX_CHARS = 256;
/** Live sessions per account; older ones are revoked beyond this. */
export const MAX_SESSIONS_PER_ACCOUNT = 20;
/** Concurrent scrypt operations (each is deliberately expensive). */
const SCRYPT_CONCURRENCY = 2;
const SCRYPT_QUEUE_MAX = 128;
const CODE_TTL_MS = 15 * 60 * 1000;
const CODE_RESEND_COOLDOWN_MS = 60 * 1000;
/** Failed code guesses (any source IP) before the code is burned. */
const CODE_MAX_ATTEMPTS = 10;
/** Sentinel password_hash for "no usable password" (never matches). */
const NO_PASSWORD = "!none";
/**
 * Commit 4dff9db (2026-12-17T16:55:45-05:00) made verifyCode /
 * signInWithGoogle invalidate a password chosen before mailbox
 * ownership was proved. A verified account created before that
 * instant that still has a password may be holding a password an
 * attacker pre-registered for the owner's email, so its first
 * migration under this code flags it must_reset_password: password
 * login is refused until the owner resets through the emailed-code
 * flow. There is no verified_at / password_changed_at column, so
 * created_at is the cutoff key — accounts created before it but
 * verified after it already had their password wiped by the fix
 * (password_hash = NO_PASSWORD) and are not flagged, and an account
 * that already reset after the fix but before this migration is
 * flagged once more (a needless reset, never a lockout: the emailed
 * code always works). Google-only accounts have no password and are
 * never flagged.
 */
export const PRE_FIX_PASSWORD_CUTOFF = "2026-12-17T21:55:45.000Z";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

const scryptAsync = promisify(scrypt) as (
  password: string,
  salt: string,
  keylen: number
) => Promise<Buffer>;

/**
 * Bounded-concurrency gate for scrypt: hashing is intentionally
 * expensive, and the synchronous form blocked the whole event loop
 * (every other account's chat) for its duration. At most
 * SCRYPT_CONCURRENCY run at once on the libuv threadpool; excess
 * callers queue (bounded — beyond the cap the attempt is refused
 * rather than queued into a memory/time sink).
 */
let scryptRunning = 0;
const scryptWaiters: (() => void)[] = [];
async function scryptBounded(password: string, salt: string, keylen: number): Promise<Buffer> {
  if (scryptRunning >= SCRYPT_CONCURRENCY) {
    if (scryptWaiters.length >= SCRYPT_QUEUE_MAX) {
      throw new Error("too many authentication attempts in flight; retry shortly");
    }
    await new Promise<void>((resolve) => scryptWaiters.push(resolve));
  } else {
    scryptRunning += 1;
  }
  try {
    // Cap the hashed input: real passwords are at most
    // PASSWORD_MAX_CHARS (enforced when set), so a longer candidate
    // can never match; hashing its first 256 chars keeps the timing
    // shape without letting a megabyte password burn CPU.
    return await scryptAsync(password.slice(0, PASSWORD_MAX_CHARS), salt, keylen);
  } finally {
    const next = scryptWaiters.shift();
    if (next) next();
    else scryptRunning -= 1;
  }
}

async function hashPassword(password: string): Promise<string> {
  if (password.length > PASSWORD_MAX_CHARS) {
    throw new Error("password must be at most " + PASSWORD_MAX_CHARS + " characters");
  }
  const salt = randomBytes(16).toString("hex");
  const hash = (await scryptBounded(password, salt, KEY_LEN)).toString("hex");
  return salt + ":" + hash;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const expected = Buffer.from(hash, "hex");
  if (expected.length === 0 || expected.length > 1024) return false;
  const actual = await scryptBounded(password, salt, expected.length);
  return (
    password.length <= PASSWORD_MAX_CHARS &&
    expected.length === actual.length &&
    timingSafeEqual(expected, actual)
  );
}

/**
 * Verification codes are stored as "salt:hash" with a per-code random
 * salt, so a leaked accounts.db cannot be brute-forced over the 1M-code
 * space with one precomputed table (the old format was sha256(email:code);
 * verifyCode still accepts it for codes issued before this change, which
 * expire within 15 minutes anyway).
 */
function codeHash(salt: string, email: string, code: string): string {
  return salt + ":" + sha256(salt + ":" + email + ":" + code);
}

function codeMatches(stored: string, email: string, code: string): boolean {
  const [salt, hash] = stored.split(":");
  const expectedHex = hash ? hash : stored;
  const actualHex = hash ? sha256(salt + ":" + email + ":" + code) : sha256(email + ":" + code);
  const expected = Buffer.from(expectedHex, "hex");
  const actual = Buffer.from(actualHex, "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/**
 * A syntactically valid password hash that matches nothing. Login runs
 * scrypt against it for unknown emails and Google-only accounts, so
 * response timing does not reveal which emails have password accounts.
 */
const DUMMY_PASSWORD_HASH =
  "00000000000000000000000000000000:" +
  "0000000000000000000000000000000000000000000000000000000000000000" +
  "0000000000000000000000000000000000000000000000000000000000000000";

export function accountInputProblem(email: string, password: string): string | null {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return "enter a valid email address";
  if (password.length < 8) return "password must be at least 8 characters";
  if (password.length > PASSWORD_MAX_CHARS) {
    return "password must be at most " + PASSWORD_MAX_CHARS + " characters";
  }
  return null;
}

export class Accounts {
  private readonly db: DatabaseSync;
  private txDepth = 0;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    // WAL + small page cache (see store_sqlite.ts): this file is
    // opened twice per process, so per-connection RAM matters.
    // synchronous stays at the FULL default — auth writes are rare
    // and worth the fsync.
    applySqliteMemoryPragmas(this.db);
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS accounts (" +
        "id TEXT PRIMARY KEY, email TEXT UNIQUE COLLATE NOCASE NOT NULL, " +
        "password_hash TEXT NOT NULL, created_at TEXT NOT NULL, " +
        "email_verified INTEGER NOT NULL DEFAULT 0, verify_code_hash TEXT, " +
        "verify_expires_at TEXT, verify_sent_at TEXT, " +
        "sharing INTEGER NOT NULL DEFAULT 0, sharing_notice_seen INTEGER NOT NULL DEFAULT 1, google_sub TEXT, " +
        "reset_code_hash TEXT, reset_expires_at TEXT, reset_sent_at TEXT, " +
        "verify_attempts INTEGER NOT NULL DEFAULT 0, reset_attempts INTEGER NOT NULL DEFAULT 0, " +
        "must_reset_password INTEGER NOT NULL DEFAULT 0, suspended_at TEXT);" +
        "CREATE TABLE IF NOT EXISTS sessions (" +
        "token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL, " +
        "created_at TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT)"
    );
    // Databases created before email verification existed lack these columns.
    const columns = new Set(
      (this.db.prepare("PRAGMA table_info(accounts)").all() as unknown as { name: string }[]).map((column) => column.name)
    );
    const added: string[] = [];
    if (!columns.has("email_verified")) added.push("email_verified INTEGER NOT NULL DEFAULT 0");
    if (!columns.has("verify_code_hash")) added.push("verify_code_hash TEXT");
    if (!columns.has("verify_expires_at")) added.push("verify_expires_at TEXT");
    if (!columns.has("verify_sent_at")) added.push("verify_sent_at TEXT");
    // Sharing is opt-in: accounts created before the column existed never
    // chose to share, so they start off. Existing rows that already have a
    // value keep it exactly — the default change must not flip anyone.
    if (!columns.has("sharing")) added.push("sharing INTEGER NOT NULL DEFAULT 0");
    if (!columns.has("sharing_notice_seen")) added.push("sharing_notice_seen INTEGER NOT NULL DEFAULT 0");
    if (!columns.has("reset_code_hash")) added.push("reset_code_hash TEXT");
    if (!columns.has("reset_expires_at")) added.push("reset_expires_at TEXT");
    if (!columns.has("reset_sent_at")) added.push("reset_sent_at TEXT");
    if (!columns.has("google_sub")) added.push("google_sub TEXT");
    if (!columns.has("verify_attempts")) added.push("verify_attempts INTEGER NOT NULL DEFAULT 0");
    if (!columns.has("reset_attempts")) added.push("reset_attempts INTEGER NOT NULL DEFAULT 0");
    if (!columns.has("must_reset_password")) added.push("must_reset_password INTEGER NOT NULL DEFAULT 0");
    if (!columns.has("suspended_at")) added.push("suspended_at TEXT");
    for (const definition of added) {
        this.db.exec("ALTER TABLE accounts ADD COLUMN " + definition);
      }
    // One Google identity binds to at most one account.
    this.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS accounts_google_sub ON accounts(google_sub) WHERE google_sub IS NOT NULL"
    );
    // Session lookups/caps/cleanup are all per-account or by expiry;
    // without these they scan every session ever issued.
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS sessions_account ON sessions(account_id, revoked_at, expires_at);" +
        "CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at)"
    );
    this.cleanupExpiredSessions();
      // Only accounts whose sharing is actually on need the one-time
      // "this used to be on by default" notice.
      if (added.some((definition) => definition.startsWith("sharing_notice_seen"))) {
        this.db.exec("UPDATE accounts SET sharing_notice_seen = 1 WHERE sharing = 0");
      }
      // Accounts that existed before email verification was introduced are trusted.
      if (added.some((definition) => definition.startsWith("email_verified"))) {
        this.db.exec("UPDATE accounts SET email_verified = 1");
      }
      // One-time forced-reset backfill, only when the column is new
      // (a restored pre-migration snapshot re-runs it correctly; a
      // migrated database keeps the flag exactly as reset flows left
      // it). Verified + password set + created before the
      // pre-registered-password fix = the password may not be the
      // owner's. Existing sessions are revoked too: a session minted
      // with that password must not outlive the flag. Runs after the
      // email_verified backfill above so pre-verification-era rows
      // count as verified here.
      if (added.some((definition) => definition.startsWith("must_reset_password"))) {
        this.db
          .prepare(
            "UPDATE accounts SET must_reset_password = 1 WHERE email_verified = 1 " +
              "AND password_hash LIKE '%:%' AND created_at < ?"
          )
          .run(PRE_FIX_PASSWORD_CUTOFF);
        this.db.exec(
          "UPDATE sessions SET revoked_at = '" + new Date().toISOString() + "' " +
            "WHERE revoked_at IS NULL AND account_id IN " +
            "(SELECT id FROM accounts WHERE must_reset_password = 1)"
        );
      }
  }

  /**
   * Run fn in a transaction (re-entrant: nested calls join the outer
   * transaction). Multi-write transitions — verify+revoke+session,
   * reset+revoke, delete account+sessions — must not half-apply if
   * the process dies between writes.
   */
  private tx<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.txDepth += 1;
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* already rolled back */ }
      throw error;
    } finally {
      this.txDepth -= 1;
    }
  }

  /** Delete expired sessions (and long-revoked ones); returns rows removed. */
  cleanupExpiredSessions(now: Date = new Date()): number {
    const result = this.db
      .prepare(
        "DELETE FROM sessions WHERE expires_at <= ? OR (revoked_at IS NOT NULL AND revoked_at <= ?)"
      )
      .run(now.toISOString(), new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString());
    return Number(result.changes);
  }

  /** Create the account row. No session is issued until the emailed code is confirmed. */
  async register(email: string, password: string): Promise<Account | null> {
    const existing = this.db.prepare("SELECT id FROM accounts WHERE email = ?").get(email);
    if (existing) return null;
    const id = randomBytes(16).toString("hex");
    try {
      this.db
        .prepare(
          "INSERT INTO accounts (id, email, password_hash, created_at, email_verified, sharing, sharing_notice_seen) VALUES (?, ?, ?, ?, 0, 0, 1)"
        )
        .run(id, email, await hashPassword(password), new Date().toISOString());
    } catch {
      return null;
    }
    return { id, email };
  }

  /**
   * One registration attempt, enumeration-safe: the caller answers the
   * same generic 202 whatever this returns, so the outcome is for
   * internal use only (whether to mail a code). Every path pays one
   * scrypt hash — the real one for a new account, a discarded one for
   * an existing email — so response timing does not reveal which
   * emails are registered either.
   *
   * - "created": new unverified account row; mail a verification code.
   * - "unverified": account exists but never confirmed its code; the
   *   password is NOT changed (whoever is asking has not proved they
   *   own the mailbox), the caller re-mails a code subject to the
   *   usual cooldown/limits.
   * - "verified": account exists and is verified; no state change and
   *   no code — mailing one would turn this endpoint into a way to
   *   spam (or probe) registered addresses.
   */
  async registerAttempt(email: string, password: string): Promise<"created" | "unverified" | "verified"> {
    const row = this.db
      .prepare("SELECT email_verified FROM accounts WHERE email = ?")
      .get(email) as { email_verified: number } | undefined;
    if (row) {
      await hashPassword(password); // discarded: comparable work in every path
      return row.email_verified ? "verified" : "unverified";
    }
    if (await this.register(email, password)) return "created";
    // Lost an insert race: re-read and report the winner's state,
    // still paying the hash so this path costs the same.
    await hashPassword(password);
    const winner = this.db
      .prepare("SELECT email_verified FROM accounts WHERE email = ?")
      .get(email) as { email_verified: number } | undefined;
    return winner?.email_verified ? "verified" : "unverified";
  }

  /** Create a fresh 6-digit code for an unverified account; null code on cooldown. */
  startVerification(email: string): StartVerificationResult {
    const row = this.db
      .prepare("SELECT id, email, email_verified, verify_sent_at FROM accounts WHERE email = ?")
      .get(email) as unknown as { id: string; email: string; email_verified: number; verify_sent_at: string | null } | undefined;
    if (!row) return { ok: false, reason: "unknown" };
    if (row.email_verified) return { ok: false, reason: "verified" };
    if (row.verify_sent_at && Date.now() - Date.parse(row.verify_sent_at) < CODE_RESEND_COOLDOWN_MS) {
      return { ok: false, reason: "cooldown" };
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    const now = new Date();
    this.db
      .prepare(
        "UPDATE accounts SET verify_code_hash = ?, verify_expires_at = ?, verify_sent_at = ?, verify_attempts = 0 WHERE id = ?"
      )
      .run(
        codeHash(randomBytes(16).toString("hex"), row.email, code),
        new Date(now.getTime() + CODE_TTL_MS).toISOString(),
        now.toISOString(),
        row.id
      );
    return { ok: true, code };
  }

  /**
   * Confirm the emailed code; on success the account is verified and
   * gets a session.
   *
   * Pre-registration guard (same shape as the Google path): the
   * password on an unverified account was chosen by whoever typed the
   * email first, who may not own the mailbox. Verification proves
   * mailbox ownership, not that the registrant was the owner, so the
   * pre-verification password is invalidated here and the owner sets
   * a real one through the password-reset flow (which re-proves
   * mailbox ownership). The session issued here keeps them signed in
   * meanwhile; the HTTP layer flags passwordResetRequired.
   */
  verifyCode(email: string, code: string): VerifyResult {
    const row = this.db
      .prepare(
        "SELECT id, email, password_hash, email_verified, verify_code_hash, verify_expires_at, verify_attempts, suspended_at FROM accounts WHERE email = ?"
      )
      .get(email) as unknown as (VerifyRow & { verify_attempts: number }) | undefined;
    if (!row) return { ok: false, reason: "unknown" };
    // Suspended before verification: no session, code not consumed
    // by guessing checks below (owner can unsuspend and they retry).
    if ((row as { suspended_at?: string | null }).suspended_at) {
      return { ok: false, reason: "suspended" };
    }
    if (row.email_verified || !row.verify_code_hash || !row.verify_expires_at) {
      return { ok: false, reason: "invalid" };
    }
    if (Date.parse(row.verify_expires_at) <= Date.now()) return { ok: false, reason: "invalid" };
    if (!codeMatches(row.verify_code_hash, row.email, code)) {
      this.burnCodeAfterFailedAttempt(row.id, "verify", row.verify_attempts);
      return { ok: false, reason: "invalid" };
    }
    // Verified + password wiped + old sessions revoked + new session:
    // one transaction, never a half-applied boundary.
    const session = this.tx(() => {
      this.db
        .prepare(
          "UPDATE accounts SET email_verified = 1, password_hash = ?, must_reset_password = 0, verify_code_hash = NULL, " +
            "verify_expires_at = NULL, verify_sent_at = NULL, verify_attempts = 0 WHERE id = ?"
        )
        .run(NO_PASSWORD, row.id);
      // No session should exist pre-verification; revoke defensively so
      // verification is also a clean session boundary.
      this.revokeAllSessions(row.id);
      return this.createSession({ id: row.id, email: row.email });
    });
    return { ok: true, session };
  }

  /**
   * Count a failed code guess against the account (not the source
   * IP, which an attacker can rotate) and burn the code once the
   * cap is hit, so a 6-digit code cannot be brute-forced across IPs
   * inside its 15-minute window.
   */
  private burnCodeAfterFailedAttempt(
    accountId: string,
    kind: "verify" | "reset",
    _attemptsSoFar?: number
  ): void {
    // Atomic increment in SQL: concurrent guesses cannot each read
    // the same count and write back count+1, slipping past the cap.
    const column = kind === "verify" ? "verify_attempts" : "reset_attempts";
    const hashColumn = kind === "verify" ? "verify_code_hash" : "reset_code_hash";
    const expiryColumn = kind === "verify" ? "verify_expires_at" : "reset_expires_at";
    this.tx(() => {
      this.db
        .prepare("UPDATE accounts SET " + column + " = " + column + " + 1 WHERE id = ?")
        .run(accountId);
      const row = this.db
        .prepare("SELECT " + column + " AS attempts FROM accounts WHERE id = ?")
        .get(accountId) as { attempts: number } | undefined;
      if ((row?.attempts ?? 0) >= CODE_MAX_ATTEMPTS) {
        this.db
          .prepare(
            "UPDATE accounts SET " + hashColumn + " = NULL, " + expiryColumn + " = NULL WHERE id = ?"
          )
          .run(accountId);
      }
    });
  }

  /**
   * A verified account for an identity Google has confirmed (via
   * Supabase); no password needed. Identity binds to the Google `sub`
   * when present, not just the email.
   *
   * Pre-hijacking guard: if the email belongs to an UNVERIFIED password
   * account, whoever registered it never proved they own the mailbox, so
   * Google sign-in must not bless their password. The password is wiped
   * (account becomes Google-only until a reset flow exists) and any
   * pending verification code is cleared. A verified password account
   * keeps its password and gains the Google binding. Returns null when
   * the email is already bound to a different Google identity.
   */
  signInWithGoogle(email: string, sub?: string): AuthSession | null {
    return this.tx(() => this.signInWithGoogleTx(email, sub));
  }

  private signInWithGoogleTx(email: string, sub?: string): AuthSession | null {
    const normalised = email.trim().toLowerCase();
    const boundSub = sub && sub.length > 0 ? sub : null;
    if (boundSub) {
      const bySub = this.db
        .prepare("SELECT id, email, email_verified, suspended_at FROM accounts WHERE google_sub = ?")
        .get(boundSub) as unknown as (Account & { email_verified: number }) | undefined;
      if (bySub) {
        if ((bySub as { suspended_at?: string | null }).suspended_at) return null;
        if (!bySub.email_verified) {
          // Same pre-registration guard as the email-match path: a
          // bound-but-unverified row must not bless its password.
          this.db
            .prepare(
              "UPDATE accounts SET email_verified = 1, password_hash = ?, must_reset_password = 0, " +
                "verify_code_hash = NULL, verify_expires_at = NULL, verify_sent_at = NULL WHERE id = ?"
            )
            .run(NO_PASSWORD, bySub.id);
          this.revokeAllSessions(bySub.id);
        }
        return this.createSession({ id: bySub.id, email: bySub.email });
      }
    }
    const row = this.db
      .prepare("SELECT id, email, email_verified, google_sub, suspended_at FROM accounts WHERE email = ?")
      .get(normalised) as unknown as
      | { id: string; email: string; email_verified: number; google_sub: string | null; suspended_at: string | null }
      | undefined;
    if (row) {
      if (row.suspended_at) return null;
      if (row.google_sub && boundSub && row.google_sub !== boundSub) return null;
      if (!row.email_verified) {
        this.db
          .prepare(
            "UPDATE accounts SET email_verified = 1, password_hash = '" + NO_PASSWORD + "', must_reset_password = 0, " +
              "verify_code_hash = NULL, verify_expires_at = NULL, verify_sent_at = NULL, " +
              "google_sub = COALESCE(google_sub, ?) WHERE id = ?"
          )
          .run(boundSub, row.id);
        this.revokeAllSessions(row.id);
      } else {
        this.db
          .prepare("UPDATE accounts SET google_sub = COALESCE(google_sub, ?) WHERE id = ?")
          .run(boundSub, row.id);
      }
      return this.createSession({ id: row.id, email: row.email });
    }
    const id = randomBytes(16).toString("hex");
    this.db
      .prepare(
        "INSERT INTO accounts (id, email, password_hash, created_at, email_verified, google_sub, sharing, sharing_notice_seen) VALUES (?, ?, ?, ?, 1, ?, 0, 1)"
      )
      .run(id, normalised, NO_PASSWORD, new Date().toISOString(), boundSub);
    return this.createSession({ id, email: normalised });
  }

  async login(email: string, password: string): Promise<LoginResult> {
    const row = this.db
      .prepare("SELECT id, email, password_hash, email_verified, must_reset_password, suspended_at FROM accounts WHERE email = ?")
      .get(email) as unknown as (AccountRow & { must_reset_password: number }) | undefined;
    // Always pay the scrypt cost — against a dummy hash for unknown
    // emails and Google-only accounts — so timing cannot enumerate
    // which emails have password accounts.
    const stored = row && row.password_hash.includes(":") ? row.password_hash : DUMMY_PASSWORD_HASH;
    const passwordOk = (await verifyPassword(password, stored)) && Boolean(row?.password_hash.includes(":"));
    if (!row || !passwordOk) return { ok: false, reason: "invalid" };
    // Only with the correct password, so not an enumeration oracle.
    if ((row as { suspended_at?: string | null }).suspended_at) {
      return { ok: false, reason: "suspended" };
    }
    if (!row.email_verified) return { ok: false, reason: "unverified" };
    // Only reached with the correct password, so this is not an
    // enumeration oracle. No session: the password may be one an
    // attacker pre-registered, so the owner must prove mailbox
    // ownership and set a new one via the emailed-code reset flow.
    if (row.must_reset_password) return { ok: false, reason: "reset-required" };
    return { ok: true, session: this.createSession({ id: row.id, email: row.email }) };
  }

  authenticate(token: string): Account | null {
    if (token.length === 0) return null;
    const row = this.db
      .prepare(
        "SELECT s.account_id AS account_id, s.expires_at AS expires_at, s.revoked_at AS revoked_at, a.email AS email " +
          "FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.token_hash = ? AND a.email_verified = 1 AND a.suspended_at IS NULL"
      )
      .get(sha256(token)) as unknown as SessionRow | undefined;
    if (!row || row.revoked_at !== null) return null;
    const now = Date.now();
    const expiresMs = Date.parse(row.expires_at);
    if (expiresMs <= now) {
      this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha256(token));
      return null;
    }
    // Sliding renewal on any authenticated use, not only
    // /v1/auth/me: a mobile/API session used daily must not expire
    // 30 days after issue. The write happens only once less than
    // half the session life remains, so this is not a per-request
    // write. (The renewed expiry rides the next snapshot; losing it
    // to a restore only shortens the session back toward its
    // pre-renewal expiry, never below the snapshot's copy.)
    if (expiresMs - now <= (SESSION_DAYS * 24 * 60 * 60 * 1000) / 2) {
      this.db.prepare("UPDATE sessions SET expires_at = ? WHERE token_hash = ?")
        .run(new Date(now + SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString(), sha256(token));
    }
    return { id: row.account_id, email: row.email };
  }

  /** Sliding renewal: extend a live session back to SESSION_DAYS when
      less than half its life remains. Returns true if extended. */
  touchSession(token: string): boolean {
    if (token.length === 0) return false;
    const row = this.db
      .prepare("SELECT expires_at, revoked_at FROM sessions WHERE token_hash = ?")
      .get(sha256(token)) as unknown as { expires_at: string; revoked_at: string | null } | undefined;
    if (!row || row.revoked_at !== null) return false;
    const now = Date.now();
    const remaining = Date.parse(row.expires_at) - now;
    if (remaining <= 0 || remaining > (SESSION_DAYS * 24 * 60 * 60 * 1000) / 2) return false;
    this.db.prepare("UPDATE sessions SET expires_at = ? WHERE token_hash = ?")
      .run(new Date(now + SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString(), sha256(token));
    return true;
  }

  logout(token: string): void {
    if (token.length === 0) return;
    this.db
      .prepare("UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL")
      .run(new Date().toISOString(), sha256(token));
  }

  /** Whether this account shares its chats to help train blud. Opt-in: off unless turned on. */
  sharingEnabled(accountId: string): boolean {
    const row = this.db.prepare("SELECT sharing FROM accounts WHERE id = ?").get(accountId) as
      | { sharing: number }
      | undefined;
    return row?.sharing === 1;
  }

  /** Turn chat sharing on or off. Either choice counts as having seen the notice. */
  setSharing(accountId: string, on: boolean): void {
    this.db
      .prepare("UPDATE accounts SET sharing = ?, sharing_notice_seen = 1 WHERE id = ?")
      .run(on ? 1 : 0, accountId);
  }

  sharingNoticeRequired(accountId: string): boolean {
    const row = this.db
      .prepare("SELECT sharing, sharing_notice_seen FROM accounts WHERE id = ?")
      .get(accountId) as { sharing: number; sharing_notice_seen: number } | undefined;
    return row?.sharing === 1 && row.sharing_notice_seen === 0;
  }

  markSharingNoticeSeen(accountId: string): void {
    this.db.prepare("UPDATE accounts SET sharing_notice_seen = 1 WHERE id = ?").run(accountId);
  }

  /**
   * The owner account: the one signed-in account allowed unjailed
   * subprocesses (exec/terminal/dev-server/git/run_code) under the
   * BLUD_ALLOW_UNJAILED=1 opt-in, alongside the operator principal.
   * This is an exec-gate privilege ONLY — the owner keeps its own
   * account data scope (workspace, memories, sessions) and gains no
   * operator routes or other tenants' data.
   *
   * BLUD_OWNER_EMAIL, when set, names the owner exactly
   * (case-insensitive) and replaces the default outright: if it
   * matches no account, nobody is owner. Unset, the earliest-created
   * verified account is the owner — verified, so a dormant
   * pre-registered row (mailbox never proved) cannot claim or block
   * ownership, and rowid breaks same-millisecond ties in creation
   * order. The account must still exist in the table; a forged
   * {id, email} pair is never owner.
   */
  isOwner(
    account: Account,
    env: Record<string, string | undefined> = process.env
  ): boolean {
    const configured = (env.BLUD_OWNER_EMAIL ?? "").trim().toLowerCase();
    if (configured) {
      if (account.email.trim().toLowerCase() !== configured) return false;
      const row = this.db
        .prepare("SELECT id FROM accounts WHERE id = ? AND email = ? COLLATE NOCASE")
        .get(account.id, account.email) as { id: string } | undefined;
      return row !== undefined;
    }
    const earliest = this.db
      .prepare(
        "SELECT id FROM accounts WHERE email_verified = 1 " +
          "ORDER BY created_at ASC, rowid ASC LIMIT 1"
      )
      .get() as { id: string } | undefined;
    return earliest !== undefined && earliest.id === account.id;
  }

  details(
    accountId: string,
    env: Record<string, string | undefined> = process.env
  ): AccountDetails | null {
    const row = this.db
      .prepare(
        "SELECT id, email, password_hash, google_sub, sharing, sharing_notice_seen, must_reset_password, suspended_at FROM accounts WHERE id = ?"
      )
      .get(accountId) as
      | { id: string; email: string; password_hash: string; google_sub: string | null; sharing: number; sharing_notice_seen: number; must_reset_password: number; suspended_at: string | null }
      | undefined;
    if (!row) return null;
    return {
      id: row.id,
      email: row.email,
      isOwner: this.isOwner({ id: row.id, email: row.email }, env),
      hasPassword: row.password_hash.includes(":"),
      mustResetPassword: row.must_reset_password === 1,
      googleLinked: row.google_sub !== null,
      suspended: row.suspended_at !== null,
      sharing: row.sharing === 1,
      sharingNoticeRequired: row.sharing === 1 && row.sharing_notice_seen === 0
    };
  }

  /** Password check for re-authentication (change/delete). Google-only accounts have none. */
  async checkPassword(accountId: string, password: string): Promise<boolean> {
    const row = this.db.prepare("SELECT password_hash FROM accounts WHERE id = ?").get(accountId) as
      | { password_hash: string }
      | undefined;
    if (!row || !row.password_hash.includes(":")) {
      await verifyPassword(password, DUMMY_PASSWORD_HASH);
      return false;
    }
    return verifyPassword(password, row.password_hash);
  }

  /**
   * Re-authentication by Google identity: email must match AND, when
   * the account is bound to a Google sub, the sub must match too —
   * a reissued mailbox under a different Google identity is not the
   * account owner.
   */
  checkGoogleIdentity(accountId: string, email: string, sub: string): boolean {
    const row = this.db
      .prepare("SELECT email, google_sub FROM accounts WHERE id = ?")
      .get(accountId) as { email: string; google_sub: string | null } | undefined;
    if (!row) return false;
    if (row.email.trim().toLowerCase() !== email.trim().toLowerCase()) return false;
    if (row.google_sub) return sub.length > 0 && row.google_sub === sub;
    return true;
  }

  /**
   * Start a password reset. Returns the code to mail, or null when no mail
   * should be sent (unknown email or cooldown) — the HTTP layer answers
   * identically either way so the endpoint cannot enumerate accounts.
   * Works for Google-only accounts too: resetting adds a password login.
   * The code also proves mailbox ownership, so a successful reset marks
   * the account verified.
   */
  startPasswordReset(email: string): string | null {
    const row = this.db
      .prepare("SELECT id, email, reset_sent_at FROM accounts WHERE email = ?")
      .get(email) as { id: string; email: string; reset_sent_at: string | null } | undefined;
    if (!row) return null;
    if (row.reset_sent_at && Date.now() - Date.parse(row.reset_sent_at) < CODE_RESEND_COOLDOWN_MS) {
      return null;
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    const now = new Date();
    this.db
      .prepare("UPDATE accounts SET reset_code_hash = ?, reset_expires_at = ?, reset_sent_at = ?, reset_attempts = 0 WHERE id = ?")
      .run(
        codeHash(randomBytes(16).toString("hex"), row.email, code),
        new Date(now.getTime() + CODE_TTL_MS).toISOString(),
        now.toISOString(),
        row.id
      );
    return code;
  }

  /**
   * Confirm a reset code and set the new password. Every existing session
   * is revoked — a reset is also the "someone may have my password" lever —
   * and no new session is issued; the user signs in with the new password.
   */
  async resetPassword(email: string, code: string, newPassword: string): Promise<boolean> {
    const row = this.db
      .prepare("SELECT id, email, reset_code_hash, reset_expires_at, reset_attempts FROM accounts WHERE email = ?")
      .get(email) as
      | { id: string; email: string; reset_code_hash: string | null; reset_expires_at: string | null; reset_attempts: number }
      | undefined;
    if (!row || !row.reset_code_hash || !row.reset_expires_at) return false;
    if (Date.parse(row.reset_expires_at) <= Date.now()) return false;
    if (!codeMatches(row.reset_code_hash, row.email, code)) {
      this.burnCodeAfterFailedAttempt(row.id, "reset", row.reset_attempts);
      return false;
    }
    const passwordHash = await hashPassword(newPassword);
    this.tx(() => {
      this.db
        .prepare(
          "UPDATE accounts SET password_hash = ?, email_verified = 1, must_reset_password = 0, reset_code_hash = NULL, " +
            "reset_expires_at = NULL, reset_sent_at = NULL, reset_attempts = 0, verify_code_hash = NULL, " +
            "verify_expires_at = NULL, verify_sent_at = NULL WHERE id = ?"
        )
        .run(passwordHash, row.id);
      this.revokeAllSessions(row.id);
    });
    return true;
  }

  /** Change password with the current one; other sessions are revoked, this one stays. */
  async changePassword(accountId: string, currentPassword: string, newPassword: string, keepToken: string): Promise<boolean> {
    if (!(await this.checkPassword(accountId, currentPassword))) return false;
    const passwordHash = await hashPassword(newPassword);
    this.tx(() => {
      this.db.prepare("UPDATE accounts SET password_hash = ?, must_reset_password = 0 WHERE id = ?").run(passwordHash, accountId);
      this.revokeAllSessions(accountId, keepToken);
    });
    return true;
  }

  listSessions(accountId: string, currentToken: string): AccountSessionInfo[] {
    this.cleanupExpiredSessions();
    const rows = this.db
      .prepare(
        "SELECT token_hash, created_at, expires_at FROM sessions WHERE account_id = ? AND revoked_at IS NULL ORDER BY created_at DESC"
      )
      .all(accountId) as unknown as { token_hash: string; created_at: string; expires_at: string }[];
    const currentHash = currentToken ? sha256(currentToken) : "";
    return rows
      .filter((row) => Date.parse(row.expires_at) > Date.now())
      .map((row) => ({
        id: row.token_hash.slice(0, 12),
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        current: row.token_hash === currentHash
      }));
  }

  /** Revoke one session by the short id listSessions returns. Scoped to the account. */
  revokeSession(accountId: string, sessionId: string): boolean {
    const rows = this.db
      .prepare("SELECT token_hash FROM sessions WHERE account_id = ? AND revoked_at IS NULL")
      .all(accountId) as unknown as { token_hash: string }[];
    const match = rows.find((row) => row.token_hash.slice(0, 12) === sessionId);
    if (!match) return false;
    this.db
      .prepare("UPDATE sessions SET revoked_at = ? WHERE token_hash = ?")
      .run(new Date().toISOString(), match.token_hash);
    return true;
  }

  revokeAllSessions(accountId: string, exceptToken?: string): void {
    if (exceptToken) {
      this.db
        .prepare("UPDATE sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL AND token_hash != ?")
        .run(new Date().toISOString(), accountId, sha256(exceptToken));
    } else {
      this.db
        .prepare("UPDATE sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL")
        .run(new Date().toISOString(), accountId);
    }
  }

  /** Whether an account is operator-suspended. */
  isSuspended(accountId: string): boolean {
    const row = this.db
      .prepare("SELECT suspended_at FROM accounts WHERE id = ?")
      .get(accountId) as { suspended_at: string | null } | undefined;
    return Boolean(row?.suspended_at);
  }

  /**
   * Whether the identity Google confirmed belongs to a suspended
   * account (matched by bound sub or by email), so the HTTP layer
   * can answer "suspended" instead of signInWithGoogle's generic
   * null. Call only after Google has verified the identity.
   */
  isSuspendedIdentity(email: string, sub?: string): boolean {
    const row = this.db
      .prepare(
        "SELECT suspended_at FROM accounts WHERE email = ? COLLATE NOCASE" +
          (sub ? " OR google_sub = ?" : "") + " LIMIT 1"
      )
      .get(...(sub ? [email.trim().toLowerCase(), sub] : [email.trim().toLowerCase()])) as
      | { suspended_at: string | null }
      | undefined;
    return Boolean(row?.suspended_at);
  }

  /** Accounts for the owner moderation list, newest first. No secrets. */
  listForOwner(
    env: Record<string, string | undefined> = process.env,
    limit = 200,
    offset = 0
  ): AccountSummary[] {
    const cappedLimit = Math.min(500, Math.max(1, Math.trunc(limit) || 200));
    const cappedOffset = Math.max(0, Math.trunc(offset) || 0);
    const rows = this.db
      .prepare(
        "SELECT id, email, created_at, email_verified, password_hash, google_sub, suspended_at " +
          "FROM accounts ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?"
      )
      .all(cappedLimit, cappedOffset) as unknown as {
        id: string; email: string; created_at: string; email_verified: number;
        password_hash: string; google_sub: string | null; suspended_at: string | null;
      }[];
    return rows.map((row) => ({
      id: row.id,
      email: row.email,
      createdAt: row.created_at,
      emailVerified: row.email_verified === 1,
      isOwner: this.isOwner({ id: row.id, email: row.email }, env),
      googleLinked: row.google_sub !== null,
      hasPassword: row.password_hash.includes(":"),
      suspended: row.suspended_at !== null,
      suspendedAt: row.suspended_at
    }));
  }

  /**
   * Suspend or unsuspend an account. Suspending revokes every live
   * session in the same transaction; authenticate/login/verify/
   * Google all refuse a suspended account, so no new session can be
   * minted until unsuspended. Returns the updated summary, or null
   * when the account does not exist.
   */
  setSuspended(
    accountId: string,
    suspended: boolean,
    env: Record<string, string | undefined> = process.env
  ): AccountSummary | null {
    const changed = this.tx(() => {
      const result = this.db
        .prepare("UPDATE accounts SET suspended_at = ? WHERE id = ?")
        .run(suspended ? new Date().toISOString() : null, accountId);
      if (Number(result.changes) === 0) return false;
      if (suspended) this.revokeAllSessions(accountId);
      return true;
    });
    if (!changed) return null;
    const row = this.db
      .prepare(
        "SELECT id, email, created_at, email_verified, password_hash, google_sub, suspended_at " +
          "FROM accounts WHERE id = ?"
      )
      .get(accountId) as unknown as {
        id: string; email: string; created_at: string; email_verified: number;
        password_hash: string; google_sub: string | null; suspended_at: string | null;
      } | undefined;
    if (!row) return null;
    return {
      id: row.id,
      email: row.email,
      createdAt: row.created_at,
      emailVerified: row.email_verified === 1,
      isOwner: this.isOwner({ id: row.id, email: row.email }, env),
      googleLinked: row.google_sub !== null,
      hasPassword: row.password_hash.includes(":"),
      suspended: row.suspended_at !== null,
      suspendedAt: row.suspended_at
    };
  }

  /** Total registered accounts, for operator metrics. */
  count(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM accounts").get() as { n: number };
    return Number(row.n);
  }

  /** Delete the account row and all its session tokens. Caller cascades the rest. */
  deleteAccount(accountId: string): boolean {
    return this.tx(() => {
      this.db.prepare("DELETE FROM sessions WHERE account_id = ?").run(accountId);
      const result = this.db.prepare("DELETE FROM accounts WHERE id = ?").run(accountId);
      return Number(result.changes) > 0;
    });
  }

  private createSession(account: Account): AuthSession {
    return this.tx(() => {
      const token = randomBytes(32).toString("hex");
      const now = new Date();
      const expires = new Date(now.getTime() + SESSION_DAYS * 24 * 60 * 60 * 1000);
      this.cleanupExpiredSessions(now);
      this.db
        .prepare(
          "INSERT INTO sessions (token_hash, account_id, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, NULL)"
        )
        .run(sha256(token), account.id, now.toISOString(), expires.toISOString());
      // Per-account cap: revoke the oldest live sessions beyond it,
      // so a login flood (or a leaked password) cannot mint unbounded
      // concurrent sessions. The just-created session is newest and
      // always survives.
      const live = this.db
        .prepare(
          "SELECT token_hash FROM sessions WHERE account_id = ? AND revoked_at IS NULL " +
            "AND expires_at > ? ORDER BY created_at DESC, rowid DESC"
        )
        .all(account.id, now.toISOString()) as unknown as { token_hash: string }[];
      for (const excess of live.slice(MAX_SESSIONS_PER_ACCOUNT)) {
        this.db
          .prepare("UPDATE sessions SET revoked_at = ? WHERE token_hash = ?")
          .run(now.toISOString(), excess.token_hash);
      }
      return { token, account };
    });
  }
}
