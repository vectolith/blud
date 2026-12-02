import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Database from "@db";
import * as schema from "../schema";
import {
  claimSlackJob,
  enqueueSlackJob,
  pendingSlackJobCount,
  renewSlackJob,
  settleSlackJob,
} from "../services/slack-jobs";
import { importLegacySlackJobs } from "../../scripts/slack/import-jobs";
import { importLegacySlackEventReceipts } from "../../scripts/slack/import-event-receipts";
import { legacySlackEventSeen } from "../services/slack-event-receipts";

const databases: PGlite[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(databases.splice(0).map((client) => client.close()));
});

describe("durable Slack jobs", () => {
  it("deduplicates jobs and fences stale or expired leases", async () => {
    const client = new PGlite();
    databases.push(client);
    await client.exec(
      await readFile(
        new URL(
          "../migrations/0020_nifty_valeria_richards.sql",
          import.meta.url
        ),
        "utf8"
      )
    );
    await client.exec(
      await readFile(
        new URL("../migrations/0021_groovy_sasquatch.sql", import.meta.url),
        "utf8"
      )
    );
    await client.exec(
      await readFile(
        new URL("../migrations/0022_mature_vengeance.sql", import.meta.url),
        "utf8"
      )
    );
    const database = drizzle(client, { schema });
    // SAFETY: PGlite implements the query-builder surface used here.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The test swaps only the Drizzle driver.
    vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
    const job = {
      eventId: "event-1",
      prompt: "inspect",
      channel: "channel-1",
      threadTs: "1.1",
    };
    const duplicates = await Promise.all([
      enqueueSlackJob(job),
      enqueueSlackJob(job),
    ]);
    expect(duplicates.filter((result) => result.created)).toHaveLength(1);
    expect(duplicates.filter((result) => !result.created)).toHaveLength(1);
    await expect(
      enqueueSlackJob({ ...job, prompt: "changed" })
    ).rejects.toThrow("conflicts with an existing job");
    await expect(
      enqueueSlackJob({ ...job, eventId: "x".repeat(256) })
    ).rejects.toThrow("Too big");
    expect(await pendingSlackJobCount()).toBe(1);
    const first = await claimSlackJob();
    if (!first) throw new Error("Missing first lease.");
    expect(await claimSlackJob()).toBeNull();

    const directory = await mkdtemp(join(tmpdir(), "blud-slack-jobs-"));
    try {
      const legacy = JSON.stringify({
        event_id: "event-2",
        prompt: "legacy",
        channel: "channel-1",
        thread_ts: "1.1",
        created_at: "2026-01-01T00:00:00.000Z",
      });
      await writeFile(join(directory, "old.running"), legacy);
      await writeFile(join(directory, "completed.done"), "ignored");
      expect(await importLegacySlackJobs(directory)).toEqual({
        copied: 1,
        inspected: 1,
      });
      expect(await importLegacySlackJobs(directory)).toEqual({
        copied: 0,
        inspected: 1,
      });
      const imported = await claimSlackJob();
      expect(imported?.eventId).toBe("event-2");
      expect(imported?.createdAt.toISOString()).toBe(
        "2026-01-01T00:00:00.000Z"
      );
      await writeFile(join(directory, "C1_1.1.seen"), "123");
      expect(await importLegacySlackEventReceipts(directory)).toEqual({
        copied: 1,
        inspected: 1,
      });
      expect(await importLegacySlackEventReceipts(directory)).toEqual({
        copied: 0,
        inspected: 1,
      });
      expect(await legacySlackEventSeen("C1:1.1")).toBe(true);
      expect(await legacySlackEventSeen("C1:1.2")).toBe(false);
      await mkdir(join(directory, "invalid.seen"));
      await expect(importLegacySlackEventReceipts(directory)).rejects.toThrow(
        "not a file"
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
    expect(await renewSlackJob(first.eventId, first.leaseToken)).toBe(true);
    await database
      .update(schema.slackJobs)
      .set({ leaseExpiresAt: new Date(0) })
      .where(eq(schema.slackJobs.eventId, job.eventId));
    expect(await renewSlackJob(first.eventId, first.leaseToken)).toBe(false);
    expect(await settleSlackJob(first.eventId, first.leaseToken, "done")).toBe(
      false
    );
    const second = await claimSlackJob();
    if (!second) throw new Error("Missing replacement lease.");
    expect(second.leaseToken).not.toBe(first.leaseToken);
    expect(await settleSlackJob(first.eventId, first.leaseToken, "done")).toBe(
      false
    );
    expect(
      await settleSlackJob(second.eventId, second.leaseToken, "done")
    ).toBe(true);
    expect(await enqueueSlackJob(job)).toEqual({
      created: false,
      id: "event-1",
    });
    expect(await claimSlackJob()).toBeNull();
    const turn = {
      ...job,
      eventId: "turn-1",
      kind: "turn" as const,
      userId: "U123",
      eventTs: "2.0",
    };
    expect(await enqueueSlackJob(turn)).toEqual({
      created: true,
      id: "turn-1",
    });
    await expect(enqueueSlackJob({ ...turn, userId: "U456" })).rejects.toThrow(
      "conflicts with an existing job"
    );
    const turnJob = await claimSlackJob();
    expect(turnJob).toMatchObject({
      kind: "turn",
      userId: "U123",
      eventTs: "2.0",
    });
    if (!turnJob) throw new Error("Missing turn lease.");
    expect(
      await settleSlackJob(turnJob.eventId, turnJob.leaseToken, "done")
    ).toBe(true);
  });
});
