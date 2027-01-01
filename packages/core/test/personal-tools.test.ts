import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { loadConfig } from "@blud/core/config.js";
import { FileStore, type Store } from "@blud/core/store.js";
import { ToolError, ToolRegistry, type ToolContext } from "@blud/core/tools.js";
import { registerMemoryTools } from "@blud/core/tools/memory.js";
import { registerPersonalTools } from "@blud/core/tools/personal.js";

type Rec = Record<string, any>;

interface Fixture {
  store: Store;
  registry: ToolRegistry;
  cleanup: () => Promise<void>;
}

async function fixture(withMemoryTools = false): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), "blud-personal-"));
  const store = new FileStore(dir);
  await store.init();
  const registry = new ToolRegistry();
  registerPersonalTools(registry);
  if (withMemoryTools) registerMemoryTools(registry);
  return {
    store,
    registry,
    cleanup: async () => {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  };
}

/** accountId undefined = operator scope, exactly like memory tenancy. */
function context(store: Store, accountId?: string): ToolContext {
  const config = loadConfig({});
  return {
    config,
    store,
    workspaceDir: config.workspaceDir,
    sessionId: "session-1",
    ...(accountId ? { accountId } : {})
  };
}

async function call(
  f: Fixture,
  name: string,
  args: Record<string, unknown>,
  accountId?: string
): Promise<any> {
  return f.registry.call(name, args, context(f.store, accountId));
}

const A = "acct-a";
const B = "acct-b";

describe("personal tools", () => {
  it("registers every tool with a lazy-loading group and keywords", async () => {
    const f = await fixture();
    try {
      assert.deepEqual(f.registry.names(), [
        "goal_add", "goal_list", "goal_update",
        "memory_forget", "memory_list",
        "note_delete", "note_list", "note_read", "note_save",
        "people_delete", "people_list", "people_save", "people_search",
        "session_search",
        "todo_add", "todo_list", "todo_update",
        "tracking_add", "tracking_list", "tracking_update"
      ]);
      const groups: Record<string, string> = {
        todo_add: "todo", goal_add: "goals", tracking_add: "tracking",
        people_save: "people", memory_list: "memory", memory_forget: "memory",
        session_search: "sessions", note_save: "notes"
      };
      for (const name of f.registry.names()) {
        const tool = f.registry.get(name);
        assert.ok(tool?.group, name + " has a group");
        assert.ok((tool?.keywords?.length ?? 0) > 0, name + " has keywords");
        if (groups[name]) assert.equal(tool?.group, groups[name]);
      }
    } finally {
      await f.cleanup();
    }
  });

  it("todo CRUD, sorting, validation and account isolation", async () => {
    const f = await fixture();
    try {
      const low = await call(f, "todo_add", { title: "Water plants", priority: "low" }, A);
      const high = await call(
        f, "todo_add",
        { title: "File taxes", priority: "high", due: "2026-04-15", notes: "Use the folder" },
        A
      );
      await call(f, "todo_add", { title: "B secret task" }, B);
      await call(f, "todo_add", { title: "Operator task" });

      const listA = (await call(f, "todo_list", {}, A)) as Rec[];
      assert.deepEqual(listA.map((t) => t.title), ["File taxes", "Water plants"]);
      assert.equal(listA[0]?.due, "2026-04-15");
      assert.deepEqual(
        ((await call(f, "todo_list", {}, B)) as Rec[]).map((t) => t.title),
        ["B secret task"]
      );
      assert.deepEqual(
        ((await call(f, "todo_list", {})) as Rec[]).map((t) => t.title),
        ["Operator task"]
      );

      // Another account cannot mutate (or even confirm) A's todo by id.
      await assert.rejects(call(f, "todo_update", { id: high.id, complete: true }, B), ToolError);
      await assert.rejects(call(f, "todo_update", { id: high.id, delete: true }), ToolError);
      assert.equal(((await call(f, "todo_list", { status: "open" }, A)) as Rec[]).length, 2);

      const done = await call(f, "todo_update", { id: high.id, complete: true }, A);
      assert.equal(done.status, "done");
      assert.ok(done.completedAt);
      assert.deepEqual(
        ((await call(f, "todo_list", { status: "done" }, A)) as Rec[]).map((t) => t.id),
        [high.id]
      );

      const reopened = await call(
        f, "todo_update",
        { id: high.id, status: "open", title: "File taxes early", due: null, notes: null },
        A
      );
      assert.equal(reopened.status, "open");
      assert.equal(reopened.title, "File taxes early");
      assert.equal(reopened.due, undefined);
      assert.equal(reopened.completedAt, undefined);

      assert.deepEqual(await call(f, "todo_update", { id: low.id, delete: true }, A), {
        id: low.id,
        deleted: true
      });
      assert.equal(((await call(f, "todo_list", {}, A)) as Rec[]).length, 1);

      await assert.rejects(call(f, "todo_add", { title: "  " }, A), ToolError);
      await assert.rejects(call(f, "todo_add", { title: "x".repeat(501) }, A), ToolError);
      await assert.rejects(call(f, "todo_add", { title: "ok", due: "2026-02-31" }, A), ToolError);
      await assert.rejects(call(f, "todo_add", { title: "ok", due: "next friday" }, A), ToolError);
      await assert.rejects(call(f, "todo_add", { title: "ok", priority: "urgent" }, A), ToolError);
      await assert.rejects(call(f, "todo_list", { status: "pending" }, A), ToolError);
    } finally {
      await f.cleanup();
    }
  });

  it("goal CRUD with progress appends and isolation", async () => {
    const f = await fixture();
    try {
      const goal = await call(
        f, "goal_add",
        { title: "Run a marathon", why: "Health", targetDate: "2027-03-01", progressNote: "Signed up" },
        A
      );
      assert.equal(goal.status, "active");
      assert.equal(goal.progress.length, 1);

      const listed = (await call(f, "goal_list", {}, A)) as Rec[];
      assert.equal(listed.length, 1);
      assert.equal(listed[0]?.progress, undefined);
      assert.equal(listed[0]?.progressCount, 1);
      assert.equal(listed[0]?.latestProgress.note, "Signed up");
      assert.deepEqual(await call(f, "goal_list", {}, B), []);
      await assert.rejects(
        call(f, "goal_update", { id: goal.id, progressNote: "hijack" }, B),
        ToolError
      );

      const updated = await call(
        f, "goal_update",
        { id: goal.id, progressNote: "Ran 10k", status: "paused", targetDate: null },
        A
      );
      assert.deepEqual(updated.progress.map((p: Rec) => p.note), ["Signed up", "Ran 10k"]);
      assert.equal(updated.status, "paused");
      assert.equal(updated.targetDate, undefined);
      assert.equal(((await call(f, "goal_list", { status: "active" }, A)) as Rec[]).length, 0);
      assert.equal(((await call(f, "goal_list", { status: "paused" }, A)) as Rec[]).length, 1);

      await assert.rejects(
        call(f, "goal_update", { id: goal.id, progressNote: "x".repeat(2001) }, A),
        ToolError
      );
      assert.deepEqual(await call(f, "goal_update", { id: goal.id, delete: true }, A), {
        id: goal.id,
        deleted: true
      });
      assert.deepEqual(await call(f, "goal_list", {}, A), []);
    } finally {
      await f.cleanup();
    }
  });

  it("tracking CRUD with kind/status filters and isolation", async () => {
    const f = await fixture();
    try {
      const flight = await call(
        f, "tracking_add",
        { kind: "reservation", title: "Flight to Lisbon", when: "2026-12-20T09:00:00Z", details: "Seat 14A" },
        A
      );
      await call(f, "tracking_add", { kind: "delivery", title: "Keyboard parcel" }, A);
      await call(f, "tracking_add", { kind: "reservation", title: "B hotel" }, B);

      assert.equal(((await call(f, "tracking_list", {}, A)) as Rec[]).length, 2);
      assert.deepEqual(
        ((await call(f, "tracking_list", { kind: "reservation" }, A)) as Rec[]).map((t) => t.title),
        ["Flight to Lisbon"]
      );
      assert.deepEqual(
        ((await call(f, "tracking_list", {}, B)) as Rec[]).map((t) => t.title),
        ["B hotel"]
      );
      await assert.rejects(call(f, "tracking_update", { id: flight.id, status: "done" }, B), ToolError);

      const done = await call(f, "tracking_update", { id: flight.id, status: "done", details: null }, A);
      assert.equal(done.status, "done");
      assert.equal(done.details, undefined);
      assert.equal(((await call(f, "tracking_list", { status: "open" }, A)) as Rec[]).length, 1);

      await assert.rejects(call(f, "tracking_add", { kind: "chore", title: "x" }, A), ToolError);
      await assert.rejects(
        call(f, "tracking_add", { kind: "other", title: "x", details: "x".repeat(4001) }, A),
        ToolError
      );
    } finally {
      await f.cleanup();
    }
  });

  it("people upsert by normalized name, token search and isolation", async () => {
    const f = await fixture();
    try {
      const first = await call(
        f, "people_save",
        { name: "Ada Lovelace", relationship: "sister", notes: "Likes tea", aliases: ["Ads"] },
        A
      );
      assert.equal(first.created, true);
      const second = await call(
        f, "people_save",
        { name: "  ada   lovelace ", notes: "Prefers coffee now", aliases: ["Countess"] },
        A
      );
      assert.equal(second.id, first.id);
      assert.equal(second.created, false);
      assert.equal(second.relationship, "sister");
      assert.equal(second.notes, "Prefers coffee now");
      assert.deepEqual(second.aliases, ["Ads", "Countess"]);
      assert.equal(((await call(f, "people_list", {}, A)) as Rec[]).length, 1);

      // Same name under another account is a different person.
      const other = await call(f, "people_save", { name: "Ada Lovelace", notes: "B's Ada" }, B);
      assert.notEqual(other.id, first.id);
      assert.equal(((await call(f, "people_list", {}, B)) as Rec[])[0]?.notes, "B's Ada");
      assert.deepEqual(await call(f, "people_list", {}), []);

      assert.deepEqual(
        ((await call(f, "people_search", { query: "countess" }, A)) as Rec[]).map((p) => p.id),
        [first.id]
      );
      assert.deepEqual(await call(f, "people_search", { query: "countess" }, B), []);
      // Prefix token match and notes token match.
      assert.equal(((await call(f, "people_search", { query: "love" }, A)) as Rec[]).length, 1);
      assert.equal(((await call(f, "people_search", { query: "coffee" }, A)) as Rec[]).length, 1);
      assert.deepEqual(await call(f, "people_search", { query: "zebra" }, A), []);

      await assert.rejects(call(f, "people_save", { name: "x".repeat(201) }, A), ToolError);
      await assert.rejects(
        call(f, "people_save", { name: "Many Aliases", aliases: Array(21).fill("a") }, A),
        ToolError
      );
      await assert.rejects(call(f, "people_search", { query: "!!!" }, A), ToolError);
    } finally {
      await f.cleanup();
    }
  });

  it("memory_list newest first; memory_forget by id/query with guard and isolation", async () => {
    const f = await fixture(true);
    try {
      const seed = async (id: string, accountId: string | undefined, text: string, createdAt: string) =>
        f.store.put("memories", {
          id,
          ...(accountId ? { accountId } : {}),
          text,
          tags: [],
          source: "memory_save",
          sessionId: "s",
          createdAt
        });
      await seed("mem_a1", A, "dark mode", "2026-01-01T00:00:00.000Z");
      await seed("mem_a2", A, "dark mode is best", "2026-01-02T00:00:00.000Z");
      await seed("mem_a3", A, "likes tea", "2026-01-03T00:00:00.000Z");
      await seed("mem_b1", B, "dark mode", "2026-01-04T00:00:00.000Z");
      await seed("mem_op", undefined, "dark mode", "2026-01-05T00:00:00.000Z");
      // And one written through the real memory_save tool.
      const saved = await call(f, "memory_save", { text: "window seat please" }, A);

      const listed = (await call(f, "memory_list", { limit: 2 }, A)) as Rec[];
      assert.deepEqual(listed.map((m) => m.id), [saved.id, "mem_a3"]);
      assert.deepEqual(
        ((await call(f, "memory_list", {}, B)) as Rec[]).map((m) => m.id),
        ["mem_b1"]
      );

      // Exact match wins over substring supersets; other scopes untouched.
      assert.deepEqual(await call(f, "memory_forget", { query: "Dark Mode" }, A), {
        forgotten: 1,
        ids: ["mem_a1"]
      });
      assert.equal(((await call(f, "memory_list", {}, B)) as Rec[]).length, 1);
      assert.equal(((await call(f, "memory_list", {})) as Rec[]).length, 1);

      // Substring forget, then cross-account id forget is a no-op.
      assert.deepEqual(await call(f, "memory_forget", { query: "dark" }, A), {
        forgotten: 1,
        ids: ["mem_a2"]
      });
      assert.deepEqual(await call(f, "memory_forget", { id: "mem_b1" }, A), { forgotten: 0, ids: [] });
      assert.equal(((await call(f, "memory_list", {}, B)) as Rec[]).length, 1);
      assert.deepEqual(await call(f, "memory_forget", { id: "mem_a3" }, A), {
        forgotten: 1,
        ids: ["mem_a3"]
      });

      // Ambiguity guard: >5 substring matches refuse and delete nothing.
      for (let i = 0; i < 6; i += 1) {
        await seed("mem_c" + i, A, "common topic " + i, "2026-02-0" + (i + 1) + "T00:00:00.000Z");
      }
      await assert.rejects(call(f, "memory_forget", { query: "common topic" }, A), /matches 6/);
      const remaining = (await call(f, "memory_list", { limit: 50 }, A)) as Rec[];
      assert.equal(remaining.filter((m) => m.text.startsWith("common topic")).length, 6);
      // ...but forgetting one of them by id is fine.
      assert.deepEqual(await call(f, "memory_forget", { id: "mem_c0" }, A), {
        forgotten: 1,
        ids: ["mem_c0"]
      });

      await assert.rejects(call(f, "memory_forget", {}, A), ToolError);
      await assert.rejects(call(f, "memory_forget", { id: "x", query: "y" }, A), ToolError);
      assert.deepEqual(await call(f, "memory_forget", { query: "absent phrase" }, A), {
        forgotten: 0,
        ids: []
      });
    } finally {
      await f.cleanup();
    }
  });

  it("session_search only searches own sessions", async () => {
    const f = await fixture();
    try {
      const seedSession = async (
        id: string,
        accountId: string | undefined,
        updatedAt: string,
        messages: Array<{ role: string; content: string }>
      ) =>
        f.store.put("sessions", {
          id,
          channel: "web",
          ...(accountId ? { accountId } : {}),
          skills: [],
          createdAt: updatedAt,
          updatedAt,
          messages
        });
      await seedSession("ses_a1", A, "2026-03-01T00:00:00.000Z", [
        { role: "system", content: "Lisbon system prompt noise" },
        { role: "user", content: "Plan the Lisbon trip please" },
        { role: "assistant", content: "Lisbon hotels near Alfama are lovely" }
      ]);
      await seedSession("ses_a2", A, "2026-03-02T00:00:00.000Z", [
        { role: "user", content: "Cooking pasta tonight" },
        { role: "tool", content: "Lisbon tool output noise" }
      ]);
      await seedSession("ses_b1", B, "2026-03-03T00:00:00.000Z", [
        { role: "user", content: "Lisbon secret of B" }
      ]);
      await seedSession("ses_op", undefined, "2026-03-04T00:00:00.000Z", [
        { role: "user", content: "Lisbon operator chat" }
      ]);
      // A channel scope is just another accountId string.
      await seedSession("ses_chan", "channel:telegram:42", "2026-03-05T00:00:00.000Z", [
        { role: "user", content: "Lisbon channel chat" }
      ]);

      const resultsA = (await call(f, "session_search", { query: "Lisbon" }, A)) as Rec[];
      assert.deepEqual(resultsA.map((r) => r.sessionId), ["ses_a1"]);
      assert.equal(resultsA[0]?.title, "Plan the Lisbon trip please");
      assert.match(resultsA[0]?.snippet, /Lisbon/);
      assert.equal(resultsA[0]?.updatedAt, "2026-03-01T00:00:00.000Z");

      assert.deepEqual(
        ((await call(f, "session_search", { query: "Lisbon" }, B)) as Rec[]).map((r) => r.sessionId),
        ["ses_b1"]
      );
      assert.deepEqual(
        ((await call(f, "session_search", { query: "Lisbon" })) as Rec[]).map((r) => r.sessionId),
        ["ses_op"]
      );
      assert.deepEqual(
        ((await call(f, "session_search", { query: "Lisbon" }, "channel:telegram:42")) as Rec[]).map(
          (r) => r.sessionId
        ),
        ["ses_chan"]
      );
      assert.deepEqual(await call(f, "session_search", { query: "zebra" }, A), []);
      await assert.rejects(call(f, "session_search", { query: "!!!" }, A), ToolError);
    } finally {
      await f.cleanup();
    }
  });

  it("notes save/list/read with title upsert and isolation", async () => {
    const f = await fixture();
    try {
      const saved = await call(
        f, "note_save",
        { title: "Trip Plan", body: "# Lisbon\n\n- Alfama\n- Tram 28" },
        A
      );
      assert.equal(saved.created, true);
      const replaced = await call(
        f, "note_save",
        { title: "trip plan", body: "# Lisbon v2\n\n- Belém" },
        A
      );
      assert.equal(replaced.id, saved.id);
      assert.equal(replaced.created, false);

      const listed = (await call(f, "note_list", {}, A)) as Rec[];
      assert.equal(listed.length, 1);
      assert.equal(listed[0]?.body, undefined);
      assert.match(listed[0]?.preview, /Lisbon v2/);
      assert.equal(((await call(f, "note_list", { query: "belém" }, A)) as Rec[]).length, 1);
      assert.deepEqual(await call(f, "note_list", { query: "alfama" }, A), []);

      const byTitle = await call(f, "note_read", { title: "TRIP PLAN" }, A);
      assert.match(byTitle.body, /Belém/);
      const byId = await call(f, "note_read", { id: saved.id }, A);
      assert.equal(byId.id, saved.id);

      assert.deepEqual(await call(f, "note_list", {}, B), []);
      await assert.rejects(call(f, "note_read", { id: saved.id }, B), ToolError);
      await assert.rejects(call(f, "note_read", { title: "Trip Plan" }, B), ToolError);
      const bNote = await call(f, "note_save", { title: "Trip Plan", body: "B's own" }, B);
      assert.notEqual(bNote.id, saved.id);

      await assert.rejects(
        call(f, "note_save", { title: "Big", body: "x".repeat(20001) }, A),
        ToolError
      );
      await assert.rejects(call(f, "note_read", { id: saved.id, title: "Trip Plan" }, A), ToolError);
      await assert.rejects(call(f, "note_read", {}, A), ToolError);
    } finally {
      await f.cleanup();
    }
  });

  it("caps list limits and per-scope record counts", async () => {
    const f = await fixture();
    try {
      for (let i = 0; i < 3; i += 1) await call(f, "todo_add", { title: "task " + i }, A);
      assert.equal(((await call(f, "todo_list", { limit: 0 }, A)) as Rec[]).length, 1);
      assert.equal(((await call(f, "todo_list", { limit: 2 }, A)) as Rec[]).length, 2);
      assert.equal(((await call(f, "todo_list", { limit: 10000 }, A)) as Rec[]).length, 3);
      assert.equal(((await call(f, "memory_list", { limit: 10000 }, A)) as Rec[]).length, 0);

      // Seed A to the goal cap (200) directly; adding one more refuses,
      // while another scope still has room.
      for (let i = 0; i < 200; i += 1) {
        await f.store.put("goals", {
          id: "goal_seed_" + i,
          accountId: A,
          title: "seed " + i,
          status: "active",
          progress: [],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z"
        });
      }
      await assert.rejects(call(f, "goal_add", { title: "one too many" }, A), /limit reached/);
      const bGoal = await call(f, "goal_add", { title: "B still has room" }, B);
      assert.equal(bGoal.title, "B still has room");
    } finally {
      await f.cleanup();
    }
  });
});
