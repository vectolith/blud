/* oxlint-disable vitest/require-mock-type-parameters -- These mocks implement only the migration boundaries exercised here. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as ProfileMemory from "@db/services/profile-memory";
import { ProfileMemoryConflictError } from "@db/services/profile-memory";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  get: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
}));
vi.mock("@vercel/blob", () => ({ get: mocks.get, list: mocks.list }));
vi.mock("@db/services/profile-memory", async (importOriginal) => ({
  ...(await importOriginal<typeof ProfileMemory>()),
  profileMemoryBackend: { read: mocks.read, write: mocks.write },
}));

import { migrateProfileMemory } from "./migrate";

const credentials = {
  storeId: "store_source",
  token: "vercel_blob_rw_source_test",
};
const signal = new AbortController().signal;
const content =
  "<!-- eve-memory-file-v1 lastAllocatedIndex=0 -->\n0. example\n";
const pathname = "eve/memory/file/scope%3Aone/MEMORY.md";
const blob = { pathname, size: Buffer.byteLength(content), etag: '"original"' };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.list.mockResolvedValue({ blobs: [blob], hasMore: false });
  mocks.get.mockImplementation(() => ({
    blob,
    statusCode: 200,
    stream: new Response(content).body,
  }));
  mocks.write.mockResolvedValue({ content, version: "version" });
  mocks.read.mockResolvedValue({ content, version: "version" });
});

describe("profile memory migration", () => {
  it("rejects a token for a different source store before reading", async () => {
    await expect(
      migrateProfileMemory(
        { storeId: "store_other", token: credentials.token },
        signal
      )
    ).rejects.toThrow("token does not match the specified store");
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it("copies and verifies every page and can safely retry an identical copy", async () => {
    mocks.list
      .mockResolvedValueOnce({ blobs: [blob], hasMore: true, cursor: "next" })
      .mockResolvedValueOnce({ blobs: [blob], hasMore: false });
    mocks.write
      .mockResolvedValueOnce({ content, version: "version" })
      .mockRejectedValueOnce(new ProfileMemoryConflictError("scope:one"));
    mocks.read.mockResolvedValue({ content, version: "version" });
    await expect(migrateProfileMemory(credentials, signal)).resolves.toBe(2);
    expect(mocks.write).toHaveBeenCalledWith({
      key: "scope:one",
      content,
      expectedVersion: null,
      signal,
    });
    expect(mocks.list).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursor: "next", storeId: "store_source" })
    );
  });

  it("fails when an existing destination differs", async () => {
    mocks.write.mockRejectedValue(new ProfileMemoryConflictError("scope:one"));
    mocks.read.mockResolvedValue({ content: "different", version: "version" });
    await expect(migrateProfileMemory(credentials, signal)).rejects.toThrow(
      "destination differs"
    );
  });

  it("rejects a source changed after listing", async () => {
    mocks.get.mockResolvedValue({
      blob: { ...blob, etag: '"changed"' },
      statusCode: 200,
      stream: new Response(content).body,
    });
    await expect(migrateProfileMemory(credentials, signal)).rejects.toThrow(
      "changed during migration"
    );
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it("rejects unexpected or empty source listings", async () => {
    mocks.list.mockResolvedValue({ blobs: [], hasMore: false });
    await expect(migrateProfileMemory(credentials, signal)).rejects.toThrow(
      "No profile memory documents found"
    );
    mocks.list.mockResolvedValue({
      blobs: [{ ...blob, pathname: `${pathname}/unexpected` }],
      hasMore: false,
    });
    await expect(migrateProfileMemory(credentials, signal)).rejects.toThrow(
      "Unexpected profile memory object"
    );
  });
});
