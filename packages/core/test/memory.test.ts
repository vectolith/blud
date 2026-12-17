import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { loadConfig } from "@blud/core/config.js";
import { FileStore, type Store } from "@blud/core/store.js";
import { SqliteStore } from "@blud/core/store_sqlite.js";
import { ToolError, ToolRegistry, type ToolContext } from "@blud/core/tools.js";
import { registerMemoryTools } from "@blud/core/tools/memory.js";

interface StoreFixture {
  store: Store;
  cleanup: () => Promise<void>;
}

async function fileFixture(): Promise<StoreFixture> {
  const dir = await mkdtemp(join(tmpdir(), "blud-memory-file-"));
  const store = new FileStore(dir);
  await store.init();
  return { store, cleanup: async () => { await store.close(); await rm(dir, { recursive: true, force: true }); } };
}

async function sqliteFixture(): Promise<StoreFixture> {
  const dir = await mkdtemp(join(tmpdir(), "blud-memory-sqlite-"));
  const store = new SqliteStore(join(dir, "store.db"));
  await store.init();
  return { store, cleanup: async () => { await store.close(); await rm(dir, { recursive: true, force: true }); } };
}

function context(store: Store, sessionId: string): ToolContext {
  const config = loadConfig({});
  return { config, store, workspaceDir: config.workspaceDir, sessionId };
}

function tools(): ToolRegistry {
  const registry = new ToolRegistry();
  registerMemoryTools(registry);
  return registry;
}

for (const [name, makeFixture] of [["file", fileFixture], ["sqlite", sqliteFixture]] as const) {
  describe("memory tools: " + name, () => {
    it("saves and searches across sessions within the operator scope", async () => {
      const fixture = await makeFixture();
      try {
        const registry = tools();
        const saved = (await registry.call("memory_save", { text: "Prefer dark mode", tags: ["preference", "ui"] }, context(fixture.store, "session-a"))) as {
          id: string;
          stored: boolean;
        };
        assert.equal(saved.stored, true);
        const results = (await registry.call("memory_search", { query: "DARK preference" }, context(fixture.store, "session-b"))) as Array<{
          id: string;
          text: string;
          tags: string[];
          createdAt: string;
          score: number;
        }>;
        assert.deepEqual(results[0], {
          id: saved.id,
          text: "Prefer dark mode",
          tags: ["preference", "ui"],
          createdAt: results[0]?.createdAt,
          score: 2
        });
      } finally {
        await fixture.cleanup();
      }
    });

    it("returns an empty array for a miss and clamps the limit", async () => {
      const fixture = await makeFixture();
      try {
        const registry = tools();
        for (let index = 0; index < 3; index += 1) {
          await registry.call("memory_save", { text: "shared topic " + index }, context(fixture.store, "session"));
        }
        assert.deepEqual(await registry.call("memory_search", { query: "absent" }, context(fixture.store, "other")), []);
        const one = (await registry.call("memory_search", { query: "shared", limit: 0 }, context(fixture.store, "other"))) as unknown[];
        const all = (await registry.call("memory_search", { query: "shared", limit: 100 }, context(fixture.store, "other"))) as unknown[];
        assert.equal(one.length, 1);
        assert.equal(all.length, 3);
      } finally {
        await fixture.cleanup();
      }
    });

    it("rejects missing or empty text and dedupes exact duplicate saves", async () => {
      const fixture = await makeFixture();
      try {
        const registry = tools();
        await assert.rejects(
          registry.call("memory_save", {}, context(fixture.store, "session")),
          (error: unknown) => error instanceof ToolError
        );
        await assert.rejects(
          registry.call("memory_save", { text: "   " }, context(fixture.store, "session")),
          (error: unknown) => error instanceof ToolError
        );
        const first = (await registry.call("memory_save", { text: "same" }, context(fixture.store, "session"))) as { id: string };
        const second = (await registry.call("memory_save", { text: "  same  " }, context(fixture.store, "session"))) as {
          id: string;
          duplicate?: boolean;
        };
        assert.equal(first.id, second.id);
        assert.equal(second.duplicate, true);
      } finally {
        await fixture.cleanup();
      }
    });

    it("registers both memory tools", () => {
      assert.deepEqual(tools().names(), ["memory_save", "memory_search"]);
    });
  });
}
