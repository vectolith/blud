import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { Agent, EchoModel, FileStore, ToolRegistry, loadConfig } from "@blud/core";
import { SkillRegistry } from "@blud/skills";
import { ChannelRegistry } from "@blud/runtime/channel-registry.js";
import { createRuntimeServer } from "@blud/runtime/server.js";
import { normalizeTags, parseImportedConversations } from "@blud/runtime/user-data.js";
import { Scheduler } from "@blud/core/scheduler.js";
import { buildAdapters } from "@blud/transports/adapters.js";

test("normalizeTags cleans, dedupes and rejects invalid input", () => {
  assert.deepEqual(normalizeTags([" Work ", "work", "My Ideas", ""]), ["work", "my-ideas"]);
  assert.equal(normalizeTags("work"), null);
  assert.equal(normalizeTags([1]), null);
  assert.equal(normalizeTags(Array.from({ length: 9 }, (_, i) => "t" + i)), null);
});

test("parseImportedConversations reads blud, ChatGPT and Claude exports", () => {
  const blud = parseImportedConversations([
    { title: "A", messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
      { role: "system", content: "skip" }
    ] }
  ]);
  assert.equal(blud.length, 1);
  assert.equal(blud[0]?.messages.length, 2);

  const chatgpt = parseImportedConversations([{
    title: "B",
    mapping: {
      b: { message: { author: { role: "assistant" }, content: { parts: ["answer"] }, create_time: 200 } },
      a: { message: { author: { role: "user" }, content: { parts: ["question"] }, create_time: 100 } }
    }
  }]);
  assert.deepEqual(chatgpt[0]?.messages.map((m) => m.content), ["question", "answer"]);

  const claude = parseImportedConversations([{
    name: "C",
    chat_messages: [
      { sender: "human", text: "yo" },
      { sender: "assistant", text: "hey" }
    ]
  }]);
  assert.equal(claude[0]?.title, "C");
  assert.equal(claude[0]?.messages[0]?.role, "user");
  assert.deepEqual(parseImportedConversations([{ nope: true }]), []);
});

test("import, tags and feedback work end to end", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-import-"));
  const store = new FileStore(join(root, "store"));
  await store.init();
  const config = {
    ...loadConfig({
      BLUD_API_KEY: "test-operator-key",
      BLUD_DATA_DIR: root,
      BLUD_WORKSPACE_DIR: join(root, "workspace")
    }),
    dataDir: root,
    workspaceDir: join(root, "workspace")
  };
  const tools = new ToolRegistry();
  const skills = new SkillRegistry([]);
  const agent = new Agent({ config, store, tools, provider: new EchoModel(), skills });
  const server = createRuntimeServer({
    config, store, agent, tools, skills,
    channels: new ChannelRegistry(store),
    adapters: buildAdapters({}),
    scheduler: new Scheduler(),
    consoleDir: join(root, "console"),
    log: () => undefined
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const headers = { authorization: "Bearer test-operator-key", "content-type": "application/json" };
  try {
    const imported = await fetch(base + "/v1/sessions/import", {
      method: "POST", headers,
      body: JSON.stringify({ conversations: [{
        title: "Imported one",
        messages: [
          { role: "user", content: "remember the plan" },
          { role: "assistant", content: "plan noted" }
        ]
      }] })
    });
    assert.equal(imported.status, 201);
    const { imported: rows } = await imported.json() as { imported: { id: string }[] };
    const id = rows[0]?.id as string;
    assert.ok(id);

    const bad = await fetch(base + "/v1/sessions/import", {
      method: "POST", headers, body: JSON.stringify({ conversations: [{ nope: 1 }] })
    });
    assert.equal(bad.status, 400);

    const patched = await fetch(base + "/v1/sessions/" + id, {
      method: "PATCH", headers, body: JSON.stringify({ tags: ["Work", "plans"] })
    });
    assert.equal(patched.status, 200);
    const patchedBody = await patched.json() as { session: { tags: string[] } };
    assert.deepEqual(patchedBody.session.tags, ["work", "plans"]);

    const byTag = await fetch(base + "/v1/sessions?tag=work", { headers });
    const byTagBody = await byTag.json() as { sessions: { id: string; tags: string[] }[] };
    assert.equal(byTagBody.sessions.length, 1);
    assert.deepEqual(byTagBody.sessions[0]?.tags, ["work", "plans"]);

    const rated = await fetch(base + "/v1/sessions/" + id + "/feedback", {
      method: "POST", headers, body: JSON.stringify({ messageKey: "t1", rating: 1 })
    });
    assert.equal(rated.status, 200);

    const got = await fetch(base + "/v1/sessions/" + id, { headers });
    const gotBody = await got.json() as {
      session: { tags: string[]; feedback: Record<string, number>; messages: { content: string }[] };
    };
    assert.deepEqual(gotBody.session.tags, ["work", "plans"]);
    assert.equal(gotBody.session.feedback["t1"], 1);
    assert.equal(gotBody.session.messages[1]?.content, "plan noted");

    const cleared = await fetch(base + "/v1/sessions/" + id + "/feedback", {
      method: "POST", headers, body: JSON.stringify({ messageKey: "t1", rating: 0 })
    });
    assert.equal(cleared.status, 200);
    const invalid = await fetch(base + "/v1/sessions/" + id + "/feedback", {
      method: "POST", headers, body: JSON.stringify({ messageKey: "t1", rating: 5 })
    });
    assert.equal(invalid.status, 400);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});
