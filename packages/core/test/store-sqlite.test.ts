import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { SqliteStore } from "@blud/core/store_sqlite.js";
import { storeContractTests } from "./store-contract.js";

storeContractTests("sqlite", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-sqlite-"));
  const path = join(dir, "store.db");
  const store = new SqliteStore(path);
  await store.init();
  return {
    store,
    reopen: async () => {
      const again = new SqliteStore(path);
      await again.init();
      return again;
    },
    cleanup: async () => {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  };
});

test("SqliteStore survives a close and reopen", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-sqlite-"));
  const path = join(dir, "reopen.db");
  const first = new SqliteStore(path);
  await first.init();
  await first.put("notes", { id: "n1", text: "hello" });
  await first.close();

  const second = new SqliteStore(path);
  await second.init();
  const row = await second.get<{ id: string; text: string }>("notes", "n1");
  await second.close();
  await rm(dir, { recursive: true, force: true });
  if (row?.text !== "hello") throw new Error("row did not survive reopen");
});
