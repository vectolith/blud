import { randomUUID } from "node:crypto";
import { and, asc, count, eq, gt, lte, or, sql } from "drizzle-orm";
import { z } from "zod";
import { db, slackJobs } from "@db";

const leaseDurationMs = 180_000;
const jobFields = {
  eventId: z.string().min(1).max(255),
  prompt: z.string().min(1).max(1_000_000),
  channel: z.string().min(1).max(255),
  threadTs: z.string().min(1).max(255),
  createdAt: z.date().optional(),
};
const jobInputSchema = z.union([
  z.object({ ...jobFields, kind: z.literal("relay").optional() }),
  z.object({
    ...jobFields,
    kind: z.literal("turn"),
    userId: z.string().min(1).max(255),
    eventTs: z.string().min(1).max(255),
  }),
]);

export async function enqueueSlackJob(input: z.input<typeof jobInputSchema>) {
  const job = jobInputSchema.parse(input);
  const kind = job.kind ?? "relay";
  const userId = job.kind === "turn" ? job.userId : null;
  const eventTs = job.kind === "turn" ? job.eventTs : null;
  const [created] = await db
    .insert(slackJobs)
    .values({ ...job, kind, userId, eventTs })
    .onConflictDoNothing()
    .returning({ eventId: slackJobs.eventId });
  if (created) return { created: true, id: created.eventId };
  const existing = await db.query.slackJobs.findFirst({
    where: eq(slackJobs.eventId, job.eventId),
  });
  if (
    !existing ||
    existing.prompt !== job.prompt ||
    existing.channel !== job.channel ||
    existing.threadTs !== job.threadTs ||
    existing.kind !== kind ||
    existing.userId !== userId ||
    existing.eventTs !== eventTs
  ) {
    throw new Error("Slack event conflicts with an existing job.");
  }
  return { created: false, id: existing.eventId };
}

export async function claimSlackJob() {
  return db.transaction(async (tx) => {
    const [candidate] = await tx
      .select()
      .from(slackJobs)
      .where(
        or(
          eq(slackJobs.status, "queued"),
          and(
            eq(slackJobs.status, "running"),
            lte(slackJobs.leaseExpiresAt, sql`now()`)
          )
        )
      )
      .orderBy(asc(slackJobs.createdAt), asc(slackJobs.eventId))
      .limit(1)
      .for("update", { skipLocked: true });
    if (!candidate) return null;
    const [claimed] = await tx
      .update(slackJobs)
      .set({
        status: "running",
        leaseToken: randomUUID(),
        leaseExpiresAt: sql`now() + (${leaseDurationMs} * interval '1 millisecond')`,
      })
      .where(eq(slackJobs.eventId, candidate.eventId))
      .returning();
    if (!claimed?.leaseToken) throw new Error("Slack job claim failed.");
    return { ...claimed, leaseToken: claimed.leaseToken };
  });
}

export async function renewSlackJob(eventId: string, leaseToken: string) {
  const rows = await db
    .update(slackJobs)
    .set({
      leaseExpiresAt: sql`now() + (${leaseDurationMs} * interval '1 millisecond')`,
    })
    .where(
      and(
        eq(slackJobs.eventId, eventId),
        eq(slackJobs.status, "running"),
        eq(slackJobs.leaseToken, leaseToken),
        gt(slackJobs.leaseExpiresAt, sql`now()`)
      )
    )
    .returning({ eventId: slackJobs.eventId });
  return rows.length === 1;
}

export async function settleSlackJob(
  eventId: string,
  leaseToken: string,
  status: "done" | "failed"
) {
  const rows = await db
    .update(slackJobs)
    .set({ status, leaseToken: null, leaseExpiresAt: null })
    .where(
      and(
        eq(slackJobs.eventId, eventId),
        eq(slackJobs.status, "running"),
        eq(slackJobs.leaseToken, leaseToken),
        gt(slackJobs.leaseExpiresAt, sql`now()`)
      )
    )
    .returning({ eventId: slackJobs.eventId });
  return rows.length === 1;
}

export async function pendingSlackJobCount() {
  const [row] = await db
    .select({ count: count() })
    .from(slackJobs)
    .where(eq(slackJobs.status, "queued"));
  if (!row) throw new Error("Slack job count failed.");
  return row.count;
}
