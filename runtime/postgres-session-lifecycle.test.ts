import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as schema from "@db/schema";
import { PostgresSessionLifecycle } from "./postgres-session-lifecycle";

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
  };
});

const client = new PGlite();
const database = drizzle(client, { schema });
const lifecycle = new PostgresSessionLifecycle();
const scope = { sessionId: "s1", workspaceId: "w1", principalId: "p1" };

beforeAll(async () => {
  await migrate(database, { migrationsFolder: "db/migrations" });
  testDatabase.set(database);
}, 90_000);

beforeEach(async () => {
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
      state: "created",
      createdAt: new Date(),
    },
    {
      sessionId: "s2",
      workspaceId: "w2",
      createdByUserId: "p2",
      state: "created",
      createdAt: new Date(),
    },
  ]);
});

afterAll(async () => {
  await client.close();
});

describe("PostgresSessionLifecycle owner isolation", () => {
  it("returns sessions only for their workspace and principal", async () => {
    await expect(lifecycle.get(scope)).resolves.toMatchObject({ id: "s1" });
    await expect(lifecycle.get({ ...scope, principalId: "p2" })).resolves.toBeNull();
    await expect(lifecycle.get({ ...scope, workspaceId: "w2" })).resolves.toBeNull();
  });

  it("returns null for an unknown session identifier", async () => {
    await expect(lifecycle.get({ ...scope, sessionId: "missing" })).resolves.toBeNull();
  });

  it("rejects activation under a mismatched principal without changing state", async () => {
    await expect(lifecycle.activate({ ...scope, principalId: "p2" })).rejects.toThrow(
      "Session cannot be activated",
    );
    await expect(lifecycle.get(scope)).resolves.toMatchObject({ state: "created" });
    await expect(lifecycle.activate(scope)).resolves.toMatchObject({ state: "active" });
    await expect(lifecycle.activate(scope)).resolves.toMatchObject({ state: "active" });
  });

  it("rejects closure under a mismatched workspace or principal", async () => {
    await expect(lifecycle.close({ ...scope, workspaceId: "w2" })).rejects.toThrow(
      "Session not found",
    );
    await expect(lifecycle.close({ ...scope, principalId: "p2" })).rejects.toThrow(
      "Session not found",
    );
    await expect(lifecycle.get(scope)).resolves.toMatchObject({ state: "created" });
    await expect(lifecycle.close(scope)).resolves.toMatchObject({ state: "closed" });
    await expect(lifecycle.close(scope)).resolves.toMatchObject({ state: "closed" });
  });

  it("fails closed on an identifier collision with different ownership", async () => {
    await expect(
      lifecycle.create({ id: "s1", workspaceId: "w2", principalId: "p2" }),
    ).rejects.toThrow("already exists or is not owned");
    await expect(
      lifecycle.create({ id: "s1", workspaceId: "w1", principalId: "p1" }),
    ).resolves.toMatchObject({ id: "s1", workspaceId: "w1", principalId: "p1" });
  });
});
