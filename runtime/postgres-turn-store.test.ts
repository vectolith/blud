import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as schema from "@db/schema";
import { PostgresNativeTurnStore } from "./postgres-turn-store";

const testDatabase = vi.hoisted(() => {
  let database: unknown;
  return {
    get: () => database,
    set: (next: unknown) => {
      database = next;
    },
  };
});

vi.mock("@db", async () => {
  const tables = await import("@db/schema");
  return {
    get db() {
      return testDatabase.get();
    },
    agentSessions: tables.agentSessions,
    runtimeTurnMessages: tables.runtimeTurnMessages,
  };
});

const client = new PGlite();
const database = drizzle(client, { schema });
const store = new PostgresNativeTurnStore();

beforeAll(async () => {
  await migrate(database, { migrationsFolder: "db/migrations" });
  testDatabase.set(database);
}, 90_000);

beforeEach(async () => {
  await database.delete(schema.runtimeTurnMessages);
  await database.delete(schema.agentSessions);
  await database.delete(schema.workspaceMemberships);
  await database.delete(schema.workspaces);

  await database.insert(schema.workspaces).values([
    { id: "w1", createdAt: new Date() },
    { id: "w2", createdAt: new Date() },
  ]);
  await database.insert(schema.workspaceMemberships).values([
    { workspaceId: "w1", userId: "p1", role: "owner", createdAt: new Date() },
    { workspaceId: "w2", userId: "p2", role: "owner", createdAt: new Date() },
  ]);
  await database.insert(schema.agentSessions).values([
    {
      sessionId: "s1",
      workspaceId: "w1",
      createdByUserId: "p1",
      state: "active",
      createdAt: new Date(),
    },
    {
      sessionId: "s2",
      workspaceId: "w2",
      createdByUserId: "p2",
      state: "active",
      createdAt: new Date(),
    },
  ]);
});

afterAll(async () => {
  await client.close();
});

describe("PostgresNativeTurnStore principal isolation", () => {
  it("allows the session owner to append and read their messages", async () => {
    await store.append("s1", "w1", "p1", {
      role: "user",
      id: "m1",
      content: "owner message",
      createdAt: Date.now(),
    });

    await expect(store.read("s1", "w1", "p1")).resolves.toMatchObject([
      { role: "user", id: "m1", content: "owner message" },
    ]);
  });

  it("rejects reads and writes from a different principal in the same workspace scope", async () => {
    await expect(store.read("s1", "w1", "p2")).rejects.toThrow(
      "Session not found for principal in workspace",
    );
    await expect(
      store.append("s1", "w1", "p2", {
        role: "user",
        id: "intruder",
        content: "unauthorized",
        createdAt: Date.now(),
      }),
    ).rejects.toThrow("Session not found for principal in workspace");

    await expect(database.select().from(schema.runtimeTurnMessages)).resolves.toEqual([]);
  });

  it("rejects a session paired with another workspace", async () => {
    await expect(store.read("s1", "w2", "p1")).rejects.toThrow(
      "Session not found for principal in workspace",
    );
    await expect(
      store.append("s1", "w2", "p1", {
        role: "user",
        id: "wrong-workspace",
        content: "unauthorized",
        createdAt: Date.now(),
      }),
    ).rejects.toThrow("Session not found for principal in workspace");

    await expect(database.select().from(schema.runtimeTurnMessages)).resolves.toEqual([]);
  });

  it("keeps another tenant's session history inaccessible", async () => {
    await store.append("s2", "w2", "p2", {
      role: "user",
      id: "m2",
      content: "tenant two",
      createdAt: Date.now(),
    });
    await expect(store.read("s2", "w2", "p2")).resolves.toMatchObject([
      { role: "user", id: "m2", content: "tenant two" },
    ]);
    await expect(store.read("s2", "w1", "p1")).rejects.toThrow(
      "Session not found for principal in workspace",
    );
    await expect(store.read("s2", "w2", "p1")).rejects.toThrow(
      "Session not found for principal in workspace",
    );
  });
});
