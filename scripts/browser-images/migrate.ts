import { createHash } from "node:crypto";
import { get } from "@vercel/blob";
import { and, asc, eq, gt, isNull } from "drizzle-orm";
import { browserImageArtifacts, db } from "@db";
import {
  maximumBrowserImageBytes,
  sniffBrowserImageMediaType,
} from "@shared/browser/artifact";
import { assertBlobStoreCredentials } from "../blob-credentials";

export async function migrateBrowserImages(
  credentials: { readonly storeId: string; readonly token: string },
  signal: AbortSignal
) {
  assertBlobStoreCredentials(credentials);
  let cursor: string | undefined;
  let count = 0;
  /* oxlint-disable eslint/no-await-in-loop -- Process bounded pages and verify each artifact before advancing. */
  for (;;) {
    signal.throwIfAborted();
    const rows = await db
      .select({
        id: browserImageArtifacts.id,
        byteSize: browserImageArtifacts.byteSize,
        contentHash: browserImageArtifacts.contentHash,
        mediaType: browserImageArtifacts.mediaType,
        storagePathname: browserImageArtifacts.storagePathname,
      })
      .from(browserImageArtifacts)
      .where(
        and(
          eq(browserImageArtifacts.status, "ready"),
          isNull(browserImageArtifacts.content),
          cursor ? gt(browserImageArtifacts.id, cursor) : undefined
        )
      )
      .orderBy(asc(browserImageArtifacts.id))
      .limit(100);
    if (rows.length === 0) break;
    for (const artifact of rows) {
      if (
        !artifact.byteSize ||
        artifact.byteSize > maximumBrowserImageBytes ||
        !artifact.contentHash ||
        !artifact.mediaType
      ) {
        throw new Error(`Invalid browser image manifest: ${artifact.id}`);
      }
      const source = await get(artifact.storagePathname, {
        ...credentials,
        access: "private",
        abortSignal: signal,
        headers: { "accept-encoding": "identity" },
        useCache: false,
      });
      if (
        source?.statusCode !== 200 ||
        source.blob.size !== artifact.byteSize ||
        source.blob.contentType !== artifact.mediaType
      ) {
        throw new Error(
          `Browser image source is unavailable or invalid: ${artifact.id}`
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
          if (total > maximumBrowserImageBytes || total > artifact.byteSize) {
            await reader.cancel();
            throw new Error(
              `Browser image exceeds its declared size: ${artifact.id}`
            );
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      const bytes = Buffer.concat(chunks);
      if (
        total !== artifact.byteSize ||
        createHash("sha256").update(bytes).digest("hex") !==
          artifact.contentHash ||
        sniffBrowserImageMediaType(bytes) !== artifact.mediaType
      ) {
        throw new Error(
          `Browser image failed integrity verification: ${artifact.id}`
        );
      }
      signal.throwIfAborted();
      const updated = await db
        .update(browserImageArtifacts)
        .set({ content: bytes })
        .where(
          and(
            eq(browserImageArtifacts.id, artifact.id),
            eq(browserImageArtifacts.status, "ready"),
            isNull(browserImageArtifacts.content),
            eq(browserImageArtifacts.storagePathname, artifact.storagePathname),
            eq(browserImageArtifacts.byteSize, artifact.byteSize),
            eq(browserImageArtifacts.contentHash, artifact.contentHash),
            eq(browserImageArtifacts.mediaType, artifact.mediaType)
          )
        )
        .returning({ content: browserImageArtifacts.content });
      if (
        updated.length !== 1 ||
        !updated[0]?.content ||
        !Buffer.from(updated[0].content).equals(bytes)
      ) {
        throw new Error(
          `Browser image changed during migration: ${artifact.id}`
        );
      }
      count += 1;
    }
    cursor = rows.at(-1)?.id;
  }
  const [remaining] = await db
    .select({ id: browserImageArtifacts.id })
    .from(browserImageArtifacts)
    .where(
      and(
        eq(browserImageArtifacts.status, "ready"),
        isNull(browserImageArtifacts.content)
      )
    )
    .limit(1);
  if (remaining) throw new Error("Unmigrated browser images remain.");
  /* oxlint-enable eslint/no-await-in-loop */
  return count;
}
