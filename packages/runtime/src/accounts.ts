/**
 * Accounts for the Blud runtime: email + password sign-in and session tokens.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export interface Account {
  id: string;
  email: string;
}

export interface AuthSession {
  token: string;
  account: Account;
}

interface AccountRow {
  id: string;
  email: string;
  password_hash: string;
}

interface SessionRow {
  account_id: string;
  expires_at: string;
  revoked_at: string | null;
  email: string;
}

const SESSION_DAYS = 30;
const KEY_LEN = 64;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, KEY_LEN).toString("hex");
  return salt + ":" + hash;
}

function verifyPassword(password: string, stored: string): boolean {
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const expected = Buffer.from(hash, "hex");
  const actual = scryptSync(password, salt, expected.length);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function accountInputProblem(email: string, password: string): string | null {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return "enter a valid email address";
  if (password.length < 8) return "password must be at least 8 characters";
  return null;
}

export class Accounts {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS accounts (" +
        "id TEXT PRIMARY KEY, email TEXT UNIQUE COLLATE NOCASE NOT NULL, " +
        "password_hash TEXT NOT NULL, created_at TEXT NOT NULL);" +
        "CREATE TABLE IF NOT EXISTS sessions (" +
        "token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL, " +
        "created_at TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT)"
    );
  }

  register(email: string, password: string): AuthSession | null {
    const existing = this.db.prepare("SELECT id FROM accounts WHERE email = ?").get(email);
    if (existing) return null;
    const id = randomBytes(16).toString("hex");
    try {
      this.db
        .prepare("INSERT INTO accounts (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)")
        .run(id, email, hashPassword(password), new Date().toISOString());
    } catch {
      return null;
    }
    return this.createSession({ id, email });
  }

  login(email: string, password: string): AuthSession | null {
    const row = this.db
      .prepare("SELECT id, email, password_hash FROM accounts WHERE email = ?")
      .get(email) as unknown as AccountRow | undefined;
    if (!row || !verifyPassword(password, row.password_hash)) return null;
    return this.createSession({ id: row.id, email: row.email });
  }

  authenticate(token: string): Account | null {
    if (token.length === 0) return null;
    const row = this.db
      .prepare(
        "SELECT s.account_id AS account_id, s.expires_at AS expires_at, s.revoked_at AS revoked_at, a.email AS email " +
          "FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.token_hash = ?"
      )
      .get(sha256(token)) as unknown as SessionRow | undefined;
    if (!row || row.revoked_at !== null) return null;
    if (Date.parse(row.expires_at) <= Date.now()) return null;
    return { id: row.account_id, email: row.email };
  }

  logout(token: string): void {
    if (token.length === 0) return;
    this.db
      .prepare("UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL")
      .run(new Date().toISOString(), sha256(token));
  }

  private createSession(account: Account): AuthSession {
    const token = randomBytes(32).toString("hex");
    const now = new Date();
    const expires = new Date(now.getTime() + SESSION_DAYS * 24 * 60 * 60 * 1000);
    this.db
      .prepare(
        "INSERT INTO sessions (token_hash, account_id, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, NULL)"
      )
      .run(sha256(token), account.id, now.toISOString(), expires.toISOString());
    return { token, account };
  }
}
