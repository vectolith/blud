import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  accountInputProblem,
  Accounts,
  MAX_SESSIONS_PER_ACCOUNT,
  PASSWORD_MAX_CHARS
} from "@blud/runtime/accounts.js";
import { Connections } from "@blud/runtime/connections.js";

const KEY = Buffer.alloc(32, 7).toString("base64");
const OTHER_KEY = Buffer.alloc(32, 9).toString("base64");

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "blud-sec-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("connections tokens are AES-GCM at rest with account/provider AAD", async () => {
  await withDir(async (dir) => {
    const path = join(dir, "connections.db");
    const connections = new Connections(path, { key: KEY });
    connections.set("acct-a", "github", "ghp_secret_token_value", "octo", ["repo"]);
    assert.equal(connections.token("acct-a", "github"), "ghp_secret_token_value");

    const raw = new DatabaseSync(path, { readOnly: true });
    const row = raw
      .prepare("SELECT token FROM connections WHERE account_id = ?")
      .get("acct-a") as { token: string };
    raw.close();
    assert.ok(row.token.startsWith("enc:v1:"));
    assert.ok(!row.token.includes("ghp_secret_token_value"));
    const fileBytes = await readFile(path);
    assert.ok(!fileBytes.includes(Buffer.from("ghp_secret_token_value")));

    // Ciphertext copied to another account must not decrypt (AAD).
    const db = new DatabaseSync(path);
    db.prepare(
      "INSERT INTO connections (account_id, provider, token, login, scopes, connected_at) VALUES (?, ?, ?, ?, '', ?)"
    ).run("acct-b", "github", row.token, "octo", new Date().toISOString());
    db.close();
    assert.throws(() => connections.token("acct-b", "github"), /cannot be decrypted/);

    // Wrong key: clear failure, not garbage.
    const wrongKey = new Connections(path, { key: OTHER_KEY });
    assert.throws(() => wrongKey.token("acct-a", "github"), /cannot be decrypted/);
  });
});

test("connections migrate legacy plaintext rows at construction", async () => {
  await withDir(async (dir) => {
    const path = join(dir, "connections.db");
    const legacy = new DatabaseSync(path);
    legacy.exec(
      "CREATE TABLE connections (account_id TEXT NOT NULL, provider TEXT NOT NULL, " +
        "token TEXT NOT NULL, login TEXT NOT NULL, scopes TEXT NOT NULL DEFAULT '', " +
        "connected_at TEXT NOT NULL, PRIMARY KEY (account_id, provider))"
    );
    legacy
      .prepare("INSERT INTO connections VALUES (?, ?, ?, ?, ?, ?)")
      .run("acct-a", "github", "legacy_plaintext_token", "octo", "repo", new Date().toISOString());
    legacy.close();

    const connections = new Connections(path, { key: KEY });
    assert.equal(connections.token("acct-a", "github"), "legacy_plaintext_token");
    const raw = new DatabaseSync(path, { readOnly: true });
    const row = raw.prepare("SELECT token FROM connections").get() as { token: string };
    raw.close();
    assert.ok(row.token.startsWith("enc:v1:"));
    const fileBytes = await readFile(path);
    assert.ok(!fileBytes.includes(Buffer.from("legacy_plaintext_token")));
  });
});

test("connections refuse plaintext storage with no key in production", async () => {
  await withDir(async (dir) => {
    assert.throws(
      () => new Connections(join(dir, "c.db"), { env: { NODE_ENV: "production" } }),
      /no encryption key/
    );
    assert.throws(
      () => new Connections(join(dir, "c2.db"), { env: { BLUD_CONNECTIONS_KEY: "aGk=" } }),
      /base64 for 32 bytes/
    );
    // Operator key derivation keeps real deployments working.
    const derived = new Connections(join(dir, "c3.db"), {
      env: { NODE_ENV: "production", BLUD_API_KEY: "operator-key" }
    });
    derived.set("acct-a", "github", "tok", "octo");
    assert.equal(derived.token("acct-a", "github"), "tok");
  });
});

test("accounts: async scrypt login, password cap, session cap, expired cleanup", async () => {
  await withDir(async (dir) => {
    const path = join(dir, "accounts.db");
    const accounts = new Accounts(path);
    assert.match(accountInputProblem("a@example.com", "x".repeat(PASSWORD_MAX_CHARS + 1)) ?? "", /at most/);
    assert.equal(accountInputProblem("a@example.com", "correct horse battery"), null);

    const created = await accounts.register("user@example.com", "correct horse battery");
    assert.ok(created);
    const verification = accounts.startVerification("user@example.com");
    assert.ok(verification.ok);
    const verified = accounts.verifyCode("user@example.com", verification.code);
    assert.ok(verified.ok);
    // Reset sets a real password (verification wiped the first one).
    const resetCode = accounts.startPasswordReset("user@example.com");
    assert.ok(resetCode);
    assert.equal(await accounts.resetPassword("user@example.com", resetCode, "brand new password"), true);
    assert.equal((await accounts.login("user@example.com", "brand new password")).ok, true);
    assert.equal((await accounts.login("user@example.com", "wrong password")).ok, false);
    assert.equal((await accounts.login("user@example.com", "x".repeat(5000))).ok, false);
    assert.equal(await accounts.checkPassword(created.id, "brand new password"), true);

    // Session cap: many logins keep at most MAX live sessions, newest survives.
    let lastToken = "";
    for (let i = 0; i < MAX_SESSIONS_PER_ACCOUNT + 5; i += 1) {
      const login = await accounts.login("user@example.com", "brand new password");
      assert.ok(login.ok);
      lastToken = login.session.token;
    }
    const sessions = accounts.listSessions(created.id, lastToken);
    assert.equal(sessions.length, MAX_SESSIONS_PER_ACCOUNT);
    assert.ok(accounts.authenticate(lastToken));

    // Expired sessions are cleaned up and no longer authenticate.
    const db = new DatabaseSync(path);
    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'sessions'")
      .all() as unknown as { name: string }[];
    assert.ok(indexes.some((i) => i.name === "sessions_account"));
    db.prepare(
      "INSERT INTO sessions (token_hash, account_id, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, NULL)"
    ).run(
      "deadbeef".repeat(8),
      created.id,
      new Date(Date.now() - 40 * 24 * 3600 * 1000).toISOString(),
      new Date(Date.now() - 1000).toISOString()
    );
    db.close();
    assert.ok(accounts.cleanupExpiredSessions() >= 1);
    const after = new DatabaseSync(path, { readOnly: true });
    const expired = after
      .prepare("SELECT COUNT(*) AS n FROM sessions WHERE expires_at <= ?")
      .get(new Date().toISOString()) as { n: number };
    after.close();
    assert.equal(Number(expired.n), 0);
  });
});

test("connections markStale: status needsReconnect until a fresh token is set", async () => {
  await withDir(async (dir) => {
    const path = join(dir, "connections.db");
    const connections = new Connections(path, { key: KEY });
    connections.set("acct-a", "github", "tok-1", "octo", ["repo"]);
    const verifiedAt = connections.get("acct-a", "github")?.lastVerifiedAt;
    assert.equal(typeof verifiedAt, "string", "connect stamps last-verified");
    assert.deepEqual(connections.status("acct-a"), [
      {
        provider: "github",
        connected: true,
        login: "octo",
        stale: false,
        needsReconnect: false,
        lastVerifiedAt: verifiedAt
      }
    ]);

    assert.equal(connections.markStale("acct-a", "github"), true);
    // Idempotent, and scoped to the owning account only.
    assert.equal(connections.markStale("acct-a", "github"), true);
    assert.equal(connections.markStale("acct-b", "github"), false);
    assert.deepEqual(connections.status("acct-a"), [
      {
        provider: "github",
        connected: true,
        login: "octo",
        stale: true,
        needsReconnect: true,
        lastVerifiedAt: verifiedAt
      }
    ]);
    assert.equal(connections.get("acct-a", "github")?.needsReconnect, true);
    assert.deepEqual(connections.status("acct-b"), [
      { provider: "github", connected: false, login: null, stale: false, needsReconnect: false }
    ]);

    // Reconnecting with a fresh token clears the stale mark.
    connections.set("acct-a", "github", "tok-2", "octo", ["repo"]);
    assert.deepEqual(connections.status("acct-a"), [
      {
        provider: "github",
        connected: true,
        login: "octo",
        stale: false,
        needsReconnect: false,
        lastVerifiedAt: connections.get("acct-a", "github")?.lastVerifiedAt
      }
    ]);
    assert.equal(connections.token("acct-a", "github"), "tok-2");
  });
});

test("connections stale_at migrates additively onto a pre-stale database", async () => {
  await withDir(async (dir) => {
    const path = join(dir, "connections.db");
    const legacy = new DatabaseSync(path);
    legacy.exec(
      "CREATE TABLE connections (account_id TEXT NOT NULL, provider TEXT NOT NULL, " +
        "token TEXT NOT NULL, login TEXT NOT NULL, scopes TEXT NOT NULL DEFAULT '', " +
        "connected_at TEXT NOT NULL, PRIMARY KEY (account_id, provider))"
    );
    legacy.close();

    const connections = new Connections(path, { key: KEY });
    connections.set("acct-a", "github", "tok", "octo");
    assert.equal(connections.markStale("acct-a", "github"), true);
    assert.equal(connections.status("acct-a")[0]?.needsReconnect, true);
    // A second construction over the migrated schema is a no-op.
    const reopened = new Connections(path, { key: KEY });
    assert.equal(reopened.status("acct-a")[0]?.stale, true);
    assert.equal(reopened.token("acct-a", "github"), "tok");
  });
});
