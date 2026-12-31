/**
 * Connect-once persistence: urgent credential-change snapshots,
 * restore-never-clobbers, and multi-user isolation. Regression
 * suite for the Dec 2026 loss (Linear/Trello/Calendly connected,
 * host suspended before the next periodic snapshot, restore
 * resurrected the pre-connect generation).
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, utimes } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  Agent,
  EchoModel,
  FileStore,
  ToolRegistry,
  loadConfig,
  registerConnectorTools,
  type ConnectorFetch
} from "@blud/core";
import { SkillRegistry } from "@blud/skills";
import { Accounts } from "@blud/runtime/accounts.js";
import { GithubBackup, parseBackupConfig } from "@blud/runtime/backup.js";
import { ChannelRegistry } from "@blud/runtime/channel-registry.js";
import { Connections } from "@blud/runtime/connections.js";
import { createRuntimeServer, type ServerDeps } from "@blud/runtime/server.js";
import { Scheduler } from "@blud/core/scheduler.js";

const KEY = Buffer.alloc(32, 7).toString("base64");
const ENV = {
  BLUD_BACKUP_GITHUB_REPO: "owner/example-backups",
  BLUD_BACKUP_GITHUB_TOKEN: "test-token",
  BLUD_BACKUP_KEY: KEY
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 1000; i += 1) {
    if (check()) return;
    await sleep(10);
  }
  assert.fail("timed out waiting for " + what);
}

/** Two-user connections/accounts stand-ins: rows keyed by account. */
function makeDb(path: string, rows: [string, string][]): void {
  const db = new DatabaseSync(path);
  db.exec("create table t (account text, v text)");
  for (const [account, v] of rows) db.prepare("insert into t values (?, ?)").run(account, v);
  db.close();
}
function setRow(path: string, account: string, v: string): void {
  const db = new DatabaseSync(path);
  db.prepare("delete from t where account = ?").run(account);
  db.prepare("insert into t values (?, ?)").run(account, v);
  db.close();
}
function readRows(path: string): [string, string][] {
  const db = new DatabaseSync(path, { readOnly: true });
  const rows = db.prepare("select account, v from t order by account").all() as {
    account: string;
    v: string;
  }[];
  db.close();
  return rows.map((row) => [row.account, row.v]);
}

function fakeGithub() {
  const state = {
    blob: undefined as Buffer | undefined,
    sha: undefined as string | undefined,
    puts: 0,
    failPuts: 0,
    putDelayMs: 0
  };
  let version = 0;
  const fetchFn = (async (_url: string, init: any = {}) => {
    if ((init.method ?? "GET") === "PUT") {
      if (state.putDelayMs) await sleep(state.putDelayMs);
      if (state.failPuts > 0) {
        state.failPuts -= 1;
        return new Response("boom", { status: 500 });
      }
      const body = JSON.parse(init.body);
      state.puts += 1;
      state.blob = Buffer.from(body.content, "base64");
      state.sha = "sha-" + ++version;
      return Response.json({ content: { sha: state.sha } }, { status: 200 });
    }
    if (!state.blob) return new Response("not found", { status: 404 });
    if (String(init.headers.accept).includes("raw")) {
      return new Response(new Uint8Array(state.blob), { status: 200 });
    }
    return Response.json({ sha: state.sha, size: state.blob.length });
  }) as typeof fetch;
  return { state, fetchFn };
}

async function backupHarness() {
  const root = await mkdtemp(join(tmpdir(), "blud-persist-"));
  const accountsPath = join(root, "data", "accounts.db");
  const connectionsPath = join(root, "data", "connections.db");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(join(root, "data"), { recursive: true });
  const gh = fakeGithub();
  const logs: string[] = [];
  const make = () =>
    new GithubBackup({
      config: parseBackupConfig(ENV),
      files: [
        { name: "accounts.db", path: accountsPath },
        { name: "connections.db", path: connectionsPath }
      ],
      workspaceDir: join(root, "workspace"),
      log: (message) => logs.push(message),
      fetchFn: gh.fetchFn,
      urgentDebounceMs: 15,
      urgentMaxWaitMs: 40,
      urgentRetryMs: 15
    });
  return {
    root,
    accountsPath,
    connectionsPath,
    gh,
    logs,
    make,
    close: () => rm(root, { recursive: true, force: true })
  };
}

test("urgent snapshot bypasses min-interval and coalesces a connect burst", async () => {
  const h = await backupHarness();
  try {
    makeDb(h.accountsPath, [["user-a", "a"], ["user-b", "b"]]);
    makeDb(h.connectionsPath, [["user-a", "linear-1"]]);
    const backup = h.make();
    assert.equal(await backup.snapshotNow(true), true);
    assert.equal(h.gh.state.puts, 1);
    // Both users connect seconds after that snapshot (inside the
    // 5-minute min-interval that used to drop the prompt snapshot).
    setRow(h.connectionsPath, "user-a", "linear-1+trello-1");
    backup.requestSnapshot("connect:trello");
    setRow(h.connectionsPath, "user-b", "calendly-1");
    backup.requestSnapshot("connect:calendly");
    backup.requestSnapshot("connect:calendly");
    assert.equal(backup.status().snapshotPending, true);
    await until(() => h.gh.state.puts === 2, "one coalesced urgent snapshot");
    await sleep(80);
    assert.equal(h.gh.state.puts, 2, "burst coalesced into a single upload");
    // Unchanged state: urgent request costs zero egress.
    backup.requestSnapshot("test:linear");
    await sleep(80);
    assert.equal(h.gh.state.puts, 2, "skip-unchanged: no upload when nothing changed");
    backup.stop();
  } finally {
    await h.close();
  }
});

test("urgent snapshot retries after failure instead of waiting for periodic", async () => {
  const h = await backupHarness();
  try {
    makeDb(h.accountsPath, [["user-a", "a"]]);
    makeDb(h.connectionsPath, [["user-a", "linear-1"]]);
    const backup = h.make();
    h.gh.state.failPuts = 2;
    backup.requestSnapshot("connect:linear");
    await until(() => h.gh.state.puts === 1, "retry eventually uploads");
    assert.ok(h.logs.some((line) => line.includes("urgent snapshot (connect:linear) failed; retry")));
    backup.stop();
  } finally {
    await h.close();
  }
});

test("credential change during an in-flight snapshot queues a follow-up", async () => {
  const h = await backupHarness();
  try {
    makeDb(h.accountsPath, [["user-a", "a"], ["user-b", "b"]]);
    makeDb(h.connectionsPath, [["user-a", "linear-1"]]);
    const backup = h.make();
    h.gh.state.putDelayMs = 400;
    const first = backup.snapshotNow(true);
    await sleep(20); // snapshot has read the DBs, upload in flight
    setRow(h.connectionsPath, "user-b", "trello-1");
    backup.requestSnapshot("connect:trello");
    assert.equal(await first, true);
    await until(() => h.gh.state.puts === 2, "follow-up snapshot after in-flight one");
    backup.stop();
    // The follow-up generation is the one a fresh host restores.
    await rm(h.connectionsPath);
    await rm(h.accountsPath);
    await h.make().restoreIfEmpty();
    assert.deepEqual(readRows(h.connectionsPath), [
      ["user-a", "linear-1"],
      ["user-b", "trello-1"]
    ]);
  } finally {
    await h.close();
  }
});

test("multi-user: interleaved connect/refresh, wipe, restore preserves both users", async () => {
  const h = await backupHarness();
  try {
    makeDb(h.accountsPath, [["user-a", "session-a"], ["user-b", "session-b"]]);
    makeDb(h.connectionsPath, []);
    const backup = h.make();
    // Interleaved: A connects, B connects, A refreshes (rotated
    // token), B signs in on another device (new session row state).
    setRow(h.connectionsPath, "user-a", "linear-token-1");
    backup.requestSnapshot("connect:linear");
    setRow(h.connectionsPath, "user-b", "spotify-token-1");
    backup.requestSnapshot("connect:spotify");
    await until(() => h.gh.state.puts === 1, "first urgent snapshot");
    setRow(h.connectionsPath, "user-a", "linear-token-2-refreshed");
    backup.requestSnapshot("credential-refresh");
    setRow(h.accountsPath, "user-b", "session-b+session-b-phone");
    backup.requestSnapshot("session-issued");
    await until(() => h.gh.state.puts === 2, "second urgent snapshot");
    backup.stop();
    // Host move: fresh disk, restore from snapshot only.
    await rm(h.accountsPath);
    await rm(h.connectionsPath);
    await h.make().restoreIfEmpty();
    assert.deepEqual(readRows(h.connectionsPath), [
      ["user-a", "linear-token-2-refreshed"],
      ["user-b", "spotify-token-1"]
    ]);
    assert.deepEqual(readRows(h.accountsPath), [
      ["user-a", "session-a"],
      ["user-b", "session-b+session-b-phone"]
    ]);
  } finally {
    await h.close();
  }
});

test("restore never clobbers present local databases (newer or older)", async () => {
  const h = await backupHarness();
  try {
    makeDb(h.accountsPath, [["user-a", "a"]]);
    makeDb(h.connectionsPath, [["user-a", "linear-1"]]);
    const backup = h.make();
    assert.equal(await backup.snapshotNow(true), true);
    backup.stop();
    // Local volume moved on: user B connected locally after the
    // snapshot. Restore (e.g. redeploy on the same volume) must
    // keep B — no cross-user clobber from the older generation.
    setRow(h.connectionsPath, "user-b", "trello-1");
    setRow(h.accountsPath, "user-b", "session-b");
    await h.make().restoreIfEmpty();
    assert.deepEqual(readRows(h.connectionsPath), [
      ["user-a", "linear-1"],
      ["user-b", "trello-1"]
    ]);
    assert.ok(h.logs.some((line) => line.includes("keeping local connections.db")));
    // Even when local mtimes look older than the snapshot (volume
    // copy preserving timestamps), present databases are kept.
    const past = new Date(Date.now() - 86_400_000);
    await utimes(h.connectionsPath, past, past);
    await utimes(h.accountsPath, past, past);
    h.logs.length = 0;
    await h.make().restoreIfEmpty();
    assert.deepEqual(readRows(h.connectionsPath), [
      ["user-a", "linear-1"],
      ["user-b", "trello-1"]
    ]);
    assert.ok(
      h.logs.some((line) => line.includes("snapshot is newer but present local databases are never overwritten"))
    );
  } finally {
    await h.close();
  }
});

test("accounts: sliding renewal on any authenticated use, per user", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-acct-renew-"));
  try {
    const path = join(root, "accounts.db");
    const accounts = new Accounts(path);
    // Seed two verified users + sessions directly, one near expiry.
    const db = new DatabaseSync(path);
    const { createHash } = await import("node:crypto");
    const sha = (v: string) => createHash("sha256").update(v).digest("hex");
    const soon = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
    const far = new Date(Date.now() + 29 * 24 * 3600 * 1000).toISOString();
    for (const [id, email, token, expires] of [
      ["u-a", "a@example.com", "token-a", soon],
      ["u-b", "b@example.com", "token-b", far]
    ] as const) {
      db.prepare(
        "insert into accounts (id, email, password_hash, email_verified, created_at) values (?, ?, 'x', 1, ?)"
      ).run(id, email, new Date().toISOString());
      db.prepare(
        "insert into sessions (token_hash, account_id, created_at, expires_at, revoked_at) values (?, ?, ?, ?, NULL)"
      ).run(sha(token), id, new Date().toISOString(), expires);
    }
    db.close();
    assert.equal(accounts.authenticate("token-a")?.id, "u-a");
    assert.equal(accounts.authenticate("token-b")?.id, "u-b");
    const check = new DatabaseSync(path, { readOnly: true });
    const rows = check
      .prepare("select account_id, expires_at from sessions order by account_id")
      .all() as { account_id: string; expires_at: string }[];
    check.close();
    // A renewed to ~30d; B (plenty of life) untouched.
    assert.ok(Date.parse(rows[0].expires_at) > Date.now() + 29 * 24 * 3600 * 1000);
    assert.equal(rows[1].expires_at, far);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------- HTTP wiring */

function spotifyFetch(): ConnectorFetch {
  const reply = (url: string, json: unknown) => {
    const text = JSON.stringify(json);
    return { url, status: 200, contentType: "application/json", text, truncated: false, bytes: text.length };
  };
  return async (url) => {
    if (url === "https://accounts.spotify.com/api/token") {
      return reply(url, { access_token: "spot-access", refresh_token: "spot-refresh", expires_in: 3600 });
    }
    if (url === "https://accounts.spotify.com/api/token/revoke") return reply(url, {});
    if (url === "https://api.spotify.com/v1/me") return reply(url, { display_name: "Spot User", id: "spot1" });
    return { url, status: 404, contentType: "application/json", text: "{}", truncated: false, bytes: 2 };
  };
}

test("http: any user's sign-in/connect/disconnect/logout triggers prompt snapshot", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-persist-http-"));
  const store = new FileStore(join(root, "store"));
  await store.init();
  const config = {
    ...loadConfig({
      BLUD_API_KEY: "operator-key",
      BLUD_DATA_DIR: root,
      BLUD_WORKSPACE_DIR: join(root, "workspace"),
      SPOTIFY_OAUTH_CLIENT_ID: "cid",
      SPOTIFY_OAUTH_CLIENT_SECRET: "csecret"
    }),
    dataDir: root,
    workspaceDir: join(root, "workspace")
  };
  const connectorFetch = spotifyFetch();
  const tools = new ToolRegistry();
  registerConnectorTools(tools, connectorFetch);
  const skills = new SkillRegistry([]);
  const agent = new Agent({ config, store, tools, provider: new EchoModel(), skills });
  const sent: { email: string; code: string }[] = [];
  const events: string[] = [];
  const deps: ServerDeps = {
    config,
    store,
    agent,
    tools,
    skills,
    channels: new ChannelRegistry(store),
    adapters: new Map(),
    scheduler: new Scheduler(),
    consoleDir: join(root, "console"),
    log: () => undefined,
    sendVerificationCode: async (email, code) => {
      sent.push({ email, code });
    },
    sendPasswordResetCode: async (email, code) => {
      sent.push({ email, code });
    },
    connections: new Connections(join(root, "connections.db")),
    connectorFetch,
    onSessionIssued: () => events.push("session-issued"),
    onCredentialChanged: (reason) => events.push(reason)
  };
  const server = createRuntimeServer(deps);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const signUp = async (email: string): Promise<string> => {
    const register = await fetch(base + "/v1/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: "correct horse battery" })
    });
    assert.equal(register.status, 202);
    const verify = await fetch(base + "/v1/auth/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, code: sent.at(-1)?.code ?? "" })
    });
    assert.equal(verify.status, 200);
    // Session cookie: httpOnly, 30d, survives refresh/redeploy.
    const cookie = verify.headers.get("set-cookie") ?? "";
    assert.match(cookie, /blud_session=/);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Max-Age=2592000/);
    return ((await verify.json()) as { token: string }).token;
  };
  const connectSpotify = async (token: string): Promise<void> => {
    const start = await fetch(base + "/v1/connectors/spotify/oauth/start", {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: "{}"
    });
    assert.equal(start.status, 200);
    const { authorizeUrl } = (await start.json()) as { authorizeUrl: string };
    const state = new URL(authorizeUrl).searchParams.get("state") ?? "";
    const callback = await fetch(
      base + "/v1/connectors/spotify/oauth/callback?code=code-1&state=" + encodeURIComponent(state)
    );
    assert.equal(callback.status, 200);
  };
  try {
    const tokenA = await signUp("a@example.com");
    const tokenB = await signUp("b@example.com");
    assert.deepEqual(events, ["session-issued", "session-issued"], "sign-in snapshots for every user");

    await connectSpotify(tokenA);
    await connectSpotify(tokenB);
    // Store hook (connected:*) + route trigger (connect:*); the
    // snapshot debounce coalesces the pair into one upload.
    assert.deepEqual(events.slice(2), [
      "connected:spotify", "connect:spotify",
      "connected:spotify", "connect:spotify"
    ]);

    // Isolation: B disconnecting must not touch A's connection, and
    // both the disconnect and A's later test trigger snapshots.
    const disconnectB = await fetch(base + "/v1/connectors/spotify", {
      method: "DELETE",
      headers: { authorization: "Bearer " + tokenB }
    });
    assert.equal(disconnectB.status, 200);
    const catalogA = await fetch(base + "/v1/connectors", {
      headers: { authorization: "Bearer " + tokenA }
    });
    const entriesA = ((await catalogA.json()) as { connectors: { id: string; status: string }[] }).connectors;
    assert.equal(entriesA.find((entry) => entry.id === "spotify")?.status, "connected");
    const testA = await fetch(base + "/v1/connectors/spotify/test", {
      method: "POST",
      headers: { authorization: "Bearer " + tokenA, "content-type": "application/json" },
      body: "{}"
    });
    assert.equal(testA.status, 200);
    assert.ok(events.includes("disconnect:spotify"));
    assert.ok(events.includes("test:spotify"));

    // Another device/browser: same account signs in again, the
    // connection is simply there (server-side, per account).
    // Registration passwords must be reset via emailed code before
    // password login works (pre-registration guard); do that, then
    // sign in as the second device.
    const resetReq = await fetch(base + "/v1/auth/password-reset/request", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "a@example.com" })
    });
    assert.equal(resetReq.status, 200);
    const resetConfirm = await fetch(base + "/v1/auth/password-reset/confirm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "a@example.com",
        code: sent.at(-1)?.code ?? "",
        password: "correct horse battery"
      })
    });
    assert.equal(resetConfirm.status, 200);
    assert.equal(events.at(-1), "password-reset");
    const login = await fetch(base + "/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "a@example.com", password: "correct horse battery" })
    });
    assert.equal(login.status, 200);
    const tokenA2 = ((await login.json()) as { token: string }).token;
    const catalogA2 = await fetch(base + "/v1/connectors", {
      headers: { authorization: "Bearer " + tokenA2 }
    });
    const entriesA2 = ((await catalogA2.json()) as { connectors: { id: string; status: string }[] }).connectors;
    assert.equal(entriesA2.find((entry) => entry.id === "spotify")?.status, "connected");
    assert.equal(events.at(-1), "session-issued");

    const logout = await fetch(base + "/v1/auth/logout", {
      method: "POST",
      headers: { authorization: "Bearer " + tokenA2 }
    });
    assert.equal(logout.status, 204);
    assert.equal(events.at(-1), "logout");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});
