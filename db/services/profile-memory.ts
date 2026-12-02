import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db, profileMemoryDocuments } from "@db";

export class ProfileMemoryConflictError extends Error {
  constructor(key: string) {
    super(
      `Profile memory document "${key}" changed before it could be updated.`
    );
    this.name = "ProfileMemoryConflictError";
  }
}

export const profileMemoryBackend = {
  read: async ({ key, signal }: { key: string; signal: AbortSignal }) => {
    signal.throwIfAborted();
    const [row] = await db
      .select({
        content: profileMemoryDocuments.content,
        version: profileMemoryDocuments.version,
      })
      .from(profileMemoryDocuments)
      .where(eq(profileMemoryDocuments.key, key))
      .limit(1);
    signal.throwIfAborted();
    return row ?? null;
  },
  write: async ({
    key,
    content,
    expectedVersion,
    signal,
  }: {
    key: string;
    content: string;
    expectedVersion: string | null;
    signal: AbortSignal;
  }) => {
    signal.throwIfAborted();
    const document = { content, version: randomUUID() };
    const rows =
      expectedVersion === null
        ? await db
            .insert(profileMemoryDocuments)
            .values({ key, ...document })
            .onConflictDoNothing()
            .returning()
        : await db
            .update(profileMemoryDocuments)
            .set(document)
            .where(
              and(
                eq(profileMemoryDocuments.key, key),
                eq(profileMemoryDocuments.version, expectedVersion)
              )
            )
            .returning();
    if (rows.length === 0) throw new ProfileMemoryConflictError(key);
    return document;
  },
};
