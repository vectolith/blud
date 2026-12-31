import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { Agent, EchoModel, FileStore, ToolRegistry, loadConfig, registerMemoryTools } from "@blud/core";
import { SkillRegistry } from "@blud/skills";
import { ChannelRegistry } from "@blud/runtime/channel-registry.js";
import { createRuntimeServer } from "@blud/runtime/server.js";
import { Scheduler } from "@blud/core/scheduler.js";

test("app sign-in: register mails a code, verify issues a session, login, /me, revoked token, API key", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-auth-"));
  const store = new FileStore(join(root, "store"));
  await store.init();
  const config = {
    ...loadConfig({
      BLUD_API_KEY: "test-key",
      BLUD_DATA_DIR: root,
      BLUD_WORKSPACE_DIR: join(root, "workspace"),
      BLUD_MODEL: "ash-prime-Q4_K_M"
    }),
    dataDir: root,
    workspaceDir: join(root, "workspace")
  };
  const tools = new ToolRegistry();
  registerMemoryTools(tools);
  const skills = new SkillRegistry([]);
  const agent = new Agent({ config, store, tools, provider: new EchoModel(), skills });
  const scheduler = new Scheduler();
  const sent: { email: string; code: string }[] = [];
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
    consoleDir: join(root, "console"),
    log: () => undefined,
    sendVerificationCode: async (email, code) => {
      sent.push({ email, code });
    },
    sendPasswordResetCode: async (email, code) => {
      resetSent.push({ email, code });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const base = "http://127.0.0.1:" + address.port;

  try {
    // Public /healthz is stripped: no model label for anonymous callers.
    const health = await fetch(base + "/healthz");
    assert.equal(health.status, 200);
    const healthBody = (await health.json()) as { ok?: boolean; model?: string; node?: string; store?: string };
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.model, undefined);
    assert.equal(healthBody.node, undefined);
    // Store kind is public (CI smoke greps it); model detail is not.
    assert.equal(typeof healthBody.store, "string");
    // The operator key still gets the full picture.
    const opHealth = await fetch(base + "/healthz", { headers: { authorization: "Bearer test-key" } });
    const opHealthBody = (await opHealth.json()) as { model?: string; node?: string };
    assert.equal(opHealthBody.model, "ash-prime-Q4_K_M");
    assert.equal(opHealthBody.node, process.version);

    // Register needs no runtime API key: it creates a pending account and mails a code.
    const register = await fetch(base + "/v1/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "User@Example.com", password: "correct horse battery" })
    });
    assert.equal(register.status, 202);
    // Enumeration-safe generic answer: identical whether the email is
    // new, unverified or already verified; no email/token echoed back.
    const registered = (await register.json()) as { ok?: boolean; message?: string; token?: string };
    assert.equal(registered.ok, true);
    assert.equal(
      registered.message,
      "If that email can be registered, a verification code is on its way."
    );
    assert.equal(registered.token, undefined);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.email, "user@example.com");
    assert.match(sent[0]?.code ?? "", /^\d{6}$/);

    // The account cannot be used before the code is confirmed.
    const unverified = await fetch(base + "/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "user@example.com", password: "correct horse battery" })
    });
    assert.equal(unverified.status, 403);
    const unverifiedBody = (await unverified.json()) as { code?: string };
    assert.equal(unverifiedBody.code, "email_unverified");

    // Registering the same (still unverified) email again answers the
    // same generic 202 — never a 409 that would confirm the account
    // exists. The resend cooldown means no second code is mailed yet.
    const duplicate = await fetch(base + "/v1/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "user@example.com", password: "another password" })
    });
    assert.equal(duplicate.status, 202);
    assert.deepEqual(await duplicate.json(), {
      ok: true,
      message: "If that email can be registered, a verification code is on its way."
    });
    assert.equal(sent.length, 1, "cooldown: no second code mailed");

    // Short passwords and bad emails are refused.
    const weak = await fetch(base + "/v1/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "new@example.com", password: "short" })
    });
    assert.equal(weak.status, 400);

    // A wrong code is refused and does not verify the account.
    const realCode = sent[0]?.code ?? "";
    const wrongCode = realCode === "000000" ? "000001" : "000000";
    const wrongVerify = await fetch(base + "/v1/auth/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "user@example.com", code: wrongCode })
    });
    assert.equal(wrongVerify.status, 400);

    // The emailed code verifies the account and returns a session token.
    const verify = await fetch(base + "/v1/auth/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "user@example.com", code: realCode })
    });
    assert.equal(verify.status, 200);
    const verified = (await verify.json()) as {
      token: string;
      account: { id: string; email: string };
      passwordResetRequired?: boolean;
    };
    assert.equal(verified.account.email, "user@example.com");
    assert.ok(verified.token.length >= 32);
    assert.equal(verified.passwordResetRequired, true);

    // A code cannot be replayed once the account is verified.
    const replay = await fetch(base + "/v1/auth/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "user@example.com", code: realCode })
    });
    assert.equal(replay.status, 400);

    // Pre-registration guard: the password chosen before verification
    // is dead, even though it was "correct" at register time. The
    // owner sets a real password through the reset flow.
    const deadLogin = await fetch(base + "/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "user@example.com", password: "correct horse battery" })
    });
    assert.equal(deadLogin.status, 401);
    await fetch(base + "/v1/auth/password-reset/request", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "user@example.com" })
    });
    assert.equal(resetSent.length, 1);
    const resetConfirm = await fetch(base + "/v1/auth/password-reset/confirm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "user@example.com",
        code: resetSent[0]?.code ?? "",
        password: "correct horse battery"
      })
    });
    assert.equal(resetConfirm.status, 200);

    // Login returns a fresh token; a wrong password is 401 with the same text.
    const login = await fetch(base + "/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "user@example.com", password: "correct horse battery" })
    });
    assert.equal(login.status, 200);
    const loggedIn = (await login.json()) as { token: string; account: { id: string; email: string } };
    assert.equal(loggedIn.account.email, "user@example.com");

    const wrong = await fetch(base + "/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "user@example.com", password: "wrong password" })
    });
    assert.equal(wrong.status, 401);
    const unknown = await fetch(base + "/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "nobody@example.com", password: "wrong password" })
    });
    assert.equal(unknown.status, 401);
    const wrongBody = (await wrong.json()) as { error?: string };
    const unknownBody = (await unknown.json()) as { error?: string };
    assert.equal(wrongBody.error, unknownBody.error);

    // /me identifies the account from the session token.
    const me = await fetch(base + "/v1/auth/me", {
      headers: { authorization: "Bearer " + loggedIn.token }
    });
    assert.equal(me.status, 200);
    assert.equal(((await me.json()) as { account: { email: string } }).account.email, "user@example.com");

    // A normal /v1 route accepts the session token instead of the API key.
    const sessions = await fetch(base + "/v1/sessions", {
      headers: { authorization: "Bearer " + loggedIn.token }
    });
    assert.equal(sessions.status, 200);

    // No token at all is still refused.
    const anonymous = await fetch(base + "/v1/sessions");
    assert.equal(anonymous.status, 401);

    // Session cookie: login sets an httpOnly cookie, and it alone
    // (no Authorization header, e.g. localStorage evicted on refresh)
    // restores the session on /me and normal routes.
    const setCookie = login.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /^blud_session=/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.match(setCookie, /Max-Age=2592000/);
    const cookie = setCookie.split(";")[0] ?? "";
    const meByCookie = await fetch(base + "/v1/auth/me", { headers: { cookie } });
    assert.equal(meByCookie.status, 200);
    assert.equal(
      ((await meByCookie.json()) as { account: { email: string } }).account.email,
      "user@example.com"
    );
    // /me re-issues the cookie (migration + sliding renewal).
    assert.match(meByCookie.headers.get("set-cookie") ?? "", /^blud_session=/);
    const sessionsByCookie = await fetch(base + "/v1/sessions", { headers: { cookie } });
    assert.equal(sessionsByCookie.status, 200);
    // Cookie-authenticated cross-origin mutation is CSRF-blocked;
    // same-origin and bearer calls are not.
    const csrf = await fetch(base + "/v1/auth/logout", {
      method: "POST",
      headers: { cookie, origin: "https://evil.example" }
    });
    assert.equal(csrf.status, 403);
    const stillIn = await fetch(base + "/v1/auth/me", { headers: { cookie } });
    assert.equal(stillIn.status, 200);
    // A bogus cookie is a definite 401 and gets cleared.
    const bogus = await fetch(base + "/v1/auth/me", {
      headers: { cookie: "blud_session=not-a-real-token" }
    });
    assert.equal(bogus.status, 401);
    assert.match(bogus.headers.get("set-cookie") ?? "", /Max-Age=0/);

    // Logout revokes the token; the same token then gets 401 everywhere.
    const logout = await fetch(base + "/v1/auth/logout", {
      method: "POST",
      headers: { authorization: "Bearer " + loggedIn.token }
    });
    assert.equal(logout.status, 204);
    assert.match(logout.headers.get("set-cookie") ?? "", /blud_session=;.*Max-Age=0/);
    const meAfter = await fetch(base + "/v1/auth/me", {
      headers: { authorization: "Bearer " + loggedIn.token }
    });
    assert.equal(meAfter.status, 401);
    const sessionsAfter = await fetch(base + "/v1/sessions", {
      headers: { authorization: "Bearer " + loggedIn.token }
    });
    assert.equal(sessionsAfter.status, 401);

    // A fresh registration is on resend cooldown: no second code is
    // mailed, and the answer is the same generic 200 an unknown email
    // gets (a distinct 429 would reveal a pending account exists).
    const second = await fetch(base + "/v1/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "second@example.com", password: "another password" })
    });
    assert.equal(second.status, 202);
    const cooldown = await fetch(base + "/v1/auth/resend", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "second@example.com" })
    });
    assert.equal(cooldown.status, 200);
    const unknownResend = await fetch(base + "/v1/auth/resend", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "nobody@example.com" })
    });
    assert.equal(unknownResend.status, 200);
    assert.deepEqual(await cooldown.json(), await unknownResend.json());
    assert.equal(sent.length, 2);

    // The operator API key keeps working.
    const apiKey = await fetch(base + "/v1/sessions", { headers: { authorization: "Bearer test-key" } });
    assert.equal(apiKey.status, 200);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("browser preview: sign-in required, inactive without a session", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-preview-"));
  const store = new FileStore(join(root, "store"));
  await store.init();
  const config = {
    ...loadConfig({ BLUD_API_KEY: "k", BLUD_DATA_DIR: root, BLUD_WORKSPACE_DIR: join(root, "workspace") }),
    dataDir: root,
    workspaceDir: join(root, "workspace")
  };
  const tools = new ToolRegistry();
  const skills = new SkillRegistry([]);
  const agent = new Agent({ config, store, tools, provider: new EchoModel(), skills });
  const sent: { email: string; code: string }[] = [];
  const server = createRuntimeServer({
    config, store, agent, tools, skills,
    channels: new ChannelRegistry(store),
    adapters: new Map(),
    scheduler: new Scheduler(),
    consoleDir: join(root, "console"),
    log: () => undefined,
    sendVerificationCode: async (email, code) => { sent.push({ email, code }); }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  try {
    assert.equal((await fetch(base + "/v1/browser/preview")).status, 401);
    await fetch(base + "/v1/auth/register", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "preview@example.com", password: "correct horse battery" })
    });
    const verify = await fetch(base + "/v1/auth/verify", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "preview@example.com", code: sent[0]?.code })
    });
    const session = (await verify.json()) as { token?: string };
    assert.ok(session.token);
    const preview = await fetch(base + "/v1/browser/preview", {
      headers: { authorization: "Bearer " + session.token }
    });
    assert.equal(preview.status, 200);
    assert.deepEqual(await preview.json(), { active: false, url: "", title: "", image: null });
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});
