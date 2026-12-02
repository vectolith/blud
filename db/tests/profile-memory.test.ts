import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Database from "@db";
import * as schema from "../schema";
import {
  profileMemoryBackend,
  ProfileMemoryConflictError,
} from "../services/profile-memory";

const blobMocks = vi.hoisted(() => ({
  // oxlint-disable-next-line vitest/require-mock-type-parameters -- This mock supplies the migration boundary only.
  list: vi.fn(),
  // oxlint-disable-next-line vitest/require-mock-type-parameters -- This mock supplies the migration boundary only.
  get: vi.fn(),
}));
vi.mock("@vercel/blob", () => blobMocks);
import { migrateProfileMemory } from "../../scripts/profile-memory/migrate";

const databases: PGlite[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(databases.splice(0).map((database) => database.close()));
});

describe("PostgreSQL profile memory", () => {
  it("preserves documents and rejects concurrent or stale writes", async () => {
    const client = new PGlite();
    databases.push(client);
    await client.exec(
      await readFile(
        new URL("../migrations/0018_daily_owl.sql", import.meta.url),
        "utf8"
      )
    );
    const database = drizzle(client, { schema });
    // SAFETY: PGlite implements the query-builder surface used here.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The test swaps only the Drizzle driver.
    vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
    const signal = new AbortController().signal;
    const key = "scope-1";
    expect(await profileMemoryBackend.read({ key, signal })).toBeNull();
    const results = await Promise.allSettled([
      profileMemoryBackend.write({
        key,
        signal,
        content: "first",
        expectedVersion: null,
      }),
      profileMemoryBackend.write({
        key,
        signal,
        content: "second",
        expectedVersion: null,
      }),
    ]);
    expect(
      results.filter((result) => result.status === "fulfilled")
    ).toHaveLength(1);
    const failed = results.find((result) => result.status === "rejected");
    expect(failed?.reason).toBeInstanceOf(ProfileMemoryConflictError);
    const initial = await profileMemoryBackend.read({ key, signal });
    if (!initial) throw new Error("Missing winning document.");
    const updated = await profileMemoryBackend.write({
      key,
      signal,
      content: "updated",
      expectedVersion: initial.version,
    });
    expect(updated.version).not.toBe(initial.version);
    await expect(
      profileMemoryBackend.write({
        key,
        signal,
        content: "stale",
        expectedVersion: initial.version,
      })
    ).rejects.toBeInstanceOf(ProfileMemoryConflictError);
    expect(await profileMemoryBackend.read({ key, signal })).toEqual(updated);
    expect(
      await profileMemoryBackend.read({ key: "another-scope", signal })
    ).toBeNull();
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    await expect(
      profileMemoryBackend.write({
        key,
        signal: controller.signal,
        content: "cancelled",
        expectedVersion: updated.version,
      })
    ).rejects.toThrow("cancelled");
    expect(await profileMemoryBackend.read({ key, signal })).toEqual(updated);
  });

  it("imports old documents without overwriting newer destination data", async () => {
    const client = new PGlite();
    databases.push(client);
    await client.exec(
      await readFile(
        new URL("../migrations/0018_daily_owl.sql", import.meta.url),
        "utf8"
      )
    );
    const database = drizzle(client, { schema });
    // SAFETY: PGlite implements the query-builder surface used here.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The test swaps only the Drizzle driver.
    vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
    const content =
      "<!-- eve-memory-file-v1 lastAllocatedIndex=0 -->\n0. fact\n";
    const blob = {
      pathname: "eve/memory/file/scope%3Aone/MEMORY.md",
      size: Buffer.byteLength(content),
      etag: '"original"',
    };
    blobMocks.list.mockResolvedValue({ blobs: [blob], hasMore: false });
    blobMocks.get.mockImplementation(() => ({
      blob,
      statusCode: 200,
      stream: new Response(content).body,
    }));
    const signal = new AbortController().signal;
    const credentials = {
      storeId: "source",
      token: "vercel_blob_rw_source_test",
    };
    expect(await migrateProfileMemory(credentials, signal)).toBe(1);
    expect(await migrateProfileMemory(credentials, signal)).toBe(1);
    const document = await profileMemoryBackend.read({
      key: "scope:one",
      signal,
    });
    if (!document) throw new Error("Missing imported document.");
    expect(document.content).toBe(content);
    await profileMemoryBackend.write({
      key: "scope:one",
      content: "updated",
      expectedVersion: document.version,
      signal,
    });
    await expect(migrateProfileMemory(credentials, signal)).rejects.toThrow(
      "destination differs"
    );
    expect(
      (await profileMemoryBackend.read({ key: "scope:one", signal }))?.content
    ).toBe("updated");
  });
});
