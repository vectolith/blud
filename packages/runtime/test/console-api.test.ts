import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deflateSync } from "node:zlib";

import { Agent, EchoModel, FileStore, ToolRegistry, loadConfig } from "@blud/core";
import { SkillRegistry } from "@blud/skills";
import { ChannelRegistry } from "@blud/runtime/channel-registry.js";
import { createRuntimeServer } from "@blud/runtime/server.js";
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

async function harness(): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "blud-console-api-"));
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
    },
    health: () => ({
      modelUsage: { calls: 3, inputTokens: 10, outputTokens: 5, cachedTokens: 0, dollars: 0 },
      modelChain: [{ model: "secret-model-name" }]
    }),
    userUsage: (accountId: string) => ({
      requestsUsed: accountId.length,
      requestsBudget: 50,
      requestsRemaining: 49,
      tokensUsed: 10,
      tokensBudget: 400_000,
      tokensRemaining: 399_990,
      activeAccounts: 2,
      overQuota: false,
      resetAt: null
    })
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

const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64"
);

function makePdf(text: string | null, compress = false): Buffer {
  const stream = text ? "BT /F1 24 Tf 100 700 Td (" + text + ") Tj ET" : "0 0 m 10 10 l S";
  const data = compress ? deflateSync(Buffer.from(stream, "latin1")) : Buffer.from(stream, "latin1");
  return Buffer.concat([
    Buffer.from(
      "%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n2 0 obj<</Length " +
        data.length +
        (compress ? "/Filter/FlateDecode" : "") +
        ">>stream\n",
      "latin1"
    ),
    data,
    Buffer.from("\nendstream endobj\ntrailer<</Root 1 0 R>>\n%%EOF", "latin1")
  ]);
}

async function upload(
  h: Harness,
  token: string,
  name: string,
  mime: string,
  bytes: Buffer
): Promise<Response> {
  return fetch(h.base + "/v1/uploads", {
    method: "POST",
    headers: jsonHeaders(token),
    body: JSON.stringify({ name, mime, dataBase64: bytes.toString("base64") })
  });
}

test("console api: uploads validate, store, isolate, download, delete", async () => {
  const h = await harness();
  try {
    const a = await signUp(h, "a@example.com");
    const b = await signUp(h, "b@example.com");

    // Anonymous is turned away everywhere new.
    for (const path of ["/v1/uploads", "/v1/projects", "/v1/push/key", "/v1/memory", "/v1/artifacts"]) {
      assert.equal((await fetch(h.base + path)).status, 401, path);
    }

    const created = await upload(h, a.token, "photo.png", "image/png", PNG_1PX);
    assert.equal(created.status, 201);
    const { upload: photo } = (await created.json()) as {
      upload: { id: string; kind: string; size: number; path: string };
    };
    assert.equal(photo.kind, "image");
    assert.equal(photo.size, PNG_1PX.length);
    assert.match(photo.path, /^uploads\//);

    // Served by the existing download route, own account only.
    const download = await fetch(
      h.base + "/v1/files/download?path=" + encodeURIComponent(photo.path),
      { headers: bearer(a.token) }
    );
    assert.equal(download.status, 200);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), PNG_1PX);
    assert.equal(
      (await fetch(h.base + "/v1/files/download?path=" + encodeURIComponent(photo.path), {
        headers: bearer(b.token)
      })).status,
      404
    );

    // Lists and deletes are scoped; cross-account is 404, not 403.
    const aList = (await (await fetch(h.base + "/v1/uploads", { headers: bearer(a.token) })).json()) as {
      uploads: { id: string }[];
    };
    assert.deepEqual(aList.uploads.map((row) => row.id), [photo.id]);
    const bList = (await (await fetch(h.base + "/v1/uploads", { headers: bearer(b.token) })).json()) as {
      uploads: unknown[];
    };
    assert.deepEqual(bList.uploads, []);
    assert.equal(
      (await fetch(h.base + "/v1/uploads/" + photo.id, { method: "DELETE", headers: bearer(b.token) })).status,
      404
    );

    // Type/limit enforcement.
    assert.equal((await upload(h, a.token, "evil.exe", "application/octet-stream", Buffer.from("MZ"))).status, 415);
    assert.equal((await upload(h, a.token, "fake.png", "image/png", Buffer.from("not a png"))).status, 415);
    assert.equal(
      (await upload(h, a.token, "big.txt", "text/plain", Buffer.alloc(4 * 1024 * 1024 + 1, 0x61))).status,
      413
    );
    const note = await upload(h, a.token, "notes.md", "text/markdown", Buffer.from("# hi\nhello"));
    assert.equal(note.status, 201);

    // PDF: text extracted when present (plain + flate), honest when not.
    const pdf = await upload(h, a.token, "doc.pdf", "application/pdf", makePdf("Hello blud pdf world"));
    assert.equal(pdf.status, 201);
    const pdfBody = (await pdf.json()) as { upload: { id: string; kind: string; extracted: boolean } };
    assert.equal(pdfBody.upload.kind, "pdf");
    assert.equal(pdfBody.upload.extracted, true);
    const pdfFlate = await upload(
      h, a.token, "doc2.pdf", "application/pdf", makePdf("Compressed pdf text here", true)
    );
    assert.equal(((await pdfFlate.json()) as { upload: { extracted: boolean } }).upload.extracted, true);
    const pdfBlank = await upload(h, a.token, "scan.pdf", "application/pdf", makePdf(null));
    assert.equal(((await pdfBlank.json()) as { upload: { extracted: boolean } }).upload.extracted, false);

    // Delete removes record + file.
    assert.equal(
      (await fetch(h.base + "/v1/uploads/" + photo.id, { method: "DELETE", headers: bearer(a.token) })).status,
      200
    );
    assert.equal(
      (await fetch(h.base + "/v1/files/download?path=" + encodeURIComponent(photo.path), {
        headers: bearer(a.token)
      })).status,
      404
    );
  } finally {
    await h.close();
  }
});

test("console api: chat attachments/mode/project, settings, projects CRUD", async () => {
  const h = await harness();
  try {
    const a = await signUp(h, "a@example.com");
    const b = await signUp(h, "b@example.com");

    const note = await upload(h, a.token, "context.txt", "text/plain", Buffer.from("the launch code is 42"));
    const noteId = ((await note.json()) as { upload: { id: string } }).upload.id;

    // Own attachment + research mode runs; other account's id 404s.
    const chat = await fetch(h.base + "/v1/chat", {
      method: "POST",
      headers: jsonHeaders(a.token),
      body: JSON.stringify({ text: "what is the code?", attachmentIds: [noteId], mode: "research" })
    });
    assert.equal(chat.status, 200);
    const chatBody = (await chat.json()) as { sessionId: string; reply: string };
    assert.ok(chatBody.sessionId);
    assert.equal(
      (await fetch(h.base + "/v1/chat", {
        method: "POST",
        headers: jsonHeaders(b.token),
        body: JSON.stringify({ text: "steal", attachmentIds: [noteId] })
      })).status,
      404
    );
    assert.equal(
      (await fetch(h.base + "/v1/chat", {
        method: "POST",
        headers: jsonHeaders(a.token),
        body: JSON.stringify({ text: "x", mode: "deep" })
      })).status,
      400
    );

    // Settings round-trip, scoped.
    const put = await fetch(h.base + "/v1/account/settings", {
      method: "PUT",
      headers: jsonHeaders(a.token),
      body: JSON.stringify({ customInstructions: "be terse", persona: "pirate", showTools: false })
    });
    assert.equal(put.status, 200);
    const aSettings = (await (await fetch(h.base + "/v1/account/settings", { headers: bearer(a.token) })).json()) as {
      settings: { customInstructions: string; persona: string; showTools: boolean };
    };
    assert.deepEqual(aSettings.settings, {
      customInstructions: "be terse", persona: "pirate", showTools: false,
      assistantName: null, mascotVariant: "classic", proactivity: "quiet",
      caution: "balanced", morningBriefing: false
    });
    const bSettings = (await (await fetch(h.base + "/v1/account/settings", { headers: bearer(b.token) })).json()) as {
      settings: { customInstructions: string; persona: null; showTools: boolean };
    };
    assert.deepEqual(bSettings.settings, {
      customInstructions: "", persona: null, showTools: true,
      assistantName: null, mascotVariant: "classic", proactivity: "quiet",
      caution: "balanced", morningBriefing: false
    });

    // Projects CRUD + isolation + session assignment + delete unassigns.
    const created = await fetch(h.base + "/v1/projects", {
      method: "POST",
      headers: jsonHeaders(a.token),
      body: JSON.stringify({ name: "Launch", instructions: "focus on launch" })
    });
    assert.equal(created.status, 201);
    const project = ((await created.json()) as { project: { id: string } }).project;
    assert.equal(
      (await fetch(h.base + "/v1/projects/" + project.id, { headers: bearer(b.token) })).status,
      404
    );
    const inProject = await fetch(h.base + "/v1/chat", {
      method: "POST",
      headers: jsonHeaders(a.token),
      body: JSON.stringify({ text: "plan it", sessionId: chatBody.sessionId, projectId: project.id })
    });
    assert.equal(inProject.status, 200);
    const session = (await (
      await fetch(h.base + "/v1/sessions/" + chatBody.sessionId, { headers: bearer(a.token) })
    ).json()) as { session: { projectId: string } };
    assert.equal(session.session.projectId, project.id);
    assert.equal(
      (await fetch(h.base + "/v1/chat", {
        method: "POST",
        headers: jsonHeaders(b.token),
        body: JSON.stringify({ text: "x", projectId: project.id })
      })).status,
      404
    );
    const patched = await fetch(h.base + "/v1/projects/" + project.id, {
      method: "PATCH",
      headers: jsonHeaders(a.token),
      body: JSON.stringify({ instructions: "focus harder" })
    });
    assert.equal(((await patched.json()) as { project: { instructions: string } }).project.instructions, "focus harder");
    const deleted = await fetch(h.base + "/v1/projects/" + project.id, {
      method: "DELETE",
      headers: bearer(a.token)
    });
    assert.equal(((await deleted.json()) as { unassigned: number }).unassigned, 1);
    const after = (await (
      await fetch(h.base + "/v1/sessions/" + chatBody.sessionId, { headers: bearer(a.token) })
    ).json()) as { session: { projectId: null } };
    assert.equal(after.session.projectId, null);
  } finally {
    await h.close();
  }
});

test("console api: session patch/search/archive/export/regenerate/edit", async () => {
  const h = await harness();
  try {
    const a = await signUp(h, "a@example.com");
    const b = await signUp(h, "b@example.com");
    const chat = async (text: string, sessionId?: string) => {
      const res = await fetch(h.base + "/v1/chat", {
        method: "POST",
        headers: jsonHeaders(a.token),
        body: JSON.stringify({ text, ...(sessionId ? { sessionId } : {}) })
      });
      assert.equal(res.status, 200);
      return (await res.json()) as { sessionId: string; reply: string };
    };
    const first = await chat("tell me about zebras");
    await chat("and their stripes", first.sessionId);
    const second = await chat("unrelated topic");

    // Patch title/pin; cross-account patch 404s.
    const patch = await fetch(h.base + "/v1/sessions/" + first.sessionId, {
      method: "PATCH",
      headers: jsonHeaders(a.token),
      body: JSON.stringify({ title: "Zebras", pinned: true })
    });
    assert.equal(patch.status, 200);
    assert.equal(
      (await fetch(h.base + "/v1/sessions/" + first.sessionId, {
        method: "PATCH",
        headers: jsonHeaders(b.token),
        body: JSON.stringify({ title: "hax" })
      })).status,
      404
    );

    const list = (await (await fetch(h.base + "/v1/sessions", { headers: bearer(a.token) })).json()) as {
      sessions: { id: string; title: string; pinned: boolean; archived: boolean; projectId: null }[];
    };
    assert.equal(list.sessions[0]?.id, first.sessionId, "pinned first");
    assert.equal(list.sessions[0]?.title, "Zebras");
    assert.equal(list.sessions[0]?.pinned, true);

    // Full-text search over bodies + titles, own sessions only.
    const search = (await (
      await fetch(h.base + "/v1/sessions?q=stripes", { headers: bearer(a.token) })
    ).json()) as { sessions: { id: string }[] };
    assert.deepEqual(search.sessions.map((row) => row.id), [first.sessionId]);
    const bSearch = (await (
      await fetch(h.base + "/v1/sessions?q=zebras", { headers: bearer(b.token) })
    ).json()) as { sessions: unknown[] };
    assert.deepEqual(bSearch.sessions, []);

    // Archive hides from default list, shows under ?archived=1.
    await fetch(h.base + "/v1/sessions/" + second.sessionId, {
      method: "PATCH",
      headers: jsonHeaders(a.token),
      body: JSON.stringify({ archived: true })
    });
    const visible = (await (await fetch(h.base + "/v1/sessions", { headers: bearer(a.token) })).json()) as {
      sessions: { id: string }[];
    };
    assert.deepEqual(visible.sessions.map((row) => row.id), [first.sessionId]);
    const archived = (await (
      await fetch(h.base + "/v1/sessions?archived=1", { headers: bearer(a.token) })
    ).json()) as { sessions: { id: string; archived: boolean }[] };
    assert.deepEqual(archived.sessions.map((row) => row.id), [second.sessionId]);
    assert.equal(archived.sessions[0]?.archived, true);

    // Export md + json as downloads.
    const md = await fetch(h.base + "/v1/sessions/" + first.sessionId + "/export?format=md", {
      headers: bearer(a.token)
    });
    assert.equal(md.status, 200);
    assert.match(md.headers.get("content-disposition") ?? "", /attachment/);
    const mdText = await md.text();
    assert.match(mdText, /# Zebras/);
    assert.match(mdText, /tell me about zebras/);
    const jsonExport = (await (
      await fetch(h.base + "/v1/sessions/" + first.sessionId + "/export?format=json", {
        headers: bearer(a.token)
      })
    ).json()) as { title: string; messages: { role: string }[] };
    assert.equal(jsonExport.title, "Zebras");
    assert.ok(jsonExport.messages.length >= 4);
    assert.equal(
      (await fetch(h.base + "/v1/sessions/" + first.sessionId + "/export", { headers: bearer(b.token) })).status,
      404
    );

    // Regenerate: last assistant tail truncated and rerun (SSE).
    const before = await h.agent.getSession(first.sessionId);
    const beforeCount = before?.messages.length ?? 0;
    const regen = await fetch(h.base + "/v1/sessions/" + first.sessionId + "/regenerate", {
      method: "POST",
      headers: { ...bearer(a.token), accept: "text/event-stream" }
    });
    assert.equal(regen.status, 200);
    assert.match(await regen.text(), /event: done/);
    const afterRegen = await h.agent.getSession(first.sessionId);
    assert.equal(afterRegen?.messages.length, beforeCount, "tail replaced, not appended");
    assert.equal(afterRegen?.messages.at(-2)?.content, "and their stripes");

    // Edit the first user message: everything after it is replaced.
    const firstUserIndex = (afterRegen?.messages ?? []).findIndex((message) => message.role === "user");
    const edit = await fetch(h.base + "/v1/sessions/" + first.sessionId + "/edit", {
      method: "POST",
      headers: jsonHeaders(a.token),
      body: JSON.stringify({ messageIndex: firstUserIndex, text: "tell me about giraffes" })
    });
    assert.equal(edit.status, 200);
    const afterEdit = await h.agent.getSession(first.sessionId);
    const contents = (afterEdit?.messages ?? []).map((message) => message.content).join("\n");
    assert.match(contents, /giraffes/);
    assert.doesNotMatch(contents, /stripes/);
    // Editing an assistant message is rejected.
    const assistantIndex = (afterEdit?.messages ?? []).findIndex((message) => message.role === "assistant");
    assert.equal(
      (await fetch(h.base + "/v1/sessions/" + first.sessionId + "/edit", {
        method: "POST",
        headers: jsonHeaders(a.token),
        body: JSON.stringify({ messageIndex: assistantIndex, text: "nope" })
      })).status,
      400
    );
  } finally {
    await h.close();
  }
});

test("console api: memory/personal panels, artifacts, usage, push subscribe", async () => {
  const h = await harness();
  try {
    const a = await signUp(h, "a@example.com");
    const b = await signUp(h, "b@example.com");
    const now = new Date().toISOString();
    await h.store.put("memories", {
      id: "mem_a", accountId: a.id, text: "likes tea", tags: [], source: "chat", sessionId: "s", createdAt: now
    });
    await h.store.put("memories", {
      id: "mem_b", accountId: b.id, text: "likes coffee", tags: [], source: "chat", sessionId: "s", createdAt: now
    });
    await h.store.put("todos", {
      id: "todo_a", accountId: a.id, title: "ship it", status: "open", priority: "high",
      createdAt: now, updatedAt: now
    });
    await h.store.put("goals", {
      id: "goal_a", accountId: a.id, title: "launch", status: "active", progress: [],
      createdAt: now, updatedAt: now
    });
    await h.store.put("people", {
      id: "person_a", accountId: a.id, name: "Ada", aliases: [], createdAt: now, updatedAt: now
    });

    const memories = (await (await fetch(h.base + "/v1/memory", { headers: bearer(a.token) })).json()) as {
      memories: { id: string; text: string }[];
    };
    assert.deepEqual(memories.memories.map((row) => row.id), ["mem_a"]);
    assert.equal(
      (await fetch(h.base + "/v1/memory/mem_b", {
        method: "PUT",
        headers: jsonHeaders(a.token),
        body: JSON.stringify({ text: "hax" })
      })).status,
      404
    );
    const edited = await fetch(h.base + "/v1/memory/mem_a", {
      method: "PUT",
      headers: jsonHeaders(a.token),
      body: JSON.stringify({ text: "likes green tea" })
    });
    assert.equal(((await edited.json()) as { memory: { text: string } }).memory.text, "likes green tea");
    assert.equal(
      (await fetch(h.base + "/v1/memory/mem_a", { method: "DELETE", headers: bearer(b.token) })).status,
      404
    );
    assert.equal(
      (await fetch(h.base + "/v1/memory/mem_a", { method: "DELETE", headers: bearer(a.token) })).status,
      200
    );

    for (const [table, id] of [["todos", "todo_a"], ["goals", "goal_a"], ["people", "person_a"]] as const) {
      const body = (await (
        await fetch(h.base + "/v1/personal/" + table, { headers: bearer(a.token) })
      ).json()) as Record<string, { id: string; accountId?: string }[]>;
      assert.deepEqual(body[table]?.map((row) => row.id), [id], table);
      assert.equal(body[table]?.[0]?.accountId, undefined, "accountId stripped");
      const bBody = (await (
        await fetch(h.base + "/v1/personal/" + table, { headers: bearer(b.token) })
      ).json()) as Record<string, unknown[]>;
      assert.deepEqual(bBody[table], [], table + " isolated");
    }

    // Artifacts from the account workspace.
    const workspace = h.agent.workspaceDirFor(a.id);
    await mkdir(join(workspace, "documents"), { recursive: true });
    await mkdir(join(workspace, "apps", "demo"), { recursive: true });
    await mkdir(join(workspace, "charts"), { recursive: true });
    await writeFile(join(workspace, "documents", "report.md"), "# Report\nbody");
    await writeFile(join(workspace, "apps", "demo", "index.html"), "<h1>demo</h1>");
    await writeFile(join(workspace, "charts", "sales.svg"), "<svg/>");
    const artifacts = (await (
      await fetch(h.base + "/v1/artifacts", { headers: bearer(a.token) })
    ).json()) as { artifacts: { path: string; kind: string; size: number }[] };
    const byPath = new Map(artifacts.artifacts.map((row) => [row.path, row]));
    assert.equal(byPath.get("documents/report.md")?.kind, "document");
    assert.equal(byPath.get("apps/demo")?.kind, "app");
    assert.equal(byPath.get("charts/sales.svg")?.kind, "chart");
    const bArtifacts = (await (
      await fetch(h.base + "/v1/artifacts", { headers: bearer(b.token) })
    ).json()) as { artifacts: unknown[] };
    assert.deepEqual(bArtifacts.artifacts, []);
    const content = (await (
      await fetch(h.base + "/v1/artifacts/content?path=" + encodeURIComponent("documents/report.md"), {
        headers: bearer(a.token)
      })
    ).json()) as { content: string; truncated: boolean };
    assert.match(content.content, /# Report/);
    assert.equal(content.truncated, false);
    for (const bad of ["../accounts", "documents/../../etc/passwd", "uploads/x.txt"]) {
      assert.equal(
        (await fetch(h.base + "/v1/artifacts/content?path=" + encodeURIComponent(bad), {
          headers: bearer(a.token)
        })).status,
        404,
        bad
      );
    }

    // Usage: own counts + numeric model totals, never model names.
    await fetch(h.base + "/v1/chat", {
      method: "POST",
      headers: jsonHeaders(a.token),
      body: JSON.stringify({ text: "count me" })
    });
    const usageRes = await fetch(h.base + "/v1/account/usage", { headers: bearer(a.token) });
    const usageText = await usageRes.text();
    assert.doesNotMatch(usageText, /secret-model-name/);
    const usage = JSON.parse(usageText) as {
      sessions: number;
      messages: number;
      uploadsBytes: number;
      modelUsage: { calls: number };
    };
    assert.equal(usage.sessions, 1);
    assert.ok(usage.messages >= 2);
    assert.equal(usage.modelUsage.calls, 3);

    // Push key + subscribe/unsubscribe, scoped.
    const key = (await (await fetch(h.base + "/v1/push/key", { headers: bearer(a.token) })).json()) as {
      publicKey: string;
    };
    assert.equal(Buffer.from(key.publicKey, "base64url").length, 65);
    const ecdh = createECDH("prime256v1");
    ecdh.generateKeys();
    const subscription = {
      endpoint: "https://push.example.com/sub/1",
      keys: {
        p256dh: ecdh.getPublicKey().toString("base64url"),
        auth: randomBytes(16).toString("base64url")
      }
    };
    assert.equal(
      (await fetch(h.base + "/v1/push/subscribe", {
        method: "POST",
        headers: jsonHeaders(a.token),
        body: JSON.stringify({ endpoint: "http://insecure.example.com", keys: subscription.keys })
      })).status,
      400
    );
    assert.equal(
      (await fetch(h.base + "/v1/push/subscribe", {
        method: "POST",
        headers: jsonHeaders(a.token),
        body: JSON.stringify(subscription)
      })).status,
      201
    );
    // B cannot delete A's subscription by endpoint.
    assert.equal(
      (await fetch(h.base + "/v1/push/subscribe", {
        method: "DELETE",
        headers: jsonHeaders(b.token),
        body: JSON.stringify({ endpoint: subscription.endpoint })
      })).status,
      404
    );
    assert.equal(
      (await fetch(h.base + "/v1/push/subscribe", {
        method: "DELETE",
        headers: jsonHeaders(a.token),
        body: JSON.stringify({ endpoint: subscription.endpoint })
      })).status,
      200
    );
  } finally {
    await h.close();
  }
});

test("usage endpoint: quota is own-account only, anonymous rejected, no model names", async () => {
  const h = await harness();
  try {
    const anon = await fetch(h.base + "/v1/account/usage");
    assert.equal(anon.status, 401);
    const a = await signUp(h, "quota-a@example.com");
    const own = await fetch(h.base + "/v1/account/usage", { headers: bearer(a.token) });
    assert.equal(own.status, 200);
    const body = (await own.json()) as {
      quota: { requestsUsed: number; requestsBudget: number } | null;
    };
    assert.equal(body.quota?.requestsUsed, a.id.length);
    assert.equal(body.quota?.requestsBudget, 50);
    assert.ok(!JSON.stringify(body).includes("secret-model-name"));
    const operator = await fetch(h.base + "/v1/account/usage", {
      headers: { authorization: "Bearer operator-key" }
    });
    assert.equal(operator.status, 200);
    assert.equal(((await operator.json()) as { quota: unknown }).quota, null);
  } finally {
    await h.close();
  }
});
