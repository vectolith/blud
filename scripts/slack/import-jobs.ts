import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { enqueueSlackJob } from "@db/services/slack-jobs";

const legacyJobSchema = z.object({
  event_id: z.string().min(1),
  prompt: z.string(),
  channel: z.string().min(1),
  thread_ts: z.string().min(1),
  created_at: z.iso.datetime(),
});

export async function importLegacySlackJobs(directory: string) {
  const entries = (await readdir(directory))
    .filter((name) => name.endsWith(".json") || name.endsWith(".running"))
    .toSorted();
  let count = 0;
  /* oxlint-disable eslint/no-await-in-loop -- Import in source order and stop on the first invalid job. */
  for (const name of entries) {
    const raw = await readFile(join(directory, name), "utf8");
    const job = legacyJobSchema.parse(JSON.parse(raw));
    const result = await enqueueSlackJob({
      eventId: job.event_id,
      prompt: job.prompt,
      channel: job.channel,
      threadTs: job.thread_ts,
      createdAt: new Date(job.created_at),
    });
    if (result.created) count += 1;
  }
  /* oxlint-enable eslint/no-await-in-loop */
  return { copied: count, inspected: entries.length };
}
