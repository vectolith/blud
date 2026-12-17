import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  Agent,
  FileStore,
  ToolRegistry,
  loadConfig,
  type ModelProvider
} from "@blud/core";
import { SkillRegistry } from "@blud/skills";
import type { ChannelAdapter, InboundMessage } from "@blud/transport";
import { ChannelRegistry } from "@blud/runtime/channel-registry.js";
import { DedupeStore, type DedupeEntry } from "@blud/runtime/dedupe.js";
import { countedRun, createMetricsCounters } from "@blud/runtime/metrics.js";
import type { StateBackend } from "@blud/runtime/persistent-state.js";
import { RateLimiter, type RateLimitEntry } from "@blud/runtime/rate-limit.js";
import {
  JOBS,
  createRuntimeServer,
  runCronJob,
  type JobRecord,
  type RuntimeServer
} from "@blud/runtime/server.js";
import { Scheduler } from "@blud/core/scheduler.js";

const execFileAsync = promisify(execFile);
const operator = { authorization: "Bearer test-key", "content-type": "application/json" };
const GENERIC_REGISTER = {
  ok: true,
  message: "If that email can be registered, a verification code is on its way."
};

class CountingModel implements ModelProvider {
  readonly name = "counting-fake";
  calls = 0;
  async complete(input: { messages: Array<{ role: string; content: string }> }) {
    this.calls += 1;
    const last = [...input.messages].reverse().find((entry) => entry.role === "user");
    return { content: "echo: " + (last?.content ?? ""), toolCalls: [] };
  }
}

function fakeAdapter(sent: { replyTo: string; text: string }[]): ChannelAdapter {
  return {
    id: "slack",
    async verify() {},
    async parse(_headers, rawBody) {
      return JSON.parse(rawBody) as InboundMessage[];
    },
    async send(replyTo, text) {
      sent.push({ replyTo, text });
    }
  };
}

interface Instance {
  base: string;
  server: RuntimeServer;
  store: FileStore;
  agent: Agent;
  sent: { email: string; code: string }[];
  stop(): Promise<void>;
}

/** One runtime process over `root`; stop() + start() again = restart. */
async function start(
  root: string,
  options: {
    env?: Record<string, string>;
    provider?: ModelProvider;
    adapters?: Map<string, ChannelAdapter>;
    counters?: ReturnType<typeof createMetricsCounters>;
  } = {}
): Promise<Instance> {
  const store = new FileStore(join(root, "store"));
  await store.init();
  const config = {
    ...loadConfig({
      BLUD_API_KEY: "test-key",
      BLUD_DATA_DIR: root,
      BLUD_WORKSPACE_DIR: join(root, "workspace"),
      BLUD_MODEL_PROVIDER: "echo",
      ...(options.env ?? {})
    }),
    dataDir: root,
    workspaceDir: join(root, "workspace")
  };
  const tools = new ToolRegistry();
  const skills = new SkillRegistry([]);
  const agent = new Agent({
    config,
    store,
    tools,
    provider: options.provider ?? new CountingModel(),
    skills
  });
  const sent: { email: string; code: string }[] = [];
  const server = createRuntimeServer({
    config,
    store,
    agent,
    tools,
    skills,
    channels: new ChannelRegistry(store),
    adapters: options.adapters ?? new Map(),
    scheduler: new Scheduler(),
    consoleDir: join(root, "console"),
    log: () => undefined,
    sendVerificationCode: async (email, code) => {
      sent.push({ email, code });
    },
    ...(options.counters ? { counters: options.counters } : {})
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  await server.ready();
  return {
    base: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
    server,
    store,
    agent,
    sent,
    async stop() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await store.close();
    }
  };
}

const post = (base: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body)
  });

test("dedupe, idempotency and rate limits survive a restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-batch7-restart-"));
  const model = new CountingModel();
  const replies: { replyTo: string; text: string }[] = [];
  const options = {
    env: { BLUD_RATE_REGISTER_PER_HOUR: "2" },
    provider: model,
    adapters: new Map([["slack", fakeAdapter(replies)]])
  };
  const webhook = (base: string) =>
    post(base, "/v1/webhooks/slack", [
      {
        channel: "slack",
        externalId: "C1",
        replyTo: "C1",
        userId: "U1",
        text: "hello once",
        dedupeId: "Ev-restart"
      }
    ]);
  try {
    const first = await start(root, options);
    // Webhook delivery, an idempotent message, and two registrations
    // (the whole hourly register budget for this IP).
    assert.deepEqual(await (await webhook(first.base)).json(), {
      accepted: 1,
      dropped: 0,
      duplicates: 0
    });
    await first.server.drainWebhooks();
    const sessionRes = await post(
      first.base,
      "/v1/sessions",
      { channel: "api" },
      { authorization: "Bearer test-key" }
    );
    assert.equal(sessionRes.status, 201);
    const { session } = (await sessionRes.json()) as { session: { id: string } };
    const sendMessage = (base: string) =>
      post(
        base,
        "/v1/sessions/" + session.id + "/messages",
        { text: "run once" },
        { authorization: "Bearer test-key", "idempotency-key": "restart-key" }
      );
    const messageRes = await sendMessage(first.base);
    assert.equal(messageRes.status, 200);
    const messageBody = await messageRes.text();
    for (const email of ["one@example.com", "two@example.com"]) {
      const res = await post(first.base, "/v1/auth/register", {
        email,
        password: "correct horse battery"
      });
      assert.equal(res.status, 202);
    }
    const callsBeforeRestart = model.calls;
    assert.equal(callsBeforeRestart, 2, "one webhook turn + one message turn");
    await first.stop();

    // Restart over the same data dir: nothing above may run again.
    const second = await start(root, options);
    try {
      assert.deepEqual(await (await webhook(second.base)).json(), {
        accepted: 0,
        dropped: 0,
        duplicates: 1
      });
      await second.server.drainWebhooks();
      const replay = await sendMessage(second.base);
      assert.equal(replay.status, 200);
      assert.equal(await replay.text(), messageBody, "idempotent replay after restart");
      const limited = await post(second.base, "/v1/auth/register", {
        email: "three@example.com",
        password: "correct horse battery"
      });
      assert.equal(limited.status, 429, "register budget still spent after restart");
      assert.equal(model.calls, callsBeforeRestart, "no turn reran after restart");
      assert.equal(replies.length, 1);
    } finally {
      await second.stop();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("persisted state prunes expired entries on load", async () => {
  const now = 1_000_000;
  const dedupeRows = new Map<string, DedupeEntry>();
  const dedupeBackend: StateBackend<DedupeEntry> = {
    load: async () => [...dedupeRows.values()],
    put: async (entry) => void dedupeRows.set(entry.id, entry),
    remove: async (id) => void dedupeRows.delete(id)
  };
  const dedupe = new DedupeStore({ ttlMs: 1000, now: () => now });
  await dedupe.init(dedupeBackend);
  dedupe.mark("fresh");
  await dedupe.flush();
  await dedupe.close();
  // An expired row from before the restart must be swept, not loaded.
  dedupeRows.set("dedupe:stale", {
    id: "dedupe:stale",
    kind: "dedupe",
    at: now - 5000,
    expiresAt: now - 4000
  });
  const dedupe2 = new DedupeStore({ ttlMs: 1000, now: () => now });
  await dedupe2.init(dedupeBackend);
  await dedupe2.flush();
  assert.equal(dedupe2.has("fresh"), true);
  assert.equal(dedupeRows.has("dedupe:stale"), false, "expired dedupe row pruned on load");
  await dedupe2.close();

  const rateRows = new Map<string, RateLimitEntry>();
  const rateBackend: StateBackend<RateLimitEntry> = {
    load: async () => [...rateRows.values()],
    put: async (entry) => void rateRows.set(entry.id, entry),
    remove: async (id) => void rateRows.delete(id)
  };
  const limiter = new RateLimiter(() => now);
  await limiter.init(rateBackend);
  assert.equal(limiter.hit("login|a@example.com|1.2.3.4", 2, 60_000).allowed, true);
  assert.equal(limiter.hit("login|a@example.com|1.2.3.4", 2, 60_000).allowed, true);
  await limiter.flush();
  await limiter.close();
  const limiter2 = new RateLimiter(() => now);
  await limiter2.init(rateBackend);
  assert.equal(
    limiter2.hit("login|a@example.com|1.2.3.4", 2, 60_000).allowed,
    false,
    "window count persisted across instances"
  );
  // No plaintext email/IP in the persisted rows.
  assert.ok(!JSON.stringify([...rateRows.values()]).includes("a@example.com"));
  limiter2.clear("login|a@example.com|1.2.3.4");
  await limiter2.flush();
  assert.equal(rateRows.size, 0, "clear removes the persisted window");
  await limiter2.close();
});

test("register is enumeration-safe: verified, unverified and new look identical", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-batch7-register-"));
  const h = await start(root);
  const register = (email: string, password = "correct horse battery") =>
    post(h.base, "/v1/auth/register", { email, password });
  try {
    // New email: generic 202, one code mailed.
    const created = await register("person@example.com");
    assert.equal(created.status, 202);
    assert.deepEqual(await created.json(), GENERIC_REGISTER);
    assert.equal(h.sent.length, 1);
    const verify = await post(h.base, "/v1/auth/verify", {
      email: "person@example.com",
      code: h.sent[0]?.code ?? ""
    });
    assert.equal(verify.status, 200);

    // Verified email: byte-identical answer, no code mailed, and the
    // attempted new password does not take effect.
    const verifiedAgain = await register("person@example.com", "attacker chosen password");
    assert.equal(verifiedAgain.status, 202);
    assert.deepEqual(await verifiedAgain.json(), GENERIC_REGISTER);
    assert.equal(h.sent.length, 1, "no code mailed for a verified email");
    const login = await post(h.base, "/v1/auth/login", {
      email: "person@example.com",
      password: "correct horse battery"
    });
    assert.equal(login.status, 401, "pre-verification password was invalidated at verify (forced reset)");

    // Unverified email: same answer; cooldown suppresses a second
    // code, and once the cooldown passes a fresh code is mailed —
    // still without changing the password.
    const pending = await register("pending@example.com");
    assert.equal(pending.status, 202);
    assert.deepEqual(await pending.json(), GENERIC_REGISTER);
    assert.equal(h.sent.length, 2);
    const pendingAgain = await register("pending@example.com", "attacker chosen password");
    assert.equal(pendingAgain.status, 202);
    assert.deepEqual(await pendingAgain.json(), GENERIC_REGISTER);
    assert.equal(h.sent.length, 2, "cooldown: no second code yet");
    const db = new DatabaseSync(join(root, "accounts.db"));
    db.prepare("UPDATE accounts SET verify_sent_at = ? WHERE email = ?").run(
      new Date(Date.now() - 120_000).toISOString(),
      "pending@example.com"
    );
    db.close();
    const resent = await register("pending@example.com", "attacker chosen password");
    assert.equal(resent.status, 202);
    assert.deepEqual(await resent.json(), GENERIC_REGISTER);
    assert.equal(h.sent.length, 3, "fresh code mailed after cooldown");
    const verifyPending = await post(h.base, "/v1/auth/verify", {
      email: "pending@example.com",
      code: h.sent[2]?.code ?? ""
    });
    assert.equal(verifyPending.status, 200);
    const pendingLogin = await post(h.base, "/v1/auth/login", {
      email: "pending@example.com",
      password: "correct horse battery"
    });
    assert.equal(
      pendingLogin.status,
      401,
      "neither the original nor the re-register password works after verification"
    );
  } finally {
    await h.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("cron and socket-style turns count in the shared metrics", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-batch7-metrics-"));
  const counters = createMetricsCounters();
  const h = await start(root, { counters });
  try {
    const job: JobRecord = {
      id: "job_metrics",
      name: "digest",
      expression: "0 8 * * *",
      prompt: "summarize",
      enabled: true,
      createdAt: new Date().toISOString()
    };
    await h.store.put(JOBS, job);
    await runCronJob({ store: h.store, agent: h.agent, log: () => undefined, counters }, job.id);
    assert.equal(counters.turns, 1, "cron turn counted");

    // The socket pump runs turns through the same countedRun helper.
    const session = await h.agent.createSession("slack", "C1", ["computer"], "channel:slack:U1");
    await countedRun(counters, h.agent, session.id, "hi from socket", () => undefined, {
      excludeTools: ["schedule_create"]
    });
    assert.equal(counters.turns, 2, "socket-style turn counted");

    const metrics = await fetch(h.base + "/v1/metrics", { headers: operator });
    assert.equal(metrics.status, 200);
    const body = (await metrics.json()) as { turns?: number; turnErrors?: number };
    assert.equal(body.turns, 2, "/v1/metrics reads the shared counters");
    assert.equal(body.turnErrors, 0);
  } finally {
    await h.stop();
    await rm(root, { recursive: true, force: true });
  }
});

function purgeScript(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i += 1) {
    const candidate = join(dir, "scripts", "purge-legacy-shares.mjs");
    if (existsSync(candidate)) return candidate;
    dir = dirname(dir);
  }
  throw new Error("purge-legacy-shares.mjs not found above " + import.meta.url);
}

test("purge-legacy-shares removes unattributable lines, dry-run first", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-batch7-purge-"));
  const script = purgeScript();
  try {
    // Missing file: graceful, counts zero.
    const missing = await execFileAsync(process.execPath, [script, "--data", root]);
    assert.match(missing.stdout, /kept 0, removed 0/);

    await mkdir(join(root, "training"), { recursive: true });
    const keptLine = JSON.stringify({
      id: "share_1",
      createdAt: "2026-01-01T00:00:00.000Z",
      accountId: "acct_1",
      prompt: "keep me",
      reply: "kept"
    });
    const lines = [
      keptLine,
      JSON.stringify({ id: "share_legacy", prompt: "old", reply: "no account" }),
      JSON.stringify({ id: "share_blank", accountId: "  ", prompt: "x", reply: "y" }),
      JSON.stringify({ id: "share_number", accountId: 42, prompt: "x", reply: "y" }),
      "not json at all",
      ""
    ];
    const path = join(root, "training", "shares.jsonl");
    await writeFile(path, lines.join("\n") + "\n");

    const dry = await execFileAsync(process.execPath, [script, "--data", root, "--dry-run"]);
    assert.match(dry.stdout, /kept 1, removed 4 \(including 1 unparseable\)/);
    assert.equal(await readFile(path, "utf8"), lines.join("\n") + "\n", "dry run changes nothing");

    const real = await execFileAsync(process.execPath, [script, "--data", root]);
    assert.match(real.stdout, /kept 1, removed 4/);
    assert.equal(await readFile(path, "utf8"), keptLine + "\n", "only attributable line remains");

    const again = await execFileAsync(process.execPath, [script, "--data", root]);
    assert.match(again.stdout, /kept 1, removed 0/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
