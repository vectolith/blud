import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { jobsDirOverride } from "@shared/jobs/env";

/**
 * File-backed task queue. A job is one JSON file; claiming is an atomic rename
 * (.json -> .running) so two workers can never take the same task, and a crash
 * leaves the file in .running where it can be inspected or recovered.
 */
export const jobSchema = z.object({
  prompt: z.string(),
  channel: z.string(),
  thread_ts: z.string(),
  event_id: z.string(),
  created_at: z.string(),
});

export type Job = z.infer<typeof jobSchema>;

export interface ClaimedJob extends Job {
  id: string;
  path: string;
}

export function defaultJobsRoot(): string {
  return jobsDirOverride() ?? join(process.cwd(), ".jobs");
}

async function ensure(root: string): Promise<void> {
  await mkdir(root, { recursive: true });
}

function safeId(eventId: string): string {
  return eventId.replace(/[^A-Za-z0-9._-]/gu, "_");
}

async function list(root: string, suffix: string): Promise<string[]> {
  try {
    const entries = await readdir(root);
    return entries.filter((name) => name.endsWith(suffix)).toSorted();
  } catch {
    return [];
  }
}

/** Queue a job; returns created=false when this event id was already queued. */
export async function enqueueJob(
  input: {
    prompt: string;
    channel: string;
    threadTs: string;
    eventId: string;
  },
  root = defaultJobsRoot()
): Promise<{ created: boolean; path: string }> {
  await ensure(root);
  const marker = "-" + safeId(input.eventId) + ".json";
  const existing = await list(root, ".json");
  const duplicate = existing.find((name) => name.endsWith(marker));
  if (duplicate) return { created: false, path: join(root, duplicate) };
  const running = await list(root, ".running");
  const duplicateRunning = running.find((name) =>
    name.startsWith(safeId(input.eventId) + ".")
  );
  if (duplicateRunning) {
    return { created: false, path: join(root, duplicateRunning) };
  }

  const job: Job = {
    prompt: input.prompt,
    channel: input.channel,
    thread_ts: input.threadTs,
    event_id: input.eventId,
    created_at: new Date().toISOString(),
  };
  const ts = String(Date.now()).padStart(14, "0");
  const path = join(root, ts + "-" + safeId(input.eventId) + ".json");
  await writeFile(path, JSON.stringify(job, null, 2) + "\n", { flag: "wx" });
  return { created: true, path };
}

function jobIdFromName(name: string): string {
  return name.replace(/\.(json|running)$/u, "");
}

/** Claim the oldest waiting job by renaming it; null when the queue is empty. */
export async function claimNextJob(
  root = defaultJobsRoot()
): Promise<ClaimedJob | null> {
  await ensure(root);
  const waiting = await list(root, ".json");
  const name = waiting[0];
  if (!name) return null;
  const from = join(root, name);
  const to = join(root, jobIdFromName(name) + ".running");
  try {
    await rename(from, to);
  } catch {
    return null;
  }
  const parsed = jobSchema.safeParse(JSON.parse(await readFile(to, "utf8")));
  if (!parsed.success) {
    throw new Error("Corrupt job file: " + name);
  }
  return { ...parsed.data, id: jobIdFromName(name), path: to };
}

export async function settleJob(
  job: ClaimedJob,
  outcome: "done" | "failed",
  root = defaultJobsRoot()
): Promise<string> {
  const target = join(root, job.id + "." + outcome);
  await rename(job.path, target);
  return target;
}

/** Return a claimed job to the queue (used when a worker shuts down mid-task). */
export async function releaseJob(
  job: ClaimedJob,
  root = defaultJobsRoot()
): Promise<string> {
  const target = join(root, job.id + ".json");
  await rename(job.path, target);
  return target;
}

export async function pendingJobCount(
  root = defaultJobsRoot()
): Promise<number> {
  return (await list(root, ".json")).length;
}
