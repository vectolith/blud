import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { Agent, EchoModel, FileStore, ToolRegistry, loadConfig, registerMemoryTools } from "@blud/core";
import { SkillRegistry } from "@blud/skills";
import { ChannelRegistry } from "@blud/runtime/channel-registry.js";
import { createRuntimeServer, runCronJob, JOBS, type JobRecord } from "@blud/runtime/server.js";
import { Scheduler } from "@blud/core/scheduler.js";
import { buildAdapters } from "@blud/transports/adapters.js";

interface Harness {
  base: string;
  root: string;
  store: FileStore;
  agent: Agent;
  sent: { email: string; code: string }[];
  close(): Promise<void>;
}

async function harness(apiKey: string): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "blud-tenancy-"));
  const store = new FileStore(join(root, "store"));
  await store.init();
  const config = {
    ...loadConfig({
      ...(apiKey ? { BLUD_API_KEY: apiKey } : {}),
      BLUD_DATA_DIR: root,
      BLUD_WORKSPACE_DIR: join(root, "workspace")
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
    adapters: buildAdapters({ LINEAR_WEBHOOK_SECRET: "linear-secret", LINEAR_API_KEY: "linear-key" }),
    scheduler: new Scheduler(),
    consoleDir: join(root, "console"),
    log: () => undefined,
    sendVerificationCode: async (email, code) => {
      sent.push({ email, code });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    base: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
    root,
    store,
    agent,
    sent,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await store.close();
      await rm(root, { recursive: true, force: true });
    }
  };
}

async function signUp(h: Harness, email: string): Promise<{ token: string; id: string }> {
  const register = await fetch(h.base + "/v1/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: "correct horse battery" })
  });
  assert.equal(register.status, 202);
  const code = h.sent.at(-1)?.code ?? "";
  const verify = await fetch(h.base + "/v1/auth/verify", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, code })
  });
  assert.equal(verify.status, 200);
  const body = (await verify.json()) as { token: string; account: { id: string } };
  return { token: body.token, id: body.account.id };
}

const bearer = (token: string) => ({ authorization: "Bearer " + token });
const jsonHeaders = (token: string) => ({ ...bearer(token), "content-type": "application/json" });

test("tenancy: accounts only see their own sessions and jobs; operator sees all", async () => {
  const h = await harness("operator-key");
  try {
    const a = await signUp(h, "a@example.com");
    const b = await signUp(h, "b@example.com");
    const operator = bearer("operator-key");

    // A legacy/operator session with a message in it.
    const legacy = await h.agent.createSession("api");
    await h.agent.run(legacy.id, "legacy hello", () => undefined);

    // A creates a session and posts to it.
    const created = await fetch(h.base + "/v1/sessions", {
      method: "POST",
      headers: jsonHeaders(a.token),
      body: JSON.stringify({ channel: "api" })
    });
    assert.equal(created.status, 201);
    const aSessionId = ((await created.json()) as { session: { id: string } }).session.id;
    const stored = await h.agent.getSession(aSessionId);
    assert.equal(stored?.accountId, a.id);
    const posted = await fetch(h.base + "/v1/sessions/" + aSessionId + "/messages", {
      method: "POST",
      headers: jsonHeaders(a.token),
      body: JSON.stringify({ text: "hello from a" })
    });
    assert.equal(posted.status, 200);

    // Lists are scoped.
    const listIds = async (headers: Record<string, string>) => {
      const res = await fetch(h.base + "/v1/sessions", { headers });
      assert.equal(res.status, 200);
      return ((await res.json()) as { sessions: { id: string }[] }).sessions.map((s) => s.id);
    };
    assert.deepEqual(await listIds(bearer(a.token)), [aSessionId]);
    assert.deepEqual(await listIds(bearer(b.token)), []);
    assert.deepEqual(new Set(await listIds(operator)), new Set([aSessionId, legacy.id]));

    // B cannot read, delete, post into, or chat into A's or the legacy
    // session — 404 everywhere, so existence is not enumerable.
    for (const target of [aSessionId, legacy.id]) {
      assert.equal((await fetch(h.base + "/v1/sessions/" + target, { headers: bearer(b.token) })).status, 404);
      assert.equal(
        (await fetch(h.base + "/v1/sessions/" + target, { method: "DELETE", headers: bearer(b.token) })).status,
        404
      );
      assert.equal(
        (
          await fetch(h.base + "/v1/sessions/" + target + "/messages", {
            method: "POST",
            headers: jsonHeaders(b.token),
            body: JSON.stringify({ text: "intrusion" })
          })
        ).status,
        404
      );
      assert.equal(
        (
          await fetch(h.base + "/v1/chat", {
            method: "POST",
            headers: jsonHeaders(b.token),
            body: JSON.stringify({ text: "intrusion", sessionId: target })
          })
        ).status,
        404
      );
    }
    // A cannot see the legacy session either; the operator can see both.
    assert.equal((await fetch(h.base + "/v1/sessions/" + legacy.id, { headers: bearer(a.token) })).status, 404);
    assert.equal((await fetch(h.base + "/v1/sessions/" + aSessionId, { headers: operator })).status, 200);
    assert.equal((await fetch(h.base + "/v1/sessions/" + legacy.id, { headers: operator })).status, 200);

    // /v1/chat creates an owned session for accounts, unowned for operator.
    const aChat = await fetch(h.base + "/v1/chat", {
      method: "POST",
      headers: jsonHeaders(a.token),
      body: JSON.stringify({ text: "chat from a" })
    });
    assert.equal(aChat.status, 200);
    const aChatId = ((await aChat.json()) as { sessionId: string }).sessionId;
    assert.equal((await h.agent.getSession(aChatId))?.accountId, a.id);
    const opChat = await fetch(h.base + "/v1/chat", {
      method: "POST",
      headers: { ...operator, "content-type": "application/json" },
      body: JSON.stringify({ text: "chat from operator" })
    });
    const opChatId = ((await opChat.json()) as { sessionId: string }).sessionId;
    assert.equal((await h.agent.getSession(opChatId))?.accountId, undefined);

    // Operator-only surface: accounts get 403, anonymous 401, operator 200.
    for (const [method, path, body] of [
      ["GET", "/v1/data/export", undefined],
      ["DELETE", "/v1/data", JSON.stringify({ confirmation: "DELETE ALL DATA" })],
      ["PATCH", "/v1/channels/linear", JSON.stringify({ enabled: true })]
    ] as const) {
      const asAccount = await fetch(h.base + path, {
        method,
        headers: jsonHeaders(a.token),
        ...(body ? { body } : {})
      });
      assert.equal(asAccount.status, 403, method + " " + path + " as account");
      const anonymous = await fetch(h.base + path, {
        method,
        headers: { "content-type": "application/json" },
        ...(body ? { body } : {})
      });
      assert.equal(anonymous.status, 401, method + " " + path + " anonymous");
    }
    assert.equal((await fetch(h.base + "/v1/data/export", { headers: operator })).status, 200);
    const toggle = await fetch(h.base + "/v1/channels/linear", {
      method: "PATCH",
      headers: { ...operator, "content-type": "application/json" },
      body: JSON.stringify({ enabled: true })
    });
    assert.equal(toggle.status, 200);
    // x-blud-key works as operator too; a wrong key and an account token in
    // the operator header do not.
    assert.equal((await fetch(h.base + "/v1/data/export", { headers: { "x-blud-key": "operator-key" } })).status, 200);
    assert.equal((await fetch(h.base + "/v1/sessions", { headers: { "x-blud-key": "wrong" } })).status, 401);
    assert.equal((await fetch(h.base + "/v1/sessions", { headers: { "x-blud-key": a.token } })).status, 401);

    // Anonymous: only healthz and channel metadata are public.
    assert.equal((await fetch(h.base + "/healthz")).status, 200);
    assert.equal((await fetch(h.base + "/v1/channels")).status, 200);
    for (const path of ["/v1/sessions", "/v1/skills", "/v1/tools", "/v1/jobs"]) {
      assert.equal((await fetch(h.base + path)).status, 401, path);
      assert.equal((await fetch(h.base + path, { headers: bearer(a.token) })).status, 200, path + " as account");
    }

    // Jobs are scoped the same way.
    const legacyJob: JobRecord = {
      id: "job_legacy",
      name: "legacy",
      expression: "0 8 * * *",
      prompt: "ping",
      enabled: true,
      createdAt: new Date().toISOString()
    };
    await h.store.put(JOBS, legacyJob);
    const jobCreated = await fetch(h.base + "/v1/jobs", {
      method: "POST",
      headers: jsonHeaders(a.token),
      body: JSON.stringify({ name: "a-job", expression: "0 9 * * *", prompt: "wake up" })
    });
    assert.equal(jobCreated.status, 201);
    const aJob = ((await jobCreated.json()) as { job: JobRecord }).job;
    assert.equal(aJob.accountId, a.id);

    const jobIds = async (headers: Record<string, string>) => {
      const res = await fetch(h.base + "/v1/jobs", { headers });
      assert.equal(res.status, 200);
      return ((await res.json()) as { jobs: JobRecord[] }).jobs.map((job) => job.id);
    };
    assert.deepEqual(await jobIds(bearer(a.token)), [aJob.id]);
    assert.deepEqual(await jobIds(bearer(b.token)), []);
    assert.deepEqual(new Set(await jobIds(operator)), new Set([aJob.id, legacyJob.id]));
    assert.equal(
      (await fetch(h.base + "/v1/jobs/" + aJob.id, { method: "DELETE", headers: bearer(b.token) })).status,
      404
    );
    assert.equal(
      (await fetch(h.base + "/v1/jobs/" + legacyJob.id, { method: "DELETE", headers: bearer(a.token) })).status,
      404
    );
    assert.equal(
      (await fetch(h.base + "/v1/jobs/" + aJob.id, { method: "DELETE", headers: bearer(a.token) })).status,
      200
    );
  } finally {
    await h.close();
  }
});

test("empty BLUD_API_KEY authorizes no one; accounts still work", async () => {
  const h = await harness("");
  try {
    const a = await signUp(h, "solo@example.com");
    assert.equal((await fetch(h.base + "/v1/sessions", { headers: bearer(a.token) })).status, 200);
    assert.equal((await fetch(h.base + "/v1/sessions")).status, 401);
    assert.equal((await fetch(h.base + "/v1/sessions", { headers: { "x-blud-key": "" } })).status, 401);
    assert.equal((await fetch(h.base + "/v1/data/export")).status, 401);
    assert.equal((await fetch(h.base + "/v1/data/export", { headers: bearer(a.token) })).status, 403);
    assert.equal((await fetch(h.base + "/healthz")).status, 200);
  } finally {
    await h.close();
  }
});

test("webhooks need no principal but must pass adapter verification", async () => {
  const h = await harness("operator-key");
  try {
    // Linear is default-disabled; the operator enables it.
    const toggle = await fetch(h.base + "/v1/channels/linear", {
      method: "PATCH",
      headers: { authorization: "Bearer operator-key", "content-type": "application/json" },
      body: JSON.stringify({ enabled: true })
    });
    assert.equal(toggle.status, 200);

    const body = JSON.stringify({ action: "create", type: "Issue", data: {} });
    const signature = createHmac("sha256", "linear-secret").update(body, "utf8").digest("hex");
    const signed = await fetch(h.base + "/v1/webhooks/linear", {
      method: "POST",
      headers: { "content-type": "application/json", "linear-signature": signature },
      body
    });
    assert.equal(signed.status, 200);
    assert.deepEqual(await signed.json(), { accepted: 0, dropped: 0, duplicates: 0 });

    const unsigned = await fetch(h.base + "/v1/webhooks/linear", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body
    });
    assert.equal(unsigned.status, 401);

    const forged = await fetch(h.base + "/v1/webhooks/linear", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "linear-signature": createHmac("sha256", "").update(body, "utf8").digest("hex")
      },
      body
    });
    assert.equal(forged.status, 401);

    // Sendblue is listed (disabled until the operator enables it), so a
    // configured adapter is reachable instead of permanently 403.
    // Anonymous channel list is names only (no enabled state leak).
    const anonChannels = (await (await fetch(h.base + "/v1/channels")).json()) as {
      channels: { id: string; enabled?: boolean }[];
    };
    assert.ok(anonChannels.channels.some((channel) => channel.id === "slack"));
    assert.equal(anonChannels.channels.find((channel) => channel.id === "sendblue")?.enabled, undefined);
    const channels = (await (
      await fetch(h.base + "/v1/channels", { headers: { authorization: "Bearer " + "operator" + "-key" } })
    ).json()) as {
      channels: { id: string; enabled: boolean }[];
    };
    assert.equal(channels.channels.find((channel) => channel.id === "sendblue")?.enabled, false);

    // Unconfigured channels have no adapter at all.
    const slack = await fetch(h.base + "/v1/webhooks/slack", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}"
    });
    assert.equal(slack.status, 404);
  } finally {
    await h.close();
  }
});

test("cron runs in a session owned by the job's account with its token resolver", async () => {
  const h = await harness("operator-key");
  try {
    const a = await signUp(h, "cron@example.com");
    const job: JobRecord = {
      id: "job_owned",
      accountId: a.id,
      name: "owned",
      expression: "0 8 * * *",
      prompt: "morning",
      enabled: true,
      createdAt: new Date().toISOString()
    };
    await h.store.put(JOBS, job);
    const resolvedFor: string[] = [];
    await runCronJob(
      {
        store: h.store,
        agent: h.agent,
        log: () => undefined,
        connectionTokenForAccount: (accountId) => async () => {
          resolvedFor.push(accountId);
          return undefined;
        }
      },
      job.id
    );
    const sessions = await h.agent.listSessions();
    const cronSession = sessions.find((session) => session.channel === "cron");
    assert.equal(cronSession?.accountId, a.id);
    // The turn probes the owner's stored credentials (one lookup per
    // connector in the catalog) — every resolution is for the job
    // owner, never another account or the operator scope.
    assert.ok(resolvedFor.length > 0);
    assert.ok(resolvedFor.every((accountId) => accountId === a.id));
    assert.ok((await h.store.get<JobRecord>(JOBS, job.id))?.lastRunAt);
  } finally {
    await h.close();
  }
});
