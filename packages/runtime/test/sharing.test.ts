import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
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

test("chat sharing: off by default, signed in only, records a turn only while opted in", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-share-"));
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
  const sharesFile = join(root, "training", "shares.jsonl");

  try {
    const anonymous = await fetch(base + "/v1/account/sharing");
    assert.equal(anonymous.status, 401);

    const register = await fetch(base + "/v1/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "g@example.com", password: "correct horse battery" })
    });
    assert.equal(register.status, 202);
    const verify = await fetch(base + "/v1/auth/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "g@example.com", code: sent[0]?.code ?? "" })
    });
    assert.equal(verify.status, 200);
    const { token } = (await verify.json()) as { token: string };
    const bearer = { authorization: "Bearer " + token };

    const initial = await fetch(base + "/v1/account/sharing", { headers: bearer });
    assert.equal(initial.status, 200);
    assert.deepEqual(await initial.json(), { sharing: false });

    const created = await fetch(base + "/v1/sessions", {
      method: "POST",
      headers: { ...bearer, "content-type": "application/json" },
      body: JSON.stringify({ channel: "api" })
    });
    assert.equal(created.status, 201);
    const sessionId = ((await created.json()) as { session: { id: string } }).session.id;
    const send = (text: string) =>
      fetch(base + "/v1/sessions/" + sessionId + "/messages", {
        method: "POST",
        headers: { ...bearer, "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify({ text })
      });

    // Off by default: a signed-in turn is not recorded.
    const first = await send("hello there");
    assert.equal(first.status, 200);
    await first.text();
    assert.equal(existsSync(sharesFile), false);

    const put = await fetch(base + "/v1/account/sharing", {
      method: "PUT",
      headers: { ...bearer, "content-type": "application/json" },
      body: JSON.stringify({ sharing: true })
    });
    assert.equal(put.status, 200);
    assert.deepEqual(await put.json(), { sharing: true });

    const second = await send("what is 2 + 2?");
    assert.equal(second.status, 200);
    await second.text();
    const lines = readFileSync(sharesFile, "utf8").trim().split("\n");
    assert.equal(lines.length, 1);
    const record = JSON.parse(lines[0] as string) as { id: string; prompt: string; reply: string };
    assert.equal(record.prompt, "what is 2 + 2?");
    assert.ok(record.reply.length > 0);
    assert.match(record.id, /^share_/);
    assert.ok(!JSON.stringify(record).includes("g@example.com"));
    assert.equal(Object.hasOwn(record, "accountId"), false);

    // Opting out stops recording again.
    await fetch(base + "/v1/account/sharing", {
      method: "PUT",
      headers: { ...bearer, "content-type": "application/json" },
      body: JSON.stringify({ sharing: false })
    });
    const third = await send("one more question");
    await third.text();
    assert.equal(readFileSync(sharesFile, "utf8").trim().split("\n").length, 1);

    const bad = await fetch(base + "/v1/account/sharing", {
      method: "PUT",
      headers: { ...bearer, "content-type": "application/json" },
      body: JSON.stringify({ sharing: "yes" })
    });
    assert.equal(bad.status, 400);
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});
