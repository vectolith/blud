import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { Agent, EchoModel, FileStore, ToolRegistry, loadConfig } from "@blud/core";
import { SkillRegistry } from "@blud/skills";
import { ChannelRegistry } from "@blud/runtime/channel-registry.js";
import { createRuntimeServer } from "@blud/runtime/server.js";
import { Scheduler } from "@blud/core/scheduler.js";

test("public pages: clean legal/about URLs, robots, sitemap, branded 404", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-public-"));
  const consoleDir = join(root, "console");
  await mkdir(consoleDir, { recursive: true });
  await writeFile(join(consoleDir, "index.html"), "<h1>blud</h1>");
  await writeFile(join(consoleDir, "about.html"), "<h1>Meet blud</h1>");
  await writeFile(join(consoleDir, "terms.html"), "<h1>blud terms</h1>");
  await writeFile(join(consoleDir, "privacy.html"), "<h1>blud privacy</h1>");
  await writeFile(join(consoleDir, "404.html"), "<h1>That page isn't here</h1>");
  await writeFile(join(consoleDir, "robots.txt"), "User-agent: *\nSitemap: https://blud.up.railway.app/sitemap.xml\n");
  await writeFile(join(consoleDir, "sitemap.xml"), "<urlset></urlset>");
  const store = new FileStore(join(root, "store"));
  await store.init();
  const config = { ...loadConfig({ BLUD_API_KEY: "op-key", BLUD_DATA_DIR: root, BLUD_WORKSPACE_DIR: join(root, "workspace") }), dataDir: root, workspaceDir: join(root, "workspace") };
  const tools = new ToolRegistry();
  const skills = new SkillRegistry([]);
  const agent = new Agent({ config, store, tools, provider: new EchoModel(), skills });
  const server = createRuntimeServer({
    config, store, agent, tools, skills,
    channels: new ChannelRegistry(store), adapters: new Map(),
    scheduler: new Scheduler(), consoleDir, log: () => undefined
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  try {
    for (const [path, needle] of [["/about", "Meet blud"], ["/terms", "blud terms"], ["/privacy", "blud privacy"]] as const) {
      const res = await fetch(base + path);
      assert.equal(res.status, 200, path);
      assert.match(res.headers.get("content-type") ?? "", /text\/html/);
      assert.ok((await res.text()).includes(needle), path);
    }
    const robots = await fetch(base + "/robots.txt");
    assert.equal(robots.status, 200);
    assert.match(robots.headers.get("content-type") ?? "", /text\/plain/);
    assert.ok((await robots.text()).includes("Sitemap:"));
    const sitemap = await fetch(base + "/sitemap.xml");
    assert.equal(sitemap.status, 200);
    assert.match(sitemap.headers.get("content-type") ?? "", /xml/);
    const missing = await fetch(base + "/no-such-page", { headers: { accept: "text/html" } });
    assert.equal(missing.status, 404);
    assert.ok((await missing.text()).includes("That page isn't here"));
    const reportAnon = await fetch(base + "/v1/report", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason: "bad output" }) });
    assert.equal(reportAnon.status, 401);
    const disposable = await fetch(base + "/v1/auth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "x@mailinator.com", password: "correct horse battery" }) });
    assert.equal(disposable.status, 202);
    assert.match(((await disposable.json()) as { message: string }).message, /verification code is on its way/);
    const missingJson = await fetch(base + "/no-such-page");
    assert.equal(missingJson.status, 404);
    assert.deepEqual(await missingJson.json(), { error: "not found" });
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});
