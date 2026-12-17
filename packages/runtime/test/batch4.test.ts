import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Agent, EchoModel, FileStore, ToolRegistry, loadConfig } from "@blud/core";
import { SkillRegistry } from "@blud/skills";
import { JOBS, runCronJob, type JobRecord } from "@blud/runtime/server.js";

test("cron runs use a fresh owner-scoped session per run; delete during run does not resurrect", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-cron4-"));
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
      id: "job_1",
      accountId: "acct_1",
      name: "digest",
      expression: "0 8 * * *",
      prompt: "summarize",
      enabled: true,
      createdAt: new Date().toISOString()
    };
    await store.put(JOBS, job);
    const deps = { store, agent, log: () => undefined };
    await runCronJob(deps, job.id);
    await runCronJob(deps, job.id);
    const sessions = (await agent.listSessions()).filter((s) => s.channel === "cron");
    assert.equal(sessions.length, 2, "fresh session per run");
    assert.ok(sessions.every((s) => s.accountId === "acct_1"));
    assert.ok((await store.get<JobRecord>(JOBS, job.id))?.lastRunAt);

    // Delete during a run: the job must stay deleted.
    const slowAgent = new Agent({
      config,
      store,
      tools: new ToolRegistry(),
      provider: {
        name: "slow",
        async complete() {
          await store.remove(JOBS, job.id);
          return { content: "done", toolCalls: [] };
        }
      },
      skills: new SkillRegistry([])
    });
    await store.put(JOBS, job);
    await runCronJob({ store, agent: slowAgent, log: () => undefined }, job.id);
    assert.equal(await store.get(JOBS, job.id), undefined);
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});
