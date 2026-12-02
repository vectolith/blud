import { get, list } from "@vercel/blob";
import {
  profileMemoryBackend,
  ProfileMemoryConflictError,
} from "@db/services/profile-memory";
import { assertBlobStoreCredentials } from "../blob-credentials";

const prefix = "eve/memory/file/";
const maximumBytes = 65_536;

export async function migrateProfileMemory(
  credentials: { readonly storeId: string; readonly token: string },
  signal: AbortSignal
) {
  assertBlobStoreCredentials(credentials);
  let cursor: string | undefined;
  let count = 0;
  const cursors = new Set<string>();
  /* oxlint-disable eslint/no-await-in-loop -- Import and verify each document before advancing the source cursor. */
  do {
    signal.throwIfAborted();
    const page = await list({
      ...credentials,
      cursor,
      prefix,
      abortSignal: signal,
    });
    for (const blob of page.blobs) {
      const match = /^eve\/memory\/file\/([^/]+)\/MEMORY\.md$/u.exec(
        blob.pathname
      );
      if (!match?.[1] || blob.size > maximumBytes) {
        throw new Error(`Unexpected profile memory object: ${blob.pathname}`);
      }
      const key = decodeURIComponent(match[1]);
      if (encodeURIComponent(key) !== match[1]) {
        throw new Error(`Invalid profile memory object: ${blob.pathname}`);
      }
      const source = await get(blob.pathname, {
        ...credentials,
        access: "private",
        abortSignal: signal,
        headers: { "accept-encoding": "identity" },
        useCache: false,
      });
      if (
        source?.statusCode !== 200 ||
        source.blob.etag !== blob.etag ||
        source.blob.size !== blob.size
      ) {
        throw new Error(
          `Profile memory changed during migration: ${blob.pathname}`
        );
      }
      const reader = source.stream.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maximumBytes) {
            await reader.cancel();
            throw new Error(`Invalid profile memory size: ${blob.pathname}`);
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      if (total !== blob.size) {
        throw new Error(`Invalid profile memory size: ${blob.pathname}`);
      }
      const content = new TextDecoder("utf-8", { fatal: true }).decode(
        Buffer.concat(chunks)
      );
      try {
        await profileMemoryBackend.write({
          content,
          expectedVersion: null,
          key,
          signal,
        });
      } catch (error) {
        if (!(error instanceof ProfileMemoryConflictError)) throw error;
      }
      const existing = await profileMemoryBackend.read({ key, signal });
      if (existing?.content !== content) {
        throw new Error(`Profile memory destination differs: ${blob.pathname}`);
      }
      count += 1;
    }
    if (page.hasMore && (!page.cursor || cursors.has(page.cursor))) {
      throw new Error("Profile memory listing did not advance its cursor.");
    }
    if (page.cursor) cursors.add(page.cursor);
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  /* oxlint-enable eslint/no-await-in-loop */
  if (count === 0) {
    throw new Error(
      "No profile memory documents found; verify the source store."
    );
  }
  return count;
}
