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

test("app sign-in: register, login, /me, session-authorized /v1 route, revoked token, API key", async () => {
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
    log: () => undefined
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const base = "http://127.0.0.1:" + address.port;

  try {
    // /healthz carries the model label the app shows on Home.
    const health = await fetch(base + "/healthz");
    assert.equal(health.status, 200);
    const healthBody = (await health.json()) as { model?: string };
    assert.equal(healthBody.model, "ash-prime-Q4_K_M");

    // Register needs no runtime API key and returns a session token.
    const register = await fetch(base + "/v1/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "Ganiyu@Example.com", password: "correct horse battery" })
    });
    assert.equal(register.status, 201);
    const registered = (await register.json()) as { token: string; account: { id: string; email: string } };
    assert.equal(registered.account.email, "ganiyu@example.com");
    assert.ok(registered.token.length >= 32);

    // The same email cannot register twice.
    const duplicate = await fetch(base + "/v1/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "ganiyu@example.com", password: "another password" })
    });
    assert.equal(duplicate.status, 409);

    // Short passwords and bad emails are refused.
    const weak = await fetch(base + "/v1/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "new@example.com", password: "short" })
    });
    assert.equal(weak.status, 400);

    // Login returns a fresh token; a wrong password is 401 with the same text.
    const login = await fetch(base + "/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "ganiyu@example.com", password: "correct horse battery" })
    });
    assert.equal(login.status, 200);
    const loggedIn = (await login.json()) as { token: string; account: { id: string; email: string } };
    assert.equal(loggedIn.account.email, "ganiyu@example.com");

    const wrong = await fetch(base + "/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "ganiyu@example.com", password: "wrong password" })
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
    assert.equal(((await me.json()) as { account: { email: string } }).account.email, "ganiyu@example.com");

    // A normal /v1 route accepts the session token instead of the API key.
    const sessions = await fetch(base + "/v1/sessions", {
      headers: { authorization: "Bearer " + loggedIn.token }
    });
    assert.equal(sessions.status, 200);

    // No token at all is still refused.
    const anonymous = await fetch(base + "/v1/sessions");
    assert.equal(anonymous.status, 401);

    // Logout revokes the token; the same token then gets 401 everywhere.
    const logout = await fetch(base + "/v1/auth/logout", {
      method: "POST",
      headers: { authorization: "Bearer " + loggedIn.token }
    });
    assert.equal(logout.status, 204);
    const meAfter = await fetch(base + "/v1/auth/me", {
      headers: { authorization: "Bearer " + loggedIn.token }
    });
    assert.equal(meAfter.status, 401);
    const sessionsAfter = await fetch(base + "/v1/sessions", {
      headers: { authorization: "Bearer " + loggedIn.token }
    });
    assert.equal(sessionsAfter.status, 401);

    // The operator API key keeps working.
    const apiKey = await fetch(base + "/v1/sessions", { headers: { authorization: "Bearer test-key" } });
    assert.equal(apiKey.status, 200);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});
