/**
 * Behaviour tests for the remaining uncovered branches in the runtime
 * modules (accounts, backup, connections, connectors, delegate, push,
 * rate-limit, smtp, supabase, user-data), the skills registry (which has
 * no test directory of its own; runtime already depends on @blud/skills),
 * and scripts/purge-legacy-shares.mjs (driven as a subprocess, the same
 * mechanism batch7 uses).
 *
 * Everything is hermetic: temp dirs, in-memory/fake fetch seams, local
 * sockets on ephemeral ports (465 only for the implicit-TLS connect
 * timeout, skipped when it cannot be bound), and fault injection at real
 * boundaries (SQLite triggers, a directory where a tmp file must land,
 * an LD_PRELOAD shim that makes directory fsync fail the way some
 * platforms do).
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer, type AddressInfo, type Server as NetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { SkillError, SkillRegistry, type SkillDefinition } from "@blud/skills";
import { Accounts } from "@blud/runtime/accounts.js";
import {
  GithubBackup,
  decryptSnapshot,
  encryptSnapshot,
  packBundle,
  parseBackupConfig,
  unpackBundle,
  type BackupConfig
} from "@blud/runtime/backup.js";
import { Connections } from "@blud/runtime/connections.js";
import { ConnectorService, ConnectorServiceError } from "@blud/runtime/connectors.js";
import { parseDelegateTasks } from "@blud/runtime/delegate.js";
import { createPinnedPushFetch } from "@blud/runtime/push.js";
import { RateLimiter, TurnGate } from "@blud/runtime/rate-limit.js";
import { sendMail, type SmtpConfig } from "@blud/runtime/smtp.js";
import { verifySupabaseToken } from "@blud/runtime/supabase.js";
import { extractPdfText } from "@blud/runtime/user-data.js";

const execFileAsync = promisify(execFile);

async function tempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

/* ---------------------------------------------------------------- delegate */

test("delegate tasks: object-form validation (oversized task, bad context, non-object)", () => {
  assert.deepEqual(parseDelegateTasks({ tasks: [{ task: "summarise", context: "the thread" }] }), [
    { task: "summarise", context: "the thread" }
  ]);
  assert.throws(
    () => parseDelegateTasks({ tasks: [{ task: "x".repeat(16001) }] }),
    /tasks\[0\]\.task too long \(max 16000 chars\)/
  );
  assert.throws(
    () => parseDelegateTasks({ tasks: [{ task: "ok", context: 42 }] }),
    /tasks\[0\]\.context must be a string/
  );
  for (const bad of [42, null, ["nested"], true]) {
    assert.throws(
      () => parseDelegateTasks({ tasks: [bad] }),
      /tasks\[0\] must be a string or an object with a task string/
    );
  }
});

/* ------------------------------------------------------------------ skills */

function skillDef(overrides: Partial<SkillDefinition> = {}): SkillDefinition {
  return {
    name: "notes",
    description: "Take notes",
    instructions: "Write it down.",
    functions: [
      {
        name: "note_save",
        description: "Save a note",
        schema: { type: "object", properties: { text: { type: "string" } } },
        handler: async () => "saved"
      }
    ],
    loadWhen: "on-request",
    tools: ["memory_save"],
    ...overrides
  };
}

test("skills registry: invalid/duplicate names and function names are refused", () => {
  const registry = new SkillRegistry();
  assert.throws(() => registry.register(skillDef({ name: "Bad_Name" })), SkillError);
  assert.throws(() => registry.register(skillDef({ name: "Bad_Name" })), /invalid skill name: Bad_Name/);
  registry.register(skillDef());
  assert.throws(() => registry.register(skillDef()), /duplicate skill: notes/);
  assert.throws(
    () =>
      registry.register(
        skillDef({
          name: "other",
          functions: [{ name: "9lives", description: "x", schema: {}, handler: async () => null }]
        })
      ),
    /invalid function name: 9lives in skill other/
  );
  assert.deepEqual(registry.names(), ["notes"], "refused registrations leave no trace");
});

test("skills registry: get, allDeclaredTools and toolSpecs expose the loaded shape", () => {
  const registry = new SkillRegistry([
    skillDef(),
    skillDef({ name: "bare", functions: [], tools: undefined })
  ]);
  assert.equal(registry.get("notes")?.description, "Take notes");
  assert.equal(registry.get("missing"), undefined);
  assert.deepEqual(registry.allDeclaredTools(), [{ skill: "notes", tool: "memory_save" }]);
  assert.deepEqual(registry.toolSpecs(["notes", "missing"]), [
    {
      name: "note_save",
      description: "Save a note",
      parameters: { type: "object", properties: { text: { type: "string" } } }
    }
  ]);
  assert.deepEqual(registry.toolSpecs([]), []);
});

test("skills fromDirectory: a duplicate markdown skill is skipped with a log, the rest load", async () => {
  const dir = await tempDir("blud-skills-dup-");
  try {
    await writeFile(
      join(dir, "a.md"),
      "---\nname: dup\ndescription: first\ntools: memory_save\n---\nFirst body.\n"
    );
    await writeFile(join(dir, "b.md"), "---\nname: dup\ndescription: second\n---\nSecond body.\n");
    await writeFile(join(dir, "c.md"), "---\nname: solo\ndescription: alone\n---\nSolo body.\n");
    const logs: string[] = [];
    const registry = await SkillRegistry.fromDirectory(dir, [], (m) => logs.push(m));
    assert.deepEqual(registry.names(), ["dup", "solo"]);
    assert.equal(registry.get("dup")?.description, "first", "the first definition wins");
    assert.ok(
      logs.some((line) => line.includes("skipping skill dup") && line.includes("duplicate skill")),
      "the skip is logged, not silent: " + logs.join(" | ")
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- accounts */

test("accounts: an over-long password is refused at hash time and creates nothing", async () => {
  const accounts = new Accounts(":memory:");
  assert.equal(await accounts.register("long@example.com", "x".repeat(257)), null);
  assert.equal(accounts.count(), 0);
  assert.deepEqual(accounts.startVerification("long@example.com"), { ok: false, reason: "unknown" });
});

test("accounts: concurrent registration of one email reports created + unverified", async () => {
  const accounts = new Accounts(":memory:");
  // Both attempts pass the existence check before either hashes, so one
  // loses the insert race and must report the winner's state.
  const results = await Promise.all([
    accounts.registerAttempt("race@example.com", "password-one"),
    accounts.registerAttempt("race@example.com", "password-two")
  ]);
  assert.deepEqual([...results].sort(), ["created", "unverified"]);
  assert.equal(accounts.count(), 1);
});

test("accounts: touchSession slides a half-expired session; a failing delete rolls back", async () => {
  const dir = await tempDir("blud-accounts-tx-");
  const path = join(dir, "accounts.db");
  try {
    const accounts = new Accounts(path);
    const session = accounts.signInWithGoogle("owner@example.com", "sub-1");
    assert.ok(session);
    assert.equal(accounts.touchSession(session.token), false, "a fresh session needs no slide");

    const raw = new DatabaseSync(path);
    try {
      // Age the session to one day of life left: the next touch extends it.
      raw
        .prepare("UPDATE sessions SET expires_at = ?")
        .run(new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString());
      assert.equal(accounts.touchSession(session.token), true);
      const [info] = accounts.listSessions(session.account.id, session.token);
      assert.ok(info);
      assert.ok(
        Date.parse(info.expiresAt) > Date.now() + 29 * 24 * 60 * 60 * 1000,
        "expiry slid back out to ~30 days"
      );
      assert.equal(accounts.touchSession(session.token), false, "already extended: no second slide");

      // A delete that fails mid-transaction must not half-apply: the
      // session row deleted first in the same transaction comes back.
      raw.exec(
        "CREATE TRIGGER block_account_delete BEFORE DELETE ON accounts " +
          "BEGIN SELECT RAISE(ABORT, 'delete blocked'); END"
      );
      assert.throws(() => accounts.deleteAccount(session.account.id), /delete blocked/);
      assert.equal(accounts.count(), 1);
      assert.deepEqual(accounts.authenticate(session.token), session.account, "session survived the rollback");
      raw.exec("DROP TRIGGER block_account_delete");
    } finally {
      raw.close();
    }
    assert.equal(accounts.deleteAccount(session.account.id), true);
    assert.equal(accounts.count(), 0);
    assert.equal(accounts.authenticate(session.token), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("accounts: the scrypt queue is bounded — a flood past the cap is refused, not queued", async () => {
  const accounts = new Accounts(":memory:");
  // 2 hashes run at once and 128 may queue; the 131st concurrent attempt
  // is refused (register reports it as a plain failure) instead of
  // queueing unbounded expensive work. This takes a few seconds: every
  // queued hash really runs.
  const results = await Promise.all(
    Array.from({ length: 131 }, (_, i) => accounts.register("flood" + i + "@example.com", "password-" + i))
  );
  assert.equal(results.filter(Boolean).length, 130);
  assert.equal(results.filter((r) => r === null).length, 1);
  assert.equal(accounts.count(), 130);
});

/* ------------------------------------------------------------------ backup */

const BACKUP_KEY = Buffer.alloc(32, 7);
const BACKUP_ENV = {
  BLUD_BACKUP_GITHUB_REPO: "owner/example-backups",
  BLUD_BACKUP_GITHUB_TOKEN: "token-123",
  BLUD_BACKUP_KEY: BACKUP_KEY.toString("base64")
};

function makeDbFile(path: string, value: string): Buffer {
  const db = new DatabaseSync(path);
  db.exec("create table t (v text)");
  db.prepare("insert into t values (?)").run(value);
  db.close();
  return Buffer.from(value);
}

async function readDbValue(path: string): Promise<string> {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return (db.prepare("select v from t").get() as { v: string }).v;
  } finally {
    db.close();
  }
}

test("backup: a manifest padded past the 16 MiB cap is malformed, however valid its JSON", () => {
  const manifest = Buffer.alloc(16 * 1024 * 1024 + 1, 0x20);
  Buffer.from(JSON.stringify({ files: [] }), "utf8").copy(manifest, 0);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(manifest.length);
  const bundle = Buffer.concat([Buffer.from("BLUDDB1\n", "latin1"), length, manifest]);
  assert.throws(() => unpackBundle(bundle), /backup bundle manifest is malformed/);
});

test("backup: capped body reads — declared, streamed and body-less oversize all block restore", async () => {
  const cases: { name: string; metadata: () => Response; pattern: RegExp }[] = [
    {
      name: "declared content-length over the cap",
      metadata: () =>
        new Response("{}", { status: 200, headers: { "content-length": String(2 * 1024 * 1024) } }),
      pattern: /exceeds 1048576 byte cap \(declared 2097152\)/
    },
    {
      name: "streamed body over the cap",
      metadata: () => {
        let sent = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            sent += 1;
            if (sent > 4) controller.close();
            else controller.enqueue(new Uint8Array(600 * 1024).fill(0x61));
          }
        });
        return new Response(stream, { status: 200 });
      },
      pattern: /exceeds 1048576 byte cap/
    },
    {
      name: "body-less response over the cap",
      metadata: () =>
        ({
          ok: true,
          status: 200,
          headers: new Headers(),
          body: null,
          arrayBuffer: async () => new ArrayBuffer(1024 * 1024 + 1)
        }) as unknown as Response,
      pattern: /exceeds 1048576 byte cap/
    }
  ];
  for (const { name, metadata, pattern } of cases) {
    const dir = await tempDir("blud-backup-cap-");
    try {
      const logs: string[] = [];
      const backup = new GithubBackup({
        config: parseBackupConfig(BACKUP_ENV),
        files: [{ name: "blud.db", path: join(dir, "blud.db") }],
        log: (m) => logs.push(m),
        fetchFn: (async () => metadata()) as typeof fetch,
        env: {}
      });
      await backup.restoreIfEmpty();
      assert.equal(backup.status().blocked, true, name + ": restore failure blocks snapshots");
      assert.match(logs.join("\n"), pattern, name);
      assert.ok(existsSync(join(dir, ".blud-restore-blocked.json")), name + ": marker persisted");
      assert.equal(existsSync(join(dir, "blud.db")), false, name + ": nothing half-restored");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("backup: a body-less metadata response still restores from the raw snapshot", async () => {
  const source = await tempDir("blud-backup-src-");
  const dir = await tempDir("blud-backup-dst-");
  try {
    makeDbFile(join(source, "blud.db"), "chat-state");
    const data = await readFile(join(source, "blud.db"));
    const blob = encryptSnapshot(
      packBundle([{ name: "blud.db", data }], "2026-12-18T00:00:00.000Z"),
      BACKUP_KEY
    );
    const logs: string[] = [];
    const backup = new GithubBackup({
      config: parseBackupConfig(BACKUP_ENV),
      files: [{ name: "blud.db", path: join(dir, "blud.db") }],
      log: (m) => logs.push(m),
      fetchFn: (async (_url: string, init: { headers?: Record<string, string> } = {}) => {
        if (String(init.headers?.accept).includes("raw")) {
          return new Response(new Uint8Array(blob), { status: 200 });
        }
        // No body stream: the capped reader must fall back to arrayBuffer().
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          body: null,
          arrayBuffer: async () =>
            new TextEncoder().encode(JSON.stringify({ sha: "sha-1" })).buffer as ArrayBuffer
        } as unknown as Response;
      }) as typeof fetch,
      env: {}
    });
    await backup.restoreIfEmpty();
    assert.equal(await readDbValue(join(dir, "blud.db")), "chat-state");
    assert.match(logs.join("\n"), /restored 1 database\(s\)/);
    assert.equal(backup.status().blocked, false);
  } finally {
    await rm(source, { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true });
  }
});

test("backup: a corrupt restore-blocked marker still refuses snapshots", async () => {
  const dir = await tempDir("blud-backup-marker-");
  try {
    makeDbFile(join(dir, "blud.db"), "local");
    await writeFile(join(dir, ".blud-restore-blocked.json"), "not json {");
    let fetches = 0;
    const logs: string[] = [];
    const backup = new GithubBackup({
      config: parseBackupConfig(BACKUP_ENV),
      files: [{ name: "blud.db", path: join(dir, "blud.db") }],
      log: (m) => logs.push(m),
      fetchFn: (async () => {
        fetches += 1;
        return new Response("no", { status: 404 });
      }) as typeof fetch,
      env: {}
    });
    assert.equal(await backup.snapshotNow(true), false);
    assert.equal(fetches, 0, "refused before any upload attempt");
    assert.equal(backup.status().blocked, true);
    assert.match(logs.join("\n"), /snapshot refused: persisted restore-failure marker present/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("backup: when the marker cannot be persisted the failure is logged and tmp files cleaned", async () => {
  const dir = await tempDir("blud-backup-markerfail-");
  try {
    const logs: string[] = [];
    const backup = new GithubBackup({
      config: parseBackupConfig(BACKUP_ENV),
      files: [{ name: "blud.db", path: join(dir, "blud.db") }],
      log: (m) => logs.push(m),
      fetchFn: (async (_url: string, init: { headers?: Record<string, string> } = {}) => {
        if (String(init.headers?.accept).includes("raw")) {
          // A directory lands where the marker file must be renamed to,
          // so persisting the marker fails after the restore does.
          await mkdir(join(dir, ".blud-restore-blocked.json"));
          return new Response("garbage, not a snapshot", { status: 200 });
        }
        return Response.json({ sha: "sha-9" });
      }) as typeof fetch,
      env: {}
    });
    await backup.restoreIfEmpty();
    assert.equal(backup.status().blocked, true, "snapshots stay blocked in-process");
    assert.match(logs.join("\n"), /could not persist restore-blocked marker/);
    assert.match(logs.join("\n"), /BLOCKING snapshots/);
    const leftovers = (await readdir(dir)).filter((name) => name.includes(".restore-"));
    assert.deepEqual(leftovers, [], "the failed atomic write removed its tmp file");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("backup: workspace collection failure never loses the database snapshot", async () => {
  const dir = await tempDir("blud-backup-wsfail-");
  const workspace = await tempDir("blud-backup-ws-");
  try {
    makeDbFile(join(dir, "blud.db"), "chat-state");
    await writeFile(join(workspace, "note.txt"), "hello");
    const config: BackupConfig = { ...parseBackupConfig(BACKUP_ENV) };
    Object.defineProperty(config, "filesMaxBytes", {
      get() {
        throw new Error("config exploded");
      }
    });
    const puts: { content: string }[] = [];
    const logs: string[] = [];
    const backup = new GithubBackup({
      config,
      files: [{ name: "blud.db", path: join(dir, "blud.db") }],
      log: (m) => logs.push(m),
      workspaceDir: workspace,
      fetchFn: (async (_url: string, init: { method?: string; body?: string } = {}) => {
        if ((init.method ?? "GET") === "PUT") {
          puts.push(JSON.parse(init.body ?? "{}") as { content: string });
          return Response.json({ content: { sha: "sha-new" } }, { status: 201 });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
      env: {}
    });
    assert.equal(await backup.snapshotNow(true), true, "the database snapshot still lands");
    assert.match(logs.join("\n"), /workspace file collection failed \(config exploded\); snapshotting databases only/);
    assert.equal(puts.length, 1);
    const bundle = unpackBundle(decryptSnapshot(Buffer.from(puts[0]?.content ?? "", "base64"), BACKUP_KEY));
    assert.ok(bundle.files.has("blud.db"));
    assert.equal(bundle.workspaceFiles.size, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------- connections */

const CONNECTIONS_SCHEMA =
  "CREATE TABLE connections (account_id TEXT NOT NULL, provider TEXT NOT NULL, token TEXT NOT NULL, " +
  "login TEXT NOT NULL, scopes TEXT NOT NULL DEFAULT '', connected_at TEXT NOT NULL, stale_at TEXT, " +
  "PRIMARY KEY (account_id, provider))";

function insertConnectionRow(path: string, accountId: string, token: string, login = "octo"): void {
  const raw = new DatabaseSync(path);
  try {
    raw
      .prepare(
        "INSERT INTO connections (account_id, provider, token, login, scopes, connected_at, stale_at) " +
          "VALUES (?, 'github', ?, ?, '', ?, NULL)"
      )
      .run(accountId, token, login, new Date().toISOString());
  } finally {
    raw.close();
  }
}

function storedToken(path: string, accountId: string): string {
  const raw = new DatabaseSync(path, { readOnly: true });
  try {
    return (
      raw.prepare("SELECT token FROM connections WHERE account_id = ?").get(accountId) as { token: string }
    ).token;
  } finally {
    raw.close();
  }
}

test("connections: corrupt ciphertext format is reported; a late plaintext row is encrypted on read", async () => {
  const dir = await tempDir("blud-connections-corrupt-");
  const path = join(dir, "connections.db");
  try {
    const connections = new Connections(path, { key: Buffer.alloc(32, 3) });
    // Rows that appear after construction (restored snapshot, manual insert).
    insertConnectionRow(path, "acct-corrupt", "enc:v1:only-one-part");
    insertConnectionRow(path, "acct-plain", "plain-token-value");
    assert.throws(() => connections.token("acct-corrupt", "github"), /corrupt \(bad encryption format\)/);
    assert.equal(connections.token("acct-plain", "github"), "plain-token-value");
    assert.ok(storedToken(path, "acct-plain").startsWith("enc:v1:"), "plaintext re-encrypted in place");
    assert.equal(connections.token("acct-plain", "github"), "plain-token-value", "and still decrypts");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("connections: a failing plaintext migration rolls back and fails construction", async () => {
  const dir = await tempDir("blud-connections-migrate-");
  const path = join(dir, "connections.db");
  try {
    const raw = new DatabaseSync(path);
    raw.exec(CONNECTIONS_SCHEMA);
    raw.exec(
      "CREATE TRIGGER block_migration BEFORE UPDATE ON connections " +
        "BEGIN SELECT RAISE(ABORT, 'migration blocked'); END"
    );
    raw.close();
    insertConnectionRow(path, "acct-legacy", "legacy-plain");
    assert.throws(() => new Connections(path, { key: Buffer.alloc(32, 3) }), /migration blocked/);
    assert.equal(storedToken(path, "acct-legacy"), "legacy-plain", "the row was not half-migrated");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("connections: migration stands even when the post-migration VACUUM cannot run", async () => {
  const dir = await tempDir("blud-connections-vacuum-");
  const path = join(dir, "connections.db");
  try {
    const raw = new DatabaseSync(path);
    raw.exec(CONNECTIONS_SCHEMA);
    // An expression index over a function this process does not register:
    // VACUUM's rebuild cannot evaluate it, so the vacuum fails outright.
    const register = (
      raw as unknown as {
        function(name: string, options: { deterministic: boolean }, fn: (x: number) => number): void;
      }
    ).function.bind(raw);
    register("blud_test_fn", { deterministic: true }, (x) => x);
    raw.exec("CREATE TABLE aux (x INTEGER); CREATE INDEX aux_fn ON aux (blud_test_fn(x)); INSERT INTO aux VALUES (1)");
    raw.close();
    insertConnectionRow(path, "acct-legacy", "legacy-plain");

    const connections = new Connections(path, { key: Buffer.alloc(32, 3) });
    assert.ok(storedToken(path, "acct-legacy").startsWith("enc:v1:"), "rows are ciphertext either way");
    assert.equal(connections.token("acct-legacy", "github"), "legacy-plain");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------- connectors */

test("connectors: unknown entry, unreadable stored credential, vanished row", async () => {
  const dir = await tempDir("blud-connectors-edges-");
  const path = join(dir, "connections.db");
  try {
    const connections = new Connections(path, { key: Buffer.alloc(32, 4) });
    const logs: string[] = [];
    const service = new ConnectorService({
      connections,
      env: {},
      verifyGitHubToken: async () => ({ login: "octo", scopes: [] }),
      log: (m) => logs.push(m)
    });
    assert.throws(
      () => service.entry("acct-1", "nope" as never),
      (error: unknown) =>
        error instanceof ConnectorServiceError && error.status === 404 && error.code === "connector_unknown"
    );

    insertConnectionRow(path, "acct-1", "enc:v1:broken", "octocat");
    const result = await service.test("acct-1", "github");
    assert.equal(result.ok, false);
    assert.equal(result.stale, true);
    assert.equal(result.needsReconnect, true);
    assert.equal(result.code, "github_reconnect");
    assert.equal(result.accountLabel, "octocat");
    assert.match(result.message ?? "", /needs to be reconnected in Settings/);
    assert.match(logs.join("\n"), /stored credential unreadable/);
    assert.equal(connections.get("acct-1", "github")?.stale, true, "the row is marked stale");

    // The row vanishes between the status read and the token read
    // (concurrent disconnect): a 409, not a crash or a false ok.
    const vanished = new ConnectorService({
      connections: {
        get: () => ({
          provider: "github",
          login: "octo",
          scopes: [],
          connectedAt: new Date().toISOString(),
          stale: false,
          needsReconnect: false
        }),
        token: () => undefined
      } as unknown as Connections,
      env: {},
      verifyGitHubToken: async () => ({ login: "octo", scopes: [] })
    });
    await assert.rejects(
      vanished.test("acct-1", "github"),
      (error: unknown) =>
        error instanceof ConnectorServiceError &&
        error.status === 409 &&
        error.code === "connector_not_connected" &&
        /just disconnected/.test(error.message)
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("connectors: GitHub unreachable at test is classified; DB errors are not masked", async () => {
  const dir = await tempDir("blud-connectors-unreachable-");
  const path = join(dir, "connections.db");
  try {
    const connections = new Connections(path, { key: Buffer.alloc(32, 5) });
    const unreachable = new ConnectorService({
      connections,
      env: {},
      verifyGitHubToken: async () => {
        throw new Error("socket hang up");
      }
    });
    // Paste connect refuses before any verification is attempted.
    await assert.rejects(
      unreachable.connect("acct-1", "github", { token: "ghp_example" }),
      (error: unknown) =>
        error instanceof ConnectorServiceError &&
        error.status === 410 &&
        error.code === "oauth_only"
    );
    assert.equal(connections.get("acct-1", "github"), undefined, "nothing persisted on refusal");
    // A wired credential whose re-verification cannot reach GitHub
    // is a classified, retryable failure — not stale, not a crash.
    connections.set("acct-1", "github", "ghp_example", "octo", []);
    const unreachableTest = await unreachable.test("acct-1", "github");
    assert.equal(unreachableTest.ok, false);
    assert.equal(unreachableTest.code, "github_unreachable");
    assert.equal(unreachableTest.retryable, true);
    assert.equal(unreachableTest.stale, false);

    // A storage failure while recording a successful re-verification is
    // an internal error, not a connector verdict: it propagates as-is.
    connections.set("acct-1", "github", "ghp_example", "octo", []);
    const raw = new DatabaseSync(path);
    raw.exec(
      "CREATE TRIGGER block_connector_update BEFORE UPDATE ON connections " +
        "BEGIN SELECT RAISE(ABORT, 'db exploded'); END"
    );
    raw.close();
    const service = new ConnectorService({
      connections,
      env: {},
      verifyGitHubToken: async () => ({ login: "octo", scopes: [] })
    });
    await assert.rejects(service.test("acct-1", "github"), /db exploded/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------- push */

interface FakeHttpsCall {
  options: Record<string, unknown>;
  body?: Buffer;
}

/** A node:https request stand-in that answers with `status` on end(). */
function fakeHttpsRequest(
  status: number,
  mode: "respond" | "request-error" | "response-error" = "respond"
): { request: never; calls: FakeHttpsCall[] } {
  const calls: FakeHttpsCall[] = [];
  const request = (options: Record<string, unknown>, callback: (res: unknown) => void) => {
    const call: FakeHttpsCall = { options };
    calls.push(call);
    const req = new EventEmitter() as EventEmitter & { end(body: Buffer): void };
    req.end = (body: Buffer) => {
      call.body = body;
      queueMicrotask(() => {
        if (mode === "request-error") {
          req.emit("error", new Error("connect ECONNRESET"));
          return;
        }
        const res = new EventEmitter() as EventEmitter & { statusCode: number; resume(): void };
        res.statusCode = status;
        res.resume = () => undefined;
        callback(res);
        queueMicrotask(() => {
          if (mode === "response-error") res.emit("error", new Error("response aborted"));
          else res.emit("end");
        });
      });
    };
    return req;
  };
  return { request: request as never, calls };
}

const pushInit = {
  method: "POST",
  headers: { "content-type": "application/octet-stream" },
  body: Buffer.from("encrypted-payload"),
  signal: AbortSignal.timeout(5000)
};

test("push pinned delivery: resolves once, dials only the validated address, keeps SNI identity", async () => {
  const { request, calls } = fakeHttpsRequest(201);
  const lookedUp: string[] = [];
  const fetchImpl = createPinnedPushFetch({
    lookup: async (host) => {
      lookedUp.push(host);
      return [
        { address: "93.184.215.14", family: 4 },
        { address: "2606:2800:21f:cb07:6820:80da:af6b:8b2c", family: 6 }
      ];
    },
    request
  });
  const result = await fetchImpl("https://push.example.com:8443/sub/abc?x=1", pushInit);
  assert.deepEqual(result, { status: 201 });
  assert.deepEqual(lookedUp, ["push.example.com"], "one resolution, for the endpoint host");
  assert.equal(calls.length, 1);
  const options = calls[0]?.options ?? {};
  assert.equal(options.hostname, "push.example.com");
  assert.equal(options.servername, "push.example.com", "cert identity stays the hostname");
  assert.equal(options.port, 8443);
  assert.equal(options.path, "/sub/abc?x=1");
  assert.equal(options.method, "POST");
  assert.equal(options.agent, false);
  assert.equal(options.rejectUnauthorized, true);
  assert.equal(
    (options.headers as Record<string, string>)["content-length"],
    String(pushInit.body.length)
  );
  assert.deepEqual(calls[0]?.body, pushInit.body);

  // The lookup handed to node:https can only ever answer the pinned
  // address, in every callback shape Node uses.
  const lookup = options.lookup as (
    host: string,
    optionsOrCallback: unknown,
    callback?: unknown
  ) => void;
  const pinned = { address: "93.184.215.14", family: 4 };
  await new Promise<void>((resolve, reject) => {
    lookup("push.example.com", { all: true }, (err: Error | null, addresses: unknown) => {
      try {
        assert.equal(err, null);
        assert.deepEqual(addresses, [pinned]);
        resolve();
      } catch (error) {
        reject(error as Error);
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    lookup("push.example.com", {}, (err: Error | null, address: unknown, family: unknown) => {
      try {
        assert.equal(err, null);
        assert.equal(address, pinned.address);
        assert.equal(family, 4);
        resolve();
      } catch (error) {
        reject(error as Error);
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    lookup("push.example.com", (err: Error | null, address: unknown, family: unknown) => {
      try {
        assert.equal(err, null);
        assert.equal(address, pinned.address);
        assert.equal(family, 4);
        resolve();
      } catch (error) {
        reject(error as Error);
      }
    });
  });
});

test("push pinned delivery: IP literals skip DNS and SNI; mixed answers and socket errors fail", async () => {
  const literal = fakeHttpsRequest(410);
  const fetchLiteral = createPinnedPushFetch({
    lookup: async () => {
      throw new Error("DNS must not run for an IP literal");
    },
    request: literal.request
  });
  assert.deepEqual(await fetchLiteral("https://93.184.215.14/push", pushInit), { status: 410 });
  assert.equal(literal.calls[0]?.options.port, 443);
  assert.equal(literal.calls[0]?.options.servername, undefined);

  // One private address in the answer poisons the whole resolution.
  const mixed = fakeHttpsRequest(201);
  const fetchMixed = createPinnedPushFetch({
    lookup: async () => [
      { address: "93.184.215.14", family: 4 },
      { address: "10.0.0.5", family: 4 }
    ],
    request: mixed.request
  });
  await assert.rejects(fetchMixed("https://push.example.com/push", pushInit), /host must be public/);
  assert.equal(mixed.calls.length, 0, "nothing dialled");

  const reqError = fakeHttpsRequest(201, "request-error");
  await assert.rejects(
    createPinnedPushFetch({
      lookup: async () => [{ address: "93.184.215.14", family: 4 }],
      request: reqError.request
    })("https://push.example.com/push", pushInit),
    /ECONNRESET/
  );
  const resError = fakeHttpsRequest(201, "response-error");
  await assert.rejects(
    createPinnedPushFetch({
      lookup: async () => [{ address: "93.184.215.14", family: 4 }],
      request: resError.request
    })("https://push.example.com/push", pushInit),
    /response aborted/
  );
});

/* -------------------------------------------------------------- rate limit */

test("rate limiter: an expired window is forgotten on check, not counted", () => {
  let now = 1_000_000;
  const limiter = new RateLimiter(() => now);
  assert.equal(limiter.hit("login:a@example.com", 1, 1000).allowed, true);
  assert.equal(limiter.check("login:a@example.com", 1).allowed, false);
  now += 1001;
  assert.deepEqual(limiter.check("login:a@example.com", 1), { allowed: true, retryAfterMs: 0 });
  assert.equal(limiter.size, 0, "the expired window was dropped");
  assert.equal(limiter.hit("login:a@example.com", 1, 1000).allowed, true, "a fresh window starts");
});

test("turn gate: releasing one of two holds for a key frees exactly one slot", () => {
  const gate = new TurnGate(10, 2);
  const first = gate.acquire("acct-1");
  const second = gate.acquire("acct-1");
  assert.ok(first && second);
  assert.equal(gate.acquire("acct-1"), null, "per-key cap reached");
  first();
  assert.equal(gate.activeTurns, 1);
  const third = gate.acquire("acct-1");
  assert.ok(third, "the freed slot can be taken again");
  assert.equal(gate.activeTurns, 2);
  second();
  third();
  third();
  assert.equal(gate.activeTurns, 0, "double release does not go negative");
});

/* -------------------------------------------------------------------- smtp */

interface SmtpServerHandle {
  port: number;
  close(): Promise<void>;
}

async function startSmtpServer(
  onSocket: (socket: Socket) => void,
  port = 0
): Promise<SmtpServerHandle> {
  const sockets = new Set<Socket>();
  const server: NetServer = createNetServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    onSocket(socket);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return {
    port: (server.address() as AddressInfo).port,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

const smtpMail = { to: "user@example.com", subject: "code", text: "123456" };
const smtpConfigFor = (port: number, timeoutMs = 2000): SmtpConfig => ({
  host: "127.0.0.1",
  port,
  user: "mailer",
  pass: "secret",
  from: "blud <mailer@example.com>",
  timeoutMs
});

test("smtp: an oversized reply is refused instead of buffered without bound", async () => {
  const server = await startSmtpServer((socket) => {
    socket.write("220-" + "x".repeat(70 * 1024));
  });
  try {
    await assert.rejects(sendMail(smtpConfigFor(server.port), smtpMail), /SMTP reply exceeded 65536 bytes/);
  } finally {
    await server.close();
  }
});

test("smtp: a connection reset mid-conversation fails the send", async () => {
  const server = await startSmtpServer((socket) => {
    socket.write("220 fake.example ready\r\n");
    socket.once("data", () => {
      socket.resetAndDestroy();
    });
  });
  try {
    await assert.rejects(sendMail(smtpConfigFor(server.port), smtpMail), /ECONNRESET|closed the connection/);
  } finally {
    await server.close();
  }
});

test("smtp: a silent implicit-TLS endpoint hits the connect timeout", async (t) => {
  let server: SmtpServerHandle;
  try {
    // Port 465 is what selects implicit TLS; the server accepts TCP and
    // then never speaks, so the handshake cannot complete.
    server = await startSmtpServer(() => undefined, 465);
  } catch (error) {
    return t.skip("cannot bind port 465 here: " + (error as NodeJS.ErrnoException).code);
  }
  try {
    const started = Date.now();
    await assert.rejects(sendMail(smtpConfigFor(465, 200), smtpMail), /SMTP timed out after 200 ms/);
    assert.ok(Date.now() - started < 5000, "connect timeout fired promptly");
  } finally {
    await server.close();
  }
});

/* ---------------------------------------------------------------- supabase */

function es256Fixture(kid: string, base: string): { token: string; jwk: Record<string, unknown> } {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" }) as {
    publicKey: KeyObject;
    privateKey: KeyObject;
  };
  const jwk = {
    ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>),
    kid,
    alg: "ES256",
    use: "sig"
  };
  const head = Buffer.from(JSON.stringify({ alg: "ES256", typ: "JWT", kid })).toString("base64url");
  const body = Buffer.from(
    JSON.stringify({
      iss: base + "/auth/v1",
      aud: "authenticated",
      exp: Math.floor(Date.now() / 1000) + 3600,
      sub: "google-sub-9",
      email: "Person@Example.com",
      app_metadata: { provider: "google" },
      user_metadata: { email_verified: true }
    })
  ).toString("base64url");
  const signature = cryptoSign("sha256", Buffer.from(head + "." + body), {
    key: privateKey,
    dsaEncoding: "ieee-p1363"
  }).toString("base64url");
  return { token: head + "." + body + "." + signature, jwk };
}

test("supabase: JWKS bodies over the cap are unverified, streamed or body-less", async () => {
  const originalFetch = globalThis.fetch;
  try {
    // Streamed, no declared length: the cap trips mid-read.
    const streamedBase = "https://streamed-cap.supabase.co";
    const streamed = es256Fixture("kid-streamed-cap", streamedBase);
    globalThis.fetch = (async () => {
      let sent = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          sent += 1;
          if (sent > 3) controller.close();
          else controller.enqueue(new Uint8Array(200 * 1024).fill(0x61));
        }
      });
      return new Response(stream, { status: 200 });
    }) as typeof fetch;
    assert.equal(await verifySupabaseToken(streamed.token, streamedBase), null);

    // Body-less response whose text is over the cap.
    const textBase = "https://text-cap.supabase.co";
    const text = es256Fixture("kid-text-cap", textBase);
    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: null,
        text: async () => "x".repeat(256 * 1024 + 1)
      }) as unknown as Response) as typeof fetch;
    assert.equal(await verifySupabaseToken(text.token, textBase), null);

    // Body-less response with a real JWKS: verification succeeds.
    const okBase = "https://text-ok.supabase.co";
    const ok = es256Fixture("kid-text-ok", okBase);
    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: null,
        text: async () => JSON.stringify({ keys: [ok.jwk] })
      }) as unknown as Response) as typeof fetch;
    assert.deepEqual(await verifySupabaseToken(ok.token, okBase), {
      sub: "google-sub-9",
      email: "person@example.com"
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/* --------------------------------------------------------------- user-data */

test("pdf extraction: an endstream before the first stream is skipped, not parsed as one", () => {
  const pdf = Buffer.from(
    "%PDF-1.4\nendstream\nstream\n(Hello) Tj\nendstream\n",
    "latin1"
  );
  assert.equal(extractPdfText(pdf), "Hello");
});

test("pdf extraction: an unterminated literal string ends that stream's text", () => {
  const pdf = Buffer.from(
    "%PDF-1.4\nstream\n(Good) Tj (never closed\nendstream\n",
    "latin1"
  );
  assert.equal(extractPdfText(pdf), "Good");
});

/* ------------------------------------------------- purge-legacy-shares.mjs */

function purgeScript(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i += 1) {
    const candidate = join(dir, "scripts", "purge-legacy-shares.mjs");
    if (existsSync(candidate)) return candidate;
    dir = dirname(dir);
  }
  throw new Error("purge-legacy-shares.mjs not found above " + import.meta.url);
}

interface PurgeRun {
  code: number;
  stdout: string;
  stderr: string;
}

async function runPurge(
  args: string[],
  options: { env?: Record<string, string>; command?: string; commandArgs?: string[] } = {}
): Promise<PurgeRun> {
  try {
    const { stdout, stderr } = await execFileAsync(
      options.command ?? process.execPath,
      options.commandArgs ?? [purgeScript(), ...args],
      { env: { ...process.env, ...(options.env ?? {}) } }
    );
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return { code: failure.code ?? 1, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
  }
}

async function seedShares(root: string): Promise<string> {
  await mkdir(join(root, "training"), { recursive: true });
  const path = join(root, "training", "shares.jsonl");
  await writeFile(
    path,
    JSON.stringify({ id: "share_1", accountId: "acct_1", prompt: "keep", reply: "kept" }) +
      "\n" +
      JSON.stringify({ id: "share_legacy", prompt: "old", reply: "no account" }) +
      "\n"
  );
  return path;
}

test("purge-legacy-shares: --help prints usage, unknown arguments exit 2", async () => {
  for (const flag of ["--help", "-h"]) {
    const run = await runPurge([flag]);
    assert.equal(run.code, 0, flag);
    assert.match(run.stdout, /usage: node scripts\/purge-legacy-shares\.mjs --data <dir> \[--dry-run\]/);
  }
  const bad = await runPurge(["--bogus"]);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /unknown argument: --bogus/);
  assert.match(bad.stderr, /usage:/);
});

test("purge-legacy-shares: a tmp path blocked by a directory fails without touching the file", async () => {
  const root = await tempDir("blud-purge-tmp-");
  try {
    const path = await seedShares(root);
    const before = await readFile(path, "utf8");
    // The shell creates a directory at the exact tmp path the script
    // will use (path + ".tmp-" + pid; exec preserves the pid), so the
    // atomic rewrite cannot start and its cleanup cannot unlink a dir.
    const run = await runPurge([], {
      command: "sh",
      commandArgs: [
        "-c",
        'mkdir "$1.tmp-$$" && shift && exec "$@"',
        "sh",
        path,
        process.execPath,
        purgeScript(),
        "--data",
        root
      ]
    });
    assert.notEqual(run.code, 0);
    assert.match(run.stderr, /EISDIR/);
    assert.equal(await readFile(path, "utf8"), before, "the original file is untouched");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("purge-legacy-shares: a platform that refuses directory fsync still purges", async (t) => {
  if (process.platform !== "linux") return t.skip("LD_PRELOAD shim is Linux-only");
  const root = await tempDir("blud-purge-fsync-");
  try {
    const shimSource = join(root, "nodirsync.c");
    const shim = join(root, "nodirsync.so");
    await writeFile(
      shimSource,
      [
        "#define _GNU_SOURCE",
        "#include <sys/stat.h>",
        "#include <errno.h>",
        "#include <dlfcn.h>",
        "int fsync(int fd) {",
        "  struct stat st;",
        "  if (fstat(fd, &st) == 0 && S_ISDIR(st.st_mode)) { errno = EINVAL; return -1; }",
        "  int (*real_fsync)(int) = dlsym(RTLD_NEXT, \"fsync\");",
        "  return real_fsync(fd);",
        "}",
        ""
      ].join("\n")
    );
    try {
      await execFileAsync("cc", ["-shared", "-fPIC", "-o", shim, shimSource, "-ldl"]);
    } catch {
      return t.skip("no C compiler to build the fsync shim");
    }
    // Prove the shim really makes directory fsync fail in a Node child;
    // otherwise the purge below would prove nothing.
    const probe = await execFileAsync(
      process.execPath,
      [
        "-e",
        "const fs=require('node:fs');const fd=fs.openSync(process.argv[1],'r');" +
          "try{fs.fsyncSync(fd);console.log('ok')}catch(e){console.log(e.code)}",
        root
      ],
      { env: { ...process.env, LD_PRELOAD: shim } }
    );
    if (!probe.stdout.includes("EINVAL")) return t.skip("LD_PRELOAD shim did not take effect");

    const dataDir = join(root, "data");
    const path = await seedShares(dataDir);
    const run = await runPurge(["--data", dataDir], { env: { LD_PRELOAD: shim } });
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, /kept 1, removed 1/);
    const kept = await readFile(path, "utf8");
    assert.match(kept, /share_1/);
    assert.doesNotMatch(kept, /share_legacy/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
