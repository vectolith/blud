import {
  claimSlackJob,
  renewSlackJob,
  settleSlackJob,
} from "@db/services/slack-jobs";
import {
  nativeTurnExecutor,
  type TurnExecutor,
} from "@shared/runtime/native-turn";
import { addReaction, postMessage } from "@shared/slack/client";

export async function runOneJob(
  options: {
    executor?: TurnExecutor;
    log?: (line: string) => void;
  } = {}
) {
  const job = await claimSlackJob();
  if (!job) return false;
  const log = options.log ?? console.log;
  const controller = new AbortController();
  let renewal: Promise<void> | undefined;
  const renewOnce = async () => {
    try {
      if (!(await renewSlackJob(job.eventId, job.leaseToken))) {
        controller.abort(new Error("Slack job lease lost."));
      }
    } catch (error) {
      controller.abort(error);
    }
  };
  const renew = () => {
    renewal ??= renewOnce().finally(() => {
      renewal = undefined;
    });
    return renewal;
  };
  const timer = setInterval(() => {
    void renew();
  }, 30_000);

  const say = async (text: string) => {
    await renew();
    controller.signal.throwIfAborted();
    await postMessage({ channel: job.channel, text, threadTs: job.threadTs });
  };

  try {
    log("[jobs] claimed " + job.eventId);
    if (job.kind === "turn") {
      if (!job.userId || !job.eventTs) {
        throw new Error("Slack turn is missing its sender or event timestamp.");
      }
      await renew();
      controller.signal.throwIfAborted();
      try {
        await addReaction({
          channel: job.channel,
          timestamp: job.eventTs,
          name: "eyes",
        });
      } catch (error) {
        log(
          "[jobs] reaction failed: " +
            (error instanceof Error ? error.message : "unknown error")
        );
      }
      controller.signal.throwIfAborted();
    } else {
      await say("On it — working the task now (" + job.eventId + ").");
    }
    const result = await (options.executor ?? nativeTurnExecutor())({
      prompt: job.prompt,
      channel: job.channel,
      threadTs: job.threadTs,
      userId: job.userId ?? "owner",
      signal: controller.signal,
    });
    const text = result.text.trim();
    if (!text) throw new Error("empty result");
    await say(job.kind === "turn" ? text : "Done.\n\n" + text);
    if (!(await settleSlackJob(job.eventId, job.leaseToken, "done"))) {
      throw new Error("Slack job lease lost before completion.");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown failure";
    log("[jobs] failed " + job.eventId + ": " + message);
    if (!controller.signal.aborted) {
      try {
        await say(
          (job.kind === "turn" ? "Turn failed: " : "Task failed: ") + message
        );
      } catch (postError) {
        log(
          "[jobs] failure notification failed: " +
            (postError instanceof Error ? postError.message : "unknown error")
        );
      }
      const settled = await settleSlackJob(
        job.eventId,
        job.leaseToken,
        "failed"
      );
      if (!settled) log("[jobs] lease lost before failure could be recorded");
    }
  } finally {
    clearInterval(timer);
    if (renewal) await renewal;
  }
  return true;
}

export async function drainJobs(
  options: {
    executor?: TurnExecutor;
    log?: (line: string) => void;
    shouldStop?: () => boolean;
  } = {}
) {
  let ran = 0;
  /* oxlint-disable eslint/no-await-in-loop -- Jobs must be processed sequentially by this worker. */
  while (options.shouldStop?.() !== true && (await runOneJob(options)))
    ran += 1;
  /* oxlint-enable eslint/no-await-in-loop */
  return ran;
}
