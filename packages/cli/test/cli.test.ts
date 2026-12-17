import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { Agent, EchoModel, FileStore, ToolRegistry, loadConfig, registerMemoryTools } from "@blud/core";
import { Scheduler } from "@blud/core/scheduler.js";
import { ChannelRegistry } from "@blud/runtime/channel-registry.js";
import { createRuntimeServer } from "@blud/runtime/server.js";
import { SkillRegistry } from "@blud/skills";

import { runCli, type CliIo } from "../src/cli.js";
import { configPath, readConfig } from "../src/config.js";

interface Captured {
  io: CliIo;
  out: () => string;
  err: () => string;
}

function makeIo(env: NodeJS.ProcessEnv, answers: (question: string) => string | null = () => null): Captured {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    out: (text) => {
      out.push(text);
    },
    err: (text) => {
      err.push(text);
    },
    prompt: async (question) => answers(question),
    env
  };
  return { io, out: () => out.join(""), err: () => err.join("") };
}

async function startRuntime(root: string) {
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
    log: () => undefined,
    sendVerificationCode: async (email, code) => {
      sent.push({ email, code });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return { base, sent, close };
}

/** Answers verification-code prompts from the runtime's captured mail. */
function codeAnswers(sent: { code: string }[]): (question: string) => string | null {
  return (question) => (/code/i.test(question) ? (sent.at(-1)?.code ?? null) : null);
}

async function registerViaCli(base: string, env: NodeJS.ProcessEnv, sent: { code: string }[]): Promise<void> {
  const h = makeIo(env, codeAnswers(sent));
  const code = await runCli(["register", "--url", base, "g@example.com", "correct horse battery"], h.io);
  assert.equal(code, 0, h.err());
}

test("register, verify, then chat streams a reply and continues the last conversation", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-cli-"));
  const runtime = await startRuntime(root);
  const env = { BLUD_CONFIG_DIR: join(root, "config") };
  try {
    await registerViaCli(runtime.base, env, runtime.sent);
    assert.equal(runtime.sent.length, 1);

    const config = readConfig(env);
    assert.equal(config.email, "g@example.com");
    assert.equal(config.baseUrl, runtime.base);
    assert.ok(config.token && config.token.length > 0);
    assert.equal(config.pendingEmail, undefined);
    assert.equal(statSync(configPath(env)).mode & 0o777, 0o600);

    const first = makeIo(env);
    assert.equal(await runCli(["chat", "hello", "there"], first.io), 0, first.err());
    assert.equal(first.out(), "blud echo: hello there\n");

    const afterFirst = readConfig(env);
    assert.ok(afterFirst.lastSessionId);

    // A second "blud chat" continues the same conversation.
    const second = makeIo(env);
    assert.equal(await runCli(["chat", "again"], second.io), 0, second.err());
    assert.equal(second.out(), "blud echo: again\n");
    assert.equal(readConfig(env).lastSessionId, afterFirst.lastSessionId);

    const auth = { authorization: "Bearer " + afterFirst.token };
    const sessions = (await (await fetch(runtime.base + "/v1/sessions", { headers: auth })).json()) as {
      sessions: { id: string; messages: number }[];
    };
    assert.equal(sessions.sessions.length, 1);
    assert.equal(sessions.sessions[0]?.id, afterFirst.lastSessionId);
    assert.equal(sessions.sessions[0]?.messages, 4);

    // --new starts another session; "sessions" lists both.
    const fresh = makeIo(env);
    assert.equal(await runCli(["chat", "--new", "fresh start"], fresh.io), 0, fresh.err());
    assert.equal(fresh.out(), "blud echo: fresh start\n");
    const newId = readConfig(env).lastSessionId;
    assert.ok(newId && newId !== afterFirst.lastSessionId);

    const listed = makeIo(env);
    assert.equal(await runCli(["sessions"], listed.io), 0, listed.err());
    assert.ok(listed.out().includes(afterFirst.lastSessionId as string));
    assert.ok(listed.out().includes(newId as string));
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("login with a password, and an unverified account goes through the email code", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-cli-"));
  const runtime = await startRuntime(root);
  const env = { BLUD_CONFIG_DIR: join(root, "config") };
  try {
    await registerViaCli(runtime.base, env, runtime.sent);

    // Wrong password: exit 1 with the runtime's message; a second login works.
    const wrong = makeIo(env);
    assert.equal(await runCli(["login", "--url", runtime.base, "g@example.com", "wrong password"], wrong.io), 1);
    assert.match(wrong.err(), /email or password is wrong/);

    const good = makeIo(env);
    assert.equal(await runCli(["login", "g@example.com", "correct horse battery"], good.io), 0, good.err());
    assert.match(good.out(), /Signed in as g@example\.com/);

    // An account that registered but never entered its code: login says so and
    // asks for the code instead of failing.
    const raw = await fetch(runtime.base + "/v1/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "u@example.com", password: "another good password" })
    });
    assert.equal(raw.status, 202);

    // Drop the token to be sure the next sign-in has to happen for real.
    const logout = makeIo(env);
    assert.equal(await runCli(["logout"], logout.io), 0, logout.err());

    const unverified = makeIo(env, codeAnswers(runtime.sent));
    assert.equal(await runCli(["login", "u@example.com", "another good password"], unverified.io), 0, unverified.err());
    assert.match(unverified.out(), /Confirm your email first/);
    assert.equal(readConfig(env).email, "u@example.com");
    assert.ok(readConfig(env).token);
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("sharing on/off, whoami, and the sign-in guard after logout", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-cli-"));
  const runtime = await startRuntime(root);
  const env = { BLUD_CONFIG_DIR: join(root, "config") };
  try {
    const anonymous = makeIo(env);
    assert.equal(await runCli(["chat", "hi"], anonymous.io), 1);
    assert.match(anonymous.err(), /Not signed in/);

    await registerViaCli(runtime.base, env, runtime.sent);

    const who = makeIo(env);
    assert.equal(await runCli(["whoami"], who.io), 0, who.err());
    assert.match(who.out(), /Signed in as g@example\.com at http/);

    const on = makeIo(env);
    assert.equal(await runCli(["sharing"], on.io), 0, on.err());
    assert.equal(on.out(), "Chat sharing is on.\n");

    const off = makeIo(env);
    assert.equal(await runCli(["sharing", "off"], off.io), 0, off.err());
    assert.equal(off.out(), "Chat sharing is off.\n");

    const token = readConfig(env).token;
    const state = (await (
      await fetch(runtime.base + "/v1/account/sharing", { headers: { authorization: "Bearer " + token } })
    ).json()) as { sharing: boolean };
    assert.equal(state.sharing, false);

    const bad = makeIo(env);
    assert.equal(await runCli(["sharing", "maybe"], bad.io), 2);

    const logout = makeIo(env);
    assert.equal(await runCli(["logout"], logout.io), 0, logout.err());
    assert.equal(readConfig(env).token, undefined);

    const after = makeIo(env);
    assert.equal(await runCli(["chat", "hi"], after.io), 1);
    assert.match(after.err(), /Not signed in/);
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("help and version need no sign-in; unknown commands exit 2", async () => {
  const env = { BLUD_CONFIG_DIR: join(tmpdir(), "blud-cli-empty-" + process.pid) };
  const help = makeIo(env);
  assert.equal(await runCli(["--help"], help.io), 0);
  assert.match(help.out(), /blud login/);

  const version = makeIo(env);
  assert.equal(await runCli(["--version"], version.io), 0);
  assert.equal(version.out().trim(), "0.3.0");

  const unknown = makeIo(env);
  assert.equal(await runCli(["nope"], unknown.io), 2);
  assert.match(unknown.err(), /unknown command: nope/);
});
