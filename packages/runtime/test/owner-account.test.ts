/**
 * Owner account integration: under BLUD_ALLOW_UNJAILED=1 with no
 * bubblewrap jail, unjailed subprocesses are operator/owner-only.
 * The owner (BLUD_OWNER_EMAIL if set, else earliest-created verified
 * account) keeps exec/terminal/dev-server/git as a signed-in account
 * — in its own account scope, never operator data scope (metrics and
 * deep health stay operator-key-only). Non-owner accounts get 403.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { resetJailProbeForTests } from "@blud/computer/jail.js";
import { Agent, FileStore, ToolRegistry, loadConfig } from "@blud/core";
import type { ModelProvider } from "@blud/core/model.js";
import { registerComputerTools } from "@blud/core/tools/builtin.js";
import { Scheduler } from "@blud/core/scheduler.js";
import { SkillRegistry } from "@blud/skills";
import { Accounts } from "@blud/runtime/accounts.js";
import { ChannelRegistry } from "@blud/runtime/channel-registry.js";
import { Connections } from "@blud/runtime/connections.js";
import { createRuntimeServer } from "@blud/runtime/server.js";

test("isOwner: earliest verified by default, BLUD_OWNER_EMAIL overrides outright", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-owner-unit-"));
  try {
    const accounts = new Accounts(join(root, "accounts.db"));
    // Dormant pre-registration (mailbox never proved) is earliest-created
    // but must neither claim nor block ownership.
    const dormant = await accounts.register("dormant@example.com", "correct horse battery");
    assert.ok(dormant);
    const first = accounts.signInWithGoogle("first@example.com", "sub-first");
    const second = accounts.signInWithGoogle("second@example.com", "sub-second");
    assert.ok(first && second);

    assert.equal(accounts.isOwner(first.account, {}), true);
    assert.equal(accounts.isOwner(second.account, {}), false);
    assert.equal(accounts.isOwner(dormant, {}), false);
    assert.equal(accounts.details(first.account.id, {})?.isOwner, true);
    assert.equal(accounts.details(second.account.id, {})?.isOwner, false);

    // Env override replaces the default (case/space-insensitive) ...
    const env = { BLUD_OWNER_EMAIL: "  SECOND@example.com " };
    assert.equal(accounts.isOwner(second.account, env), true);
    assert.equal(accounts.isOwner(first.account, env), false);
    assert.equal(accounts.details(second.account.id, env)?.isOwner, true);
    // ... and matching nobody means nobody is owner (no fallback).
    const nobody = { BLUD_OWNER_EMAIL: "nobody@example.com" };
    assert.equal(accounts.isOwner(first.account, nobody), false);
    assert.equal(accounts.isOwner(second.account, nobody), false);
    // A forged {id, email} pair is never owner, even with the env match.
    assert.equal(
      accounts.isOwner({ id: "forged", email: "second@example.com" }, env),
      false
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/** Alternates: exec tool call, then an answer quoting the tool result. */
class ExecFirstModel implements ModelProvider {
  readonly name = "exec-first-fake";
  private calls = 0;
  async complete(input: { messages: Array<{ role: string; content: string }> }) {
    if (this.calls++ % 2 === 0) {
      return {
        content: "",
        toolCalls: [
          {
            id: "call-exec",
            name: "exec",
            arguments: JSON.stringify({ command: "echo chat-exec-ok" })
          }
        ]
      };
    }
    const last = input.messages.at(-1);
    return {
      content: "tool said: " + String(last?.content).replace(/\s+/g, " ").slice(0, 400),
      toolCalls: []
    };
  }
}

async function harness(env: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), "blud-owner-"));
  const store = new FileStore(join(root, "store"));
  await store.init();
  const config = {
    ...loadConfig({
      BLUD_API_KEY: "operator-test-key",
      BLUD_DATA_DIR: root,
      BLUD_WORKSPACE_DIR: join(root, "workspace"),
      BLUD_MODEL_PROVIDER: "echo",
      ...env
    }),
    dataDir: root,
    workspaceDir: join(root, "workspace")
  };
  const tools = new ToolRegistry();
  registerComputerTools(tools);
  const skills = new SkillRegistry([]);
  const agent = new Agent({ config, store, tools, provider: new ExecFirstModel(), skills });
  const sent: { email: string; code: string }[] = [];
  const server = createRuntimeServer({
    config,
    store,
    agent,
    tools,
    skills,
    channels: new ChannelRegistry(store),
    adapters: new Map(),
    scheduler: new Scheduler(),
    consoleDir: join(root, "console"),
    // Explicit env: NODE_ENV=production is set on process.env for the
    // jail gate, which would otherwise deny Connections its dev key.
    connections: new Connections(join(root, "connections.db"), {
      env: { BLUD_API_KEY: "operator-test-key" }
    }),
    log: () => undefined,
    sendVerificationCode: async (email, code) => {
      sent.push({ email, code });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  return {
    base,
    async register(email: string): Promise<string> {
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
      return ((await verify.json()) as { token: string }).token;
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await store.close();
      await rm(root, { recursive: true, force: true });
    }
  };
}

async function withUnjailedOptIn<T>(run: () => Promise<T>): Promise<T> {
  const names = ["BLUD_JAIL", "BLUD_ALLOW_UNJAILED", "NODE_ENV"] as const;
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  process.env.BLUD_JAIL = "0";
  process.env.BLUD_ALLOW_UNJAILED = "1";
  process.env.NODE_ENV = "production";
  resetJailProbeForTests();
  try {
    return await run();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    resetJailProbeForTests();
  }
}

function bearer(token: string): Record<string, string> {
  return { authorization: "Bearer " + token, "content-type": "application/json" };
}

async function terminal(base: string, token: string): Promise<{ status: number; text: string }> {
  const res = await fetch(base + "/v1/workspace/terminal", {
    method: "POST",
    headers: bearer(token),
    body: JSON.stringify({ command: "echo terminal-ok" })
  });
  return { status: res.status, text: await res.text() };
}

test("owner account runs unjailed terminal/devserver/git/exec; non-owner refused; owner is not operator", async () => {
  await withUnjailedOptIn(async () => {
    const h = await harness();
    try {
      const ownerToken = await h.register("owner@example.com"); // earliest verified
      const tenantToken = await h.register("tenant@example.com");

      const me = (await (
        await fetch(h.base + "/v1/auth/me", { headers: bearer(ownerToken) })
      ).json()) as { account: { isOwner?: boolean } };
      assert.equal(me.account.isOwner, true);
      const tenantMe = (await (
        await fetch(h.base + "/v1/auth/me", { headers: bearer(tenantToken) })
      ).json()) as { account: { isOwner?: boolean } };
      assert.equal(tenantMe.account.isOwner, false);

      const ownerTerminal = await terminal(h.base, ownerToken);
      assert.equal(ownerTerminal.status, 200, ownerTerminal.text);
      assert.match(ownerTerminal.text, /terminal-ok/);
      const tenantTerminal = await terminal(h.base, tenantToken);
      assert.equal(tenantTerminal.status, 403, tenantTerminal.text);
      assert.match(tenantTerminal.text, /only available to this blud's owner/);
      assert.ok(!/BLUD_|bubblewrap/.test(tenantTerminal.text));

      // Dev server: owner starts (and stops), tenant is refused up front.
      const tenantDev = await fetch(h.base + "/v1/workspace/devserver", {
        method: "POST",
        headers: bearer(tenantToken),
        body: JSON.stringify({ action: "start", command: "sleep 5" })
      });
      assert.equal(tenantDev.status, 403, await tenantDev.text());
      const ownerDev = await fetch(h.base + "/v1/workspace/devserver", {
        method: "POST",
        headers: bearer(ownerToken),
        body: JSON.stringify({ action: "start", command: "sleep 30" })
      });
      assert.equal(ownerDev.status, 200, await ownerDev.clone().text());
      await ownerDev.text();
      const stop = await fetch(h.base + "/v1/workspace/devserver", {
        method: "POST",
        headers: bearer(ownerToken),
        body: JSON.stringify({ action: "stop" })
      });
      assert.equal(stop.status, 200, await stop.text());

      // Git: owner passes the exec gate (400 = not a repo, not 403).
      const ownerGit = await fetch(h.base + "/v1/workspace/git", {
        method: "POST",
        headers: bearer(ownerToken),
        body: JSON.stringify({ action: "status" })
      });
      assert.notEqual(ownerGit.status, 403, await ownerGit.text());
      const tenantGit = await fetch(h.base + "/v1/workspace/git", {
        method: "POST",
        headers: bearer(tenantToken),
        body: JSON.stringify({ action: "status" })
      });
      assert.equal(tenantGit.status, 403, await tenantGit.text());

      // Chat exec tool, threaded server -> agent -> ToolContext.owner.
      const ownerChat = await fetch(h.base + "/v1/chat", {
        method: "POST",
        headers: bearer(ownerToken),
        body: JSON.stringify({ text: "run it" })
      });
      assert.equal(ownerChat.status, 200);
      assert.match(await ownerChat.text(), /chat-exec-ok/);
      const tenantChat = await fetch(h.base + "/v1/chat", {
        method: "POST",
        headers: bearer(tenantToken),
        body: JSON.stringify({ text: "run it" })
      });
      assert.equal(tenantChat.status, 200);
      const tenantChatText = await tenantChat.text();
      assert.match(tenantChatText, /only available to this blud's owner/);
      assert.ok(!/BLUD_|bubblewrap/.test(tenantChatText));
      assert.ok(!tenantChatText.includes("chat-exec-ok"));

      // Exec privilege only: operator data scope does not come with it.
      assert.equal(
        (await fetch(h.base + "/v1/metrics", { headers: bearer(ownerToken) })).status,
        403
      );
      assert.equal(
        (await fetch(h.base + "/healthz?deep=1", { headers: bearer(ownerToken) })).status,
        403
      );
    } finally {
      await h.close();
    }
  });
});

test("BLUD_OWNER_EMAIL override: named account runs unjailed, earliest does not", async () => {
  await withUnjailedOptIn(async () => {
    const h = await harness({ BLUD_OWNER_EMAIL: "second@example.com" });
    try {
      const firstToken = await h.register("first@example.com");
      const secondToken = await h.register("second@example.com");

      const second = await terminal(h.base, secondToken);
      assert.equal(second.status, 200, second.text);
      assert.match(second.text, /terminal-ok/);
      const first = await terminal(h.base, firstToken);
      assert.equal(first.status, 403, first.text);
    } finally {
      await h.close();
    }
  });
});
