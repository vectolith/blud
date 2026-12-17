import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

import { loadConfig } from "@blud/core/config.js";
import { FileStore } from "@blud/core/store.js";
import { ToolError, ToolRegistry, type ToolContext } from "@blud/core/tools.js";
import { registerAppTools, zipFiles } from "@blud/core/tools/apps.js";

const execFileAsync = promisify(execFile);

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "blud-apps-"));
  const workspaceDir = join(dir, "workspace");
  const store = new FileStore(join(dir, "store"));
  await store.init();
  const registry = new ToolRegistry();
  registerAppTools(registry);
  const ctx: ToolContext = { config: loadConfig({}), store, workspaceDir, sessionId: "s1" };
  return {
    registry,
    ctx,
    workspaceDir,
    cleanup: async () => {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  };
}

describe("full-stack app tools", () => {
  it("scaffolds a runnable app and its smoke test passes", async () => {
    const fx = await fixture();
    try {
      const create = fx.registry.get("app_create");
      assert.ok(create);
      assert.equal(create.group, "apps");
      const result = (await create.run(
        {
          name: "Habit Tracker",
          description: "Track daily habits.",
          resource: "habits",
          fields: [
            { name: "title", type: "string" },
            { name: "streak", type: "number" },
            { name: "done", type: "boolean" }
          ]
        },
        fx.ctx
      )) as { path: string; files: string[]; downloadPath: string; zipBytes: number };
      assert.equal(result.path, "apps/habit-tracker");
      for (const expected of [
        "package.json", "server.mjs", "public/index.html", "public/app.js",
        "public/styles.css", "test.mjs", "README.md", ".env.example",
        "Dockerfile", "render.yaml"
      ]) {
        assert.ok(result.files.includes(expected), "missing " + expected);
      }
      assert.match(result.downloadPath, /^\/v1\/files\/download\?path=apps%2Fhabit-tracker\.zip$/);
      assert.ok(result.zipBytes > 0);
      const zip = await readFile(join(fx.workspaceDir, "apps/habit-tracker.zip"));
      assert.equal(zip.readUInt32LE(0), 0x04034b50); // local file header
      assert.ok(zip.includes(Buffer.from("habit-tracker/server.mjs")));

      // The scaffold actually runs: page + health + CRUD via its own test.
      const { stdout } = await execFileAsync(process.execPath, ["test.mjs"], {
        cwd: join(fx.workspaceDir, "apps/habit-tracker"),
        timeout: 30_000
      });
      assert.match(stdout, /smoke test ok/);

      // Duplicate scaffold is refused without overwrite.
      await assert.rejects(
        () => create.run({ name: "Habit Tracker" }, fx.ctx),
        (err: unknown) => err instanceof ToolError && /already exists/.test(err.message)
      );
    } finally {
      await fx.cleanup();
    }
  });

  it("app_files lists and re-zips; unknown apps and bad input fail honestly", async () => {
    const fx = await fixture();
    try {
      const create = fx.registry.get("app_create");
      const files = fx.registry.get("app_files");
      assert.ok(create && files);
      await create.run({ name: "notes" }, fx.ctx);
      const listed = (await files.run({ name: "notes" }, fx.ctx)) as { files: string[] };
      assert.ok(listed.files.includes("server.mjs"));
      assert.ok(!listed.files.some((f) => f.startsWith("data/")));
      await assert.rejects(() => files.run({ name: "nope" }, fx.ctx), ToolError);
      await assert.rejects(
        () => create.run({ name: "x", fields: [{ name: "Bad Name" }] }, fx.ctx),
        ToolError
      );
      await assert.rejects(
        () => create.run({ name: "x", resource: "../escape" }, fx.ctx),
        ToolError
      );
    } finally {
      await fx.cleanup();
    }
  });

  it("zip writer produces a central directory unzip can read", async () => {
    const zip = zipFiles([
      { name: "a.txt", data: Buffer.from("hello") },
      { name: "dir/b.txt", data: Buffer.from("world".repeat(100)) }
    ]);
    assert.equal(zip.readUInt32LE(zip.length - 22), 0x06054b50);
    assert.equal(zip.readUInt16LE(zip.length - 22 + 10), 2);
  });
});
