import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { Agent, EchoModel, FileStore, ToolRegistry, loadConfig } from "@blud/core";
import { Scheduler } from "@blud/core/scheduler.js";
import { SkillRegistry } from "@blud/skills";
import { ChannelRegistry } from "@blud/runtime/channel-registry.js";
import { createRuntimeServer, runCronJob, JOBS, type JobRecord } from "@blud/runtime/server.js";
import { buildAdapters } from "@blud/transports/adapters.js";

test("file download: own workspace only, anon 401, escapes and operator-into-accounts 404", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-parity-dl-"));
  const store = new FileStore(join(root, "store"));
  await store.init();
  const config = {
    ...loadConfig({
      BLUD_API_KEY: "operator-key",
      BLUD_DATA_DIR: root,
      BLUD_WORKSPACE_DIR: join(root, "workspace")
    }),
    dataDir: root,
    workspaceDir: join(root, "workspace")
  };
  const tools = new ToolRegistry();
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
    adapters: buildAdapters({}),
    scheduler: new Scheduler(),
    consoleDir: join(root, "console"),
    log: () => undefined,
    sendVerificationCode: async (email, code) => {
      sent.push({ email, code });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  try {
    const register = await fetch(base + "/v1/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "a@example.com", password: "correct horse battery" })
    });
    assert.equal(register.status, 202);
    const verify = await fetch(base + "/v1/auth/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "a@example.com", code: sent.at(-1)?.code })
    });
    assert.equal(verify.status, 200);
    const { token, account } = (await verify.json()) as {
      token: string;
      account: { id: string };
    };
    const auth = { authorization: "Bearer " + token };

    const docDir = join(agent.workspaceDirFor(account.id), "documents");
    await mkdir(docDir, { recursive: true });
    await writeFile(join(docDir, "report.md"), "# hello\n");

    const own = await fetch(base + "/v1/files/download?path=documents/report.md", {
      headers: auth
    });
    assert.equal(own.status, 200);
    assert.match(own.headers.get("content-type") ?? "", /markdown|text/);
    assert.equal(await own.text(), "# hello\n");

    const escape = await fetch(
      base + "/v1/files/download?path=" + encodeURIComponent("../accounts.db"),
      { headers: auth }
    );
    assert.equal(escape.status, 404);

    const anon = await fetch(base + "/v1/files/download?path=documents/report.md");
    assert.equal(anon.status, 401);

    const operatorIntoAccounts = await fetch(
      base +
        "/v1/files/download?path=" +
        encodeURIComponent("accounts/" + account.id + "/documents/report.md"),
      { headers: { "x-blud-key": "operator-key" } }
    );
    assert.equal(operatorIntoAccounts.status, 404);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("cron result delivery hook receives the assistant text; failure does not fail the job", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-parity-cron-"));
  const store = new FileStore(join(root, "store"));
  await store.init();
  try {
    const config = {
      ...loadConfig({ BLUD_DATA_DIR: root, BLUD_WORKSPACE_DIR: join(root, "ws") }),
      dataDir: root,
      workspaceDir: join(root, "ws")
    };
    const agent = new Agent({
      config,
      store,
      tools: new ToolRegistry(),
      provider: new EchoModel(),
      skills: new SkillRegistry([])
    });
    const job: JobRecord = {
      id: "job_deliver",
      accountId: "acct_1",
      name: "digest",
      expression: "0 8 * * *",
      prompt: "summarize",
      enabled: true,
      createdAt: new Date().toISOString()
    };
    await store.put(JOBS, job);
    const delivered: { name: string; text: string }[] = [];
    await runCronJob(
      {
        store,
        agent,
        log: () => undefined,
        deliverResult: async (j, text) => {
          delivered.push({ name: j.name, text });
        }
      },
      job.id
    );
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0]?.name, "digest");
    assert.ok((delivered[0]?.text.length ?? 0) > 0);

    // A throwing delivery sink is logged, not propagated.
    await runCronJob(
      {
        store,
        agent,
        log: () => undefined,
        deliverResult: async () => {
          throw new Error("smtp down");
        }
      },
      job.id
    );
    assert.ok((await store.get<JobRecord>(JOBS, job.id))?.lastRunAt);
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});
