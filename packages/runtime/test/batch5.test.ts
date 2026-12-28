import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { Agent, EchoModel, FileStore, ToolRegistry, loadConfig, registerMemoryTools } from "@blud/core";
import { SkillRegistry } from "@blud/skills";
import { Accounts } from "@blud/runtime/accounts.js";
import { ChannelRegistry } from "@blud/runtime/channel-registry.js";
import { Connections } from "@blud/runtime/connections.js";
import { createRuntimeServer } from "@blud/runtime/server.js";
import { Scheduler } from "@blud/core/scheduler.js";

async function harness() {
  const root = await mkdtemp(join(tmpdir(), "blud-batch5-"));
  const store = new FileStore(join(root, "store"));
  await store.init();
  const config = {
    ...loadConfig({
      BLUD_API_KEY: "operator-key",
      BLUD_DATA_DIR: root,
      BLUD_WORKSPACE_DIR: join(root, "workspace"),
      BLUD_MODEL: "echo"
    }),
    dataDir: root,
    workspaceDir: join(root, "workspace")
  };
  const tools = new ToolRegistry();
  registerMemoryTools(tools);
  const skills = new SkillRegistry([]);
  const agent = new Agent({ config, store, tools, provider: new EchoModel(), skills });
  const scheduler = new Scheduler();
  const connections = new Connections(join(root, "connections.db"));
  const verifySent: { email: string; code: string }[] = [];
  const resetSent: { email: string; code: string }[] = [];
  const server = createRuntimeServer({
    config,
    store,
    agent,
    tools,
    skills,
    channels: new ChannelRegistry(store),
    adapters: new Map(),
    scheduler,
    connections,
    consoleDir: join(root, "console"),
    log: () => undefined,
    sendVerificationCode: async (email, code) => {
      verifySent.push({ email, code });
    },
    sendPasswordResetCode: async (email, code) => {
      resetSent.push({ email, code });
    },
    github: {
      startDeviceFlow: async () => {
        throw new Error("unused");
      },
      pollDeviceFlow: async () => ({ state: "pending" as const }),
      verifyToken: async () => ({ login: "octo", scopes: ["repo"] })
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const post = (path: string, body: unknown, token?: string) =>
    fetch(base + path, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
      body: JSON.stringify(body)
    });
  const register = async (email: string, password = "correct horse battery") => {
    const before = verifySent.length;
    const res = await post("/v1/auth/register", { email, password });
    assert.equal(res.status, 202);
    const verify = await post("/v1/auth/verify", { email, code: verifySent[before]?.code ?? "" });
    assert.equal(verify.status, 200);
    await verify.json();
    // Verification invalidates the pre-verification password
    // (pre-registration guard); set the real one via reset, then log in.
    const resetBefore = resetSent.length;
    assert.equal((await post("/v1/auth/password-reset/request", { email })).status, 200);
    assert.equal(
      (
        await post("/v1/auth/password-reset/confirm", {
          email,
          code: resetSent[resetBefore]?.code ?? "",
          password
        })
      ).status,
      200
    );
    const login = await post("/v1/auth/login", { email, password });
    assert.equal(login.status, 200);
    return (await login.json()) as { token: string; account: { id: string; email: string } };
  };
  return { root, store, agent, scheduler, connections, server, base, post, register, verifySent, resetSent };
}

test("password reset: enumeration-safe, revokes all sessions, new password works", async () => {
  const h = await harness();
  try {
    const { token } = await h.register("reset@example.com");
    const login = await h.post("/v1/auth/login", { email: "reset@example.com", password: "correct horse battery" });
    const secondToken = ((await login.json()) as { token: string }).token;

    // Unknown email and known email answer identically; only one mail goes out.
    const unknown = await h.post("/v1/auth/password-reset/request", { email: "nobody@example.com" });
    const known = await h.post("/v1/auth/password-reset/request", { email: "reset@example.com" });
    assert.equal(unknown.status, 200);
    assert.equal(known.status, 200);
    assert.deepEqual(await unknown.json(), await known.json());
    assert.equal(h.resetSent.length, 2); // forced reset at register + this one
    assert.equal(h.resetSent.at(-1)?.email, "reset@example.com");

    const wrong = await h.post("/v1/auth/password-reset/confirm", {
      email: "reset@example.com",
      code: h.resetSent.at(-1)?.code === "000000" ? "000001" : "000000",
      password: "brand new password"
    });
    assert.equal(wrong.status, 400);

    const confirm = await h.post("/v1/auth/password-reset/confirm", {
      email: "reset@example.com",
      code: h.resetSent.at(-1)?.code ?? "",
      password: "brand new password"
    });
    assert.equal(confirm.status, 200);

    // Both pre-reset sessions are revoked; old password is dead, new one works.
    for (const old of [token, secondToken]) {
      const me = await fetch(h.base + "/v1/auth/me", { headers: { authorization: "Bearer " + old } });
      assert.equal(me.status, 401);
    }
    const oldLogin = await h.post("/v1/auth/login", { email: "reset@example.com", password: "correct horse battery" });
    assert.equal(oldLogin.status, 401);
    const newLogin = await h.post("/v1/auth/login", { email: "reset@example.com", password: "brand new password" });
    assert.equal(newLogin.status, 200);

    // The code is single-use.
    const reuse = await h.post("/v1/auth/password-reset/confirm", {
      email: "reset@example.com",
      code: h.resetSent.at(-1)?.code ?? "",
      password: "another new password"
    });
    assert.equal(reuse.status, 400);
  } finally {
    await new Promise<void>((resolve) => h.server.close(() => resolve()));
    await rm(h.root, { recursive: true, force: true });
  }
});

test("password reset adds a password to a Google-only account (Accounts unit)", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-batch5-google-"));
  try {
    const accounts = new Accounts(join(root, "accounts.db"));
    const session = accounts.signInWithGoogle("gonly@example.com", "sub-1");
    assert.ok(session);
    assert.equal(accounts.details(session.account.id)?.hasPassword, false);
    assert.equal(accounts.details(session.account.id)?.sharing, false);
    const code = accounts.startPasswordReset("gonly@example.com");
    assert.ok(code);
    assert.equal(await accounts.resetPassword("gonly@example.com", code, "now i have one"), true);
    // The Google session was revoked by the reset; password login works.
    assert.equal(accounts.authenticate(session.token), null);
    assert.equal((await accounts.login("gonly@example.com", "now i have one")).ok, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("change password revokes other sessions; session list/revoke/revoke-all", async () => {
  const h = await harness();
  try {
    const { token } = await h.register("change@example.com");
    const login = await h.post("/v1/auth/login", { email: "change@example.com", password: "correct horse battery" });
    const otherToken = ((await login.json()) as { token: string }).token;
    const bearer = { authorization: "Bearer " + token };

    const list = await fetch(h.base + "/v1/account/sessions", { headers: bearer });
    assert.equal(list.status, 200);
    const sessions = ((await list.json()) as { sessions: { id: string; current: boolean }[] }).sessions;
    assert.equal(sessions.length, 2);
    assert.equal(sessions.filter((entry) => entry.current).length, 1);

    const wrong = await h.post(
      "/v1/account/password",
      { currentPassword: "not the password", newPassword: "shiny new password" },
      token
    );
    assert.equal(wrong.status, 401);

    const changed = await h.post(
      "/v1/account/password",
      { currentPassword: "correct horse battery", newPassword: "shiny new password" },
      token
    );
    assert.equal(changed.status, 200);
    // Current session survives, the other is revoked.
    assert.equal((await fetch(h.base + "/v1/auth/me", { headers: bearer })).status, 200);
    assert.equal(
      (await fetch(h.base + "/v1/auth/me", { headers: { authorization: "Bearer " + otherToken } })).status,
      401
    );

    // Revoke-all keeping current, then revoke the current one by id.
    const login2 = await h.post("/v1/auth/login", { email: "change@example.com", password: "shiny new password" });
    const thirdToken = ((await login2.json()) as { token: string }).token;
    const revokeAll = await h.post("/v1/account/sessions/revoke-all", { keepCurrent: true }, token);
    assert.equal(revokeAll.status, 200);
    assert.equal(
      (await fetch(h.base + "/v1/auth/me", { headers: { authorization: "Bearer " + thirdToken } })).status,
      401
    );
    const list2 = await fetch(h.base + "/v1/account/sessions", { headers: bearer });
    const remaining = ((await list2.json()) as { sessions: { id: string; current: boolean }[] }).sessions;
    assert.equal(remaining.length, 1);
    const revokeOne = await fetch(h.base + "/v1/account/sessions/" + remaining[0]?.id, {
      method: "DELETE",
      headers: bearer
    });
    assert.equal(revokeOne.status, 200);
    assert.equal((await fetch(h.base + "/v1/auth/me", { headers: bearer })).status, 401);
  } finally {
    await new Promise<void>((resolve) => h.server.close(() => resolve()));
    await rm(h.root, { recursive: true, force: true });
  }
});

test("account export is own-data only; deletion cascades everything", async () => {
  const h = await harness();
  try {
    const mine = await h.register("mine@example.com");
    const theirs = await h.register("theirs@example.com");
    const bearer = { authorization: "Bearer " + mine.token, "content-type": "application/json" };

    // A session with a shared turn, a memory, a job, a GitHub connection, workspace files.
    await fetch(h.base + "/v1/account/sharing", { method: "PUT", headers: bearer, body: JSON.stringify({ sharing: true }) });
    const created = await fetch(h.base + "/v1/sessions", {
      method: "POST",
      headers: bearer,
      body: JSON.stringify({ channel: "api" })
    });
    const sessionId = ((await created.json()) as { session: { id: string } }).session.id;
    const send = await fetch(h.base + "/v1/sessions/" + sessionId + "/messages", {
      method: "POST",
      headers: bearer,
      body: JSON.stringify({ text: "remember this" })
    });
    assert.equal(send.status, 200);
    await send.text();
    await h.store.put("memories", {
      id: "mem_mine",
      accountId: mine.account.id,
      text: "mine",
      tags: [],
      source: "test",
      sessionId,
      createdAt: new Date().toISOString()
    });
    await h.store.put("memories", {
      id: "mem_theirs",
      accountId: theirs.account.id,
      text: "theirs",
      tags: [],
      source: "test",
      sessionId: "x",
      createdAt: new Date().toISOString()
    });
    const jobRes = await fetch(h.base + "/v1/jobs", {
      method: "POST",
      headers: bearer,
      body: JSON.stringify({ name: "daily", expression: "0 8 * * *", prompt: "hi" })
    });
    assert.equal(jobRes.status, 201);
    const jobId = ((await jobRes.json()) as { job: { id: string } }).job.id;
    assert.ok(h.scheduler.list().some((entry) => entry.id === jobId));
    // Already-wired credential (paste connect is OAuth-only now).
    h.connections.set(mine.account.id, "github", "ghp_test", "octo", ["repo"]);
    const workspace = h.agent.workspaceDirFor(mine.account.id);
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "note.txt"), "hello");

    const exported = await fetch(h.base + "/v1/account/export", { headers: bearer });
    assert.equal(exported.status, 200);
    const data = (await exported.json()) as {
      account: { email: string };
      sessions: { id: string }[];
      memories: { id: string }[];
      jobs: { id: string }[];
      settings: { sharing: boolean };
      connections: { provider: string; connected: boolean }[];
    };
    assert.equal(data.account.email, "mine@example.com");
    assert.deepEqual(data.sessions.map((row) => row.id), [sessionId]);
    assert.deepEqual(data.memories.map((row) => row.id), ["mem_mine"]);
    assert.deepEqual(data.jobs.map((row) => row.id), [jobId]);
    assert.equal(data.settings.sharing, true);
    assert.ok(!JSON.stringify(data).includes("ghp_test"), "export must not contain connection tokens");
    assert.ok(!JSON.stringify(data).includes("theirs@example.com"));

    // Wrong password: nothing is deleted.
    const refused = await fetch(h.base + "/v1/account", {
      method: "DELETE",
      headers: bearer,
      body: JSON.stringify({ password: "wrong password", confirmation: "DELETE" })
    });
    assert.equal(refused.status, 401);
    assert.equal((await fetch(h.base + "/v1/auth/me", { headers: bearer })).status, 200);

    const deleted = await fetch(h.base + "/v1/account", {
      method: "DELETE",
      headers: bearer,
      body: JSON.stringify({ password: "correct horse battery", confirmation: "DELETE" })
    });
    assert.equal(deleted.status, 200);
    const summary = (await deleted.json()) as { sessions: number; memories: number; jobs: number; deletedShares: number };
    assert.deepEqual(summary, { deleted: true, sessions: 1, memories: 1, jobs: 1, deletedShares: 1 });

    // Token dead, login dead, data gone, other account untouched.
    assert.equal((await fetch(h.base + "/v1/auth/me", { headers: bearer })).status, 401);
    const relogin = await h.post("/v1/auth/login", { email: "mine@example.com", password: "correct horse battery" });
    assert.equal(relogin.status, 401);
    assert.equal(await h.store.get("sessions", sessionId), undefined);
    assert.equal(await h.store.get("memories", "mem_mine"), undefined);
    assert.ok(await h.store.get("memories", "mem_theirs"));
    assert.equal(await h.store.get("jobs", jobId), undefined);
    assert.ok(!h.scheduler.list().some((entry) => entry.id === jobId));
    assert.equal(h.connections.token(mine.account.id, "github"), undefined);
    assert.equal(existsSync(workspace), false);
    assert.equal(readFileSync(join(h.root, "training", "shares.jsonl"), "utf8"), "");
    assert.equal(
      (await fetch(h.base + "/v1/auth/me", { headers: { authorization: "Bearer " + theirs.token } })).status,
      200
    );
  } finally {
    await new Promise<void>((resolve) => h.server.close(() => resolve()));
    await rm(h.root, { recursive: true, force: true });
  }
});

test("sharing migration: existing on stays on with a notice; new accounts are off", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-batch5-migrate-"));
  try {
    // A pre-Batch-5 database: sharing column exists (default was 1), no notice column.
    const path = join(root, "accounts.db");
    const old = new DatabaseSync(path);
    old.exec(
      "CREATE TABLE accounts (id TEXT PRIMARY KEY, email TEXT UNIQUE COLLATE NOCASE NOT NULL, " +
        "password_hash TEXT NOT NULL, created_at TEXT NOT NULL, email_verified INTEGER NOT NULL DEFAULT 0, " +
        "verify_code_hash TEXT, verify_expires_at TEXT, verify_sent_at TEXT, " +
        "sharing INTEGER NOT NULL DEFAULT 1, google_sub TEXT);" +
        "CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL, " +
        "created_at TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT)"
    );
    old
      .prepare("INSERT INTO accounts (id, email, password_hash, created_at, email_verified, sharing) VALUES (?, ?, ?, ?, 1, ?)")
      .run("legacy-on", "on@example.com", "x:y", new Date().toISOString(), 1);
    old
      .prepare("INSERT INTO accounts (id, email, password_hash, created_at, email_verified, sharing) VALUES (?, ?, ?, ?, 1, ?)")
      .run("legacy-off", "off@example.com", "x:y", new Date().toISOString(), 0);
    old.close();

    const accounts = new Accounts(path);
    // Existing settings are NOT flipped by the default change.
    assert.equal(accounts.sharingEnabled("legacy-on"), true);
    assert.equal(accounts.sharingEnabled("legacy-off"), false);
    // Only the account sharing under the old default needs the notice.
    assert.equal(accounts.sharingNoticeRequired("legacy-on"), true);
    assert.equal(accounts.sharingNoticeRequired("legacy-off"), false);
    accounts.markSharingNoticeSeen("legacy-on");
    assert.equal(accounts.sharingNoticeRequired("legacy-on"), false);
    assert.equal(accounts.sharingEnabled("legacy-on"), true);

    // New accounts are opt-in.
    const fresh = await accounts.register("fresh@example.com", "correct horse battery");
    assert.ok(fresh);
    assert.equal(accounts.sharingEnabled(fresh.id), false);
    assert.equal(accounts.sharingNoticeRequired(fresh.id), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
