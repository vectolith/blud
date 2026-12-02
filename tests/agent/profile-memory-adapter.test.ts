import { beforeEach, expect, it, vi } from "vitest";
import type * as EveMemoryFile from "eve/memory/file";
import type * as ProfileMemory from "@db/services/profile-memory";
import { fileMemory, MemoryDocumentConflictError } from "eve/memory/file";
import {
  profileMemoryBackend,
  ProfileMemoryConflictError,
} from "@db/services/profile-memory";

vi.mock("eve/memory/file", async (importOriginal) => {
  const actual = await importOriginal<typeof EveMemoryFile>();
  return {
    ...actual,
    fileMemory: vi.fn<typeof actual.fileMemory>(actual.fileMemory),
  };
});

vi.mock("@db/services/profile-memory", async (importOriginal) => {
  const actual = await importOriginal<typeof ProfileMemory>();
  return {
    ...actual,
    profileMemoryBackend: {
      ...actual.profileMemoryBackend,
      write: vi.fn<typeof actual.profileMemoryBackend.write>(
        actual.profileMemoryBackend.write
      ),
    },
  };
});

beforeEach(() => {
  vi.mocked(profileMemoryBackend.write).mockReset();
});

it("translates storage conflicts for the Eve memory provider", async () => {
  await import("@agent/memory/profile");
  const backend = vi.mocked(fileMemory).mock.calls[0]?.[0]?.backend;
  if (!backend) throw new Error("Missing profile memory backend.");
  const input = {
    key: "scope",
    content: "updated",
    expectedVersion: "old-version",
    signal: new AbortController().signal,
  };
  vi.mocked(profileMemoryBackend.write).mockRejectedValueOnce(
    new ProfileMemoryConflictError("scope")
  );
  await expect(backend.write(input)).rejects.toBeInstanceOf(
    MemoryDocumentConflictError
  );

  const failure = new Error("database unavailable");
  vi.mocked(profileMemoryBackend.write).mockRejectedValueOnce(failure);
  await expect(backend.write(input)).rejects.toBe(failure);
});
