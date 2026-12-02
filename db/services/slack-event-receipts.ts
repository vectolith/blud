import { eq } from "drizzle-orm";
import { db, slackEventReceipts } from "@db";

export async function legacySlackEventSeen(eventId: string): Promise<boolean> {
  const legacyKey = eventId.replace(/[^A-Za-z0-9._-]/gu, "_");
  const [receipt] = await db
    .select({ legacyKey: slackEventReceipts.legacyKey })
    .from(slackEventReceipts)
    .where(eq(slackEventReceipts.legacyKey, legacyKey))
    .limit(1);
  return receipt !== undefined;
}

export async function importLegacySlackEventKey(legacyKey: string) {
  if (!/^[A-Za-z0-9._-]+$/u.test(legacyKey)) {
    throw new Error("Invalid legacy Slack event marker.");
  }
  const inserted = await db
    .insert(slackEventReceipts)
    .values({ legacyKey })
    .onConflictDoNothing()
    .returning({ legacyKey: slackEventReceipts.legacyKey });
  return inserted.length === 1;
}
