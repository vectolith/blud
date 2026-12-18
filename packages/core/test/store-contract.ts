import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Entity, Store } from "@blud/core/store.js";

interface Thing extends Entity {
  id: string;
  label: string;
  n: number;
}

export interface StoreFixture {
  store: Store;
  /** Fresh handle on the same durable data, to prove writes survive a restart. */
  reopen: () => Promise<Store>;
  cleanup: () => Promise<void>;
}

/**
 * The storage contract every backend must satisfy. File and Postgres stores run
 * this same suite, so a backend cannot quietly drift from the other one.
 */
export function storeContractTests(name: string, makeFixture: () => Promise<StoreFixture>): void {
  describe("store contract: " + name, () => {
    it("round trips a value", async () => {
      const f = await makeFixture();
      try {
        const thing: Thing = { id: "a", label: "alpha", n: 1 };
        assert.deepEqual(await f.store.put("things", thing), thing);
        assert.deepEqual(await f.store.get<Thing>("things", "a"), thing);
      } finally {
        await f.cleanup();
      }
    });

    it("returns undefined for a missing row", async () => {
      const f = await makeFixture();
      try {
        assert.equal(await f.store.get<Thing>("things", "nope"), undefined);
      } finally {
        await f.cleanup();
      }
    });

    it("upserts without duplicating rows", async () => {
      const f = await makeFixture();
      try {
        await f.store.put("things", { id: "a", label: "one", n: 1 });
        await f.store.put("things", { id: "a", label: "two", n: 2 });
        const rows = await f.store.list<Thing>("things");
        assert.equal(rows.length, 1);
        assert.equal(rows[0]?.label, "two");
      } finally {
        await f.cleanup();
      }
    });

    it("lists in insertion order and keeps the original position on update", async () => {
      const f = await makeFixture();
      try {
        await f.store.put("things", { id: "a", label: "a", n: 1 });
        await f.store.put("things", { id: "b", label: "b", n: 2 });
        await f.store.put("things", { id: "c", label: "c", n: 3 });
        await f.store.put("things", { id: "a", label: "a2", n: 4 });
        const ids = (await f.store.list<Thing>("things")).map((row) => row.id);
        assert.deepEqual(ids, ["a", "b", "c"]);
      } finally {
        await f.cleanup();
      }
    });

    it("removes rows and reports whether anything was deleted", async () => {
      const f = await makeFixture();
      try {
        await f.store.put("things", { id: "a", label: "a", n: 1 });
        assert.equal(await f.store.remove("things", "a"), true);
        assert.equal(await f.store.remove("things", "a"), false);
        assert.equal(await f.store.get<Thing>("things", "a"), undefined);
      } finally {
        await f.cleanup();
      }
    });

    it("compacts to the live row count", async () => {
      const f = await makeFixture();
      try {
        await f.store.put("things", { id: "a", label: "a", n: 1 });
        await f.store.put("things", { id: "a", label: "a2", n: 2 });
        await f.store.put("things", { id: "b", label: "b", n: 3 });
        assert.equal(await f.store.compact("things"), 2);
        assert.equal((await f.store.list<Thing>("things")).length, 2);
      } finally {
        await f.cleanup();
      }
    });

    it("drops one table without touching the others", async () => {
      const f = await makeFixture();
      try {
        await f.store.put("things", { id: "a", label: "a", n: 1 });
        await f.store.put("others", { id: "x", label: "x", n: 9 });
        await f.store.drop("things");
        assert.equal((await f.store.list<Thing>("things")).length, 0);
        assert.equal((await f.store.list<Thing>("others")).length, 1);
      } finally {
        await f.cleanup();
      }
    });

    it("projects session summaries scoped, without bodies, with body search", async () => {
      const f = await makeFixture();
      try {
        assert.ok(f.store.listSessionSummaries, "backend provides the projection");
        const base = {
          channel: "api",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-02T00:00:00.000Z",
          skills: []
        };
        await f.store.put("sessions", {
          ...base,
          id: "s1",
          accountId: "alice",
          messages: [
            { role: "user", content: "  hello   world  " + "x".repeat(200) },
            { role: "assistant", content: "the Needle is here" }
          ]
        });
        await f.store.put("sessions", {
          ...base,
          id: "s2",
          accountId: "bob",
          messages: [{ role: "user", content: "needle from bob" }]
        });
        await f.store.put("sessions", { ...base, id: "s3", messages: [] });

        const alice = await f.store.listSessionSummaries({ accountId: "alice", query: "needle" });
        assert.equal(alice.length, 1, "scoped to the owner");
        assert.equal(alice[0]?.messageCount, 2);
        assert.equal(alice[0]?.searchMatch, true, "body search is case-insensitive");
        assert.ok((alice[0]?.preview.length ?? 99) <= 80);
        assert.match(alice[0]?.preview ?? "", /^hello world x+$/);
        assert.equal(
          (alice[0] as unknown as Record<string, unknown>).messages,
          undefined,
          "no message bodies in the projection"
        );

        const all = await f.store.listSessionSummaries({});
        assert.deepEqual(all.map((row) => row.id).sort(), ["s1", "s2", "s3"]);
        assert.equal(all.find((row) => row.id === "s3")?.messageCount, 0);
        const noMatch = await f.store.listSessionSummaries({ accountId: "alice", query: "absent" });
        assert.equal(noMatch[0]?.searchMatch, false);
      } finally {
        await f.cleanup();
      }
    });

    it("persists across a reopen", async () => {
      const f = await makeFixture();
      try {
        await f.store.put("things", { id: "a", label: "durable", n: 7 });
        const again = await f.reopen();
        try {
          const row = await again.get<Thing>("things", "a");
          assert.equal(row?.label, "durable");
        } finally {
          await again.close();
        }
      } finally {
        await f.cleanup();
      }
    });
  });
}
