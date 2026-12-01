import { readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { postMessage } from "@shared/slack/client";
import {
  resolveTurnExecutor,
  type TurnExecutor,
} from "@shared/runtime/native-turn";
import {
  claimNextJob,
  defaultJobsRoot,
  settleJob,
  type ClaimedJob,
} from "@shared/jobs/queue";

export interface JobRunnerDeps {
  root?: string;
  executor?: TurnExecutor;
  log?: (line: string) => void;
}

export interface JobOutcome {
  job: ClaimedJob;
  ok: boolean;
  text?: string;
  error?: string;
}

async function say(
  job: ClaimedJob,
  text: string,
  deps: JobRunnerDeps
): Promise<void> {
  const log = deps.log ?? console.error;
  try {
    await postMessage({
      channel: job.channel,
      text,
      threadTs: job.thread_ts,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : "unknown error";
    log("[jobs] thread post failed for " + job.id + ": " + reason);
  }
}

/** Claim one job, run it, post progress + result into its thread, then settle it. */
export async function runOneJob(
  deps: JobRunnerDeps = {}
): Promise<JobOutcome | null> {
  const root = deps.root ?? defaultJobsRoot();
  const log = deps.log ?? console.log;
  const job = await claimNextJob(root);
  if (!job) return null;

  const executor = deps.executor ?? resolveTurnExecutor();
  log("[jobs] claimed " + job.id);
  await say(job, "On it — working the task now (" + job.id + ").", deps);

  try {
    const result = await executor({
      prompt: job.prompt,
      channel: job.channel,
      threadTs: job.thread_ts,
      userId: "owner",
    });
    const text = result.text.trim();
    if (text.length === 0) throw new Error("empty result");
    await say(job, "Done.\n\n" + text, deps);
    await settleJob(job, "done", root);
    return { job, ok: true, text };
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown failure";
    log("[jobs] failed " + job.id + ": " + message);
    await say(job, "Task failed: " + message, deps);
    await settleJob(job, "failed", root);
    return { job, ok: false, error: message };
  }
}

async function runQueuedJobs(
  deps: JobRunnerDeps & { shouldStop?: () => boolean },
  ran: number
): Promise<number> {
  if (deps.shouldStop?.() === true) return ran;
  const outcome = await runOneJob(deps);
  if (!outcome) return ran;
  return runQueuedJobs(deps, ran + 1);
}

/** Drain the queue until empty or stopped; returns how many jobs ran. */
export async function drainJobs(
  deps: JobRunnerDeps & { shouldStop?: () => boolean } = {}
): Promise<number> {
  return runQueuedJobs(deps, 0);
}

/** Return every job left in .running (a crashed worker) to the waiting queue. */
export async function requeueRunningJobs(
  root = defaultJobsRoot()
): Promise<number> {
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    return 0;
  }
  const running = entries.filter((name) => name.endsWith(".running"));
  const results = await Promise.allSettled(
    running.map((name) =>
      rename(join(root, name), join(root, name.replace(/\.running$/u, ".json")))
    )
  );
  return results.filter((result) => result.status === "fulfilled").length;
}
