/**
 * Socket Mode worker: runs the blud Slack app with no public URL.
 *
 *   node --env-file=.env --import tsx scripts/slack-socket-worker.ts
 *
 * It opens apps.connections.open, acknowledges every envelope, queues owner
 * "task:" messages from #blud-agent as job files, and drains the queue in this
 * same process — posting progress and results back into the origin thread.
 */
import { z } from "zod";
import { addReaction, openSocketUrl, postMessage } from "@shared/slack/client";
import { fileDedupeStore } from "@shared/slack/dedupe";
import { slackDedupeDir } from "@shared/slack/env";
import { agentChannelId, isOwner } from "@shared/slack/identity";
import { classifySlackEvent, slackEventSchema } from "@shared/slack/inbound";
import {
  defaultJobsRoot,
  enqueueJob,
  pendingJobCount,
} from "@shared/jobs/queue";
import { drainJobs, requeueRunningJobs } from "@shared/jobs/worker";

const socketEnvelopeSchema = z.object({
  envelope_id: z.string().optional(),
  type: z.string().optional(),
  body: z
    .object({
      event: slackEventSchema.optional(),
      event_id: z.string().optional(),
      team_id: z.string().optional(),
    })
    .optional(),
  reason: z.string().optional(),
});

type SocketEnvelope = z.infer<typeof socketEnvelopeSchema>;

const rawEnvelopeSchema = z.string();

const log = (line: string): void => {
  console.log("[" + new Date().toISOString() + "] " + line);
};

const dedupeDirectory = slackDedupeDir();
const dedupe = fileDedupeStore(
  dedupeDirectory ?? process.cwd() + "/.slack-events"
);
const jobsRoot = defaultJobsRoot();
let draining = false;
let reconnectDelayMs = 1_000;

function decodeEnvelope(event: MessageEvent): SocketEnvelope | null {
  const text = rawEnvelopeSchema.safeParse(event.data);
  if (!text.success) return null;
  let document: unknown;
  try {
    document = JSON.parse(text.data);
  } catch {
    return null;
  }
  const parsed = socketEnvelopeSchema.safeParse(document);
  return parsed.success ? parsed.data : null;
}

async function drain(): Promise<void> {
  if (draining) return;
  draining = true;
  try {
    const ran = await drainJobs({ root: jobsRoot, log });
    if (ran > 0) log("drained " + String(ran) + " job(s)");
  } finally {
    draining = false;
  }
}

async function queueAndAck(envelope: SocketEnvelope): Promise<void> {
  const event = envelope.body?.event;
  const eventId = envelope.body?.event_id;
  if (!event || !eventId) return;
  if (await dedupe.seen(eventId)) {
    log("duplicate event " + eventId + " ignored");
    return;
  }
  await dedupe.mark(eventId);

  const meaning = classifySlackEvent(event);
  if (meaning.action === "ignore") return;

  const agentChannel = agentChannelId();
  if (
    meaning.action === "relay" &&
    agentChannel !== null &&
    meaning.channel !== agentChannel
  ) {
    log("relay task outside #blud-agent ignored (" + meaning.channel + ")");
    return;
  }
  if (meaning.action === "relay" && !isOwner(meaning.userId)) {
    log("relay task from a non-owner ignored");
    return;
  }

  const queued = await enqueueJob(
    {
      prompt: meaning.prompt,
      channel: meaning.channel,
      threadTs: meaning.threadTs,
      eventId,
    },
    jobsRoot
  );
  if (!queued.created) {
    log("task " + eventId + " already queued");
    return;
  }
  log("queued " + meaning.action + " " + eventId + " -> " + queued.path);

  try {
    await addReaction({
      channel: meaning.channel,
      timestamp: meaning.eventTs,
      name: "eyes",
    });
  } catch {
    log("reaction failed for " + eventId);
  }

  const waiting = await pendingJobCount(jobsRoot);
  const confirmation =
    meaning.action === "relay"
      ? "Queued for this box (" + String(waiting) + " waiting)."
      : "On it.";
  try {
    await postMessage({
      channel: meaning.channel,
      text: confirmation,
      threadTs: meaning.threadTs,
    });
  } catch {
    log("confirmation post failed for " + eventId);
  }

  void drain();
}

function scheduleReconnect(): void {
  reconnectDelayMs = Math.min(reconnectDelayMs * 2, 30_000);
  log("reconnecting in " + String(reconnectDelayMs) + "ms");
  setTimeout(connect, reconnectDelayMs);
}

async function handleEvent(envelope: SocketEnvelope): Promise<void> {
  try {
    await queueAndAck(envelope);
  } catch (error) {
    log(
      "event handling failed: " +
        (error instanceof Error ? error.message : "unknown error")
    );
  }
}

async function connectOnce(): Promise<void> {
  try {
    const url = await openSocketUrl();
    const socket = new WebSocket(url);

    socket.addEventListener("open", () => {
      reconnectDelayMs = 1_000;
      log("socket mode connected");
    });

    socket.addEventListener("message", (event: MessageEvent) => {
      const envelope = decodeEnvelope(event);
      if (!envelope) return;
      if (envelope.envelope_id) {
        socket.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
      }
      if (envelope.type === "hello") {
        log("slack said hello");
        void drain();
        return;
      }
      if (envelope.type === "disconnect") {
        log("disconnect requested: " + (envelope.reason ?? "unknown"));
        socket.close();
        return;
      }
      if (envelope.type === "events_api") {
        void handleEvent(envelope);
      }
    });

    socket.addEventListener("close", () => {
      scheduleReconnect();
    });

    socket.addEventListener("error", () => {
      log("socket error");
    });
  } catch (error) {
    log(
      "connect failed: " +
        (error instanceof Error ? error.message : "unknown error")
    );
    scheduleReconnect();
  }
}

function connect(): void {
  void connectOnce();
}

async function heartbeat(): Promise<void> {
  const waiting = await pendingJobCount(jobsRoot);
  log("heartbeat — " + String(waiting) + " waiting");
}

async function main(): Promise<void> {
  const requeued = await requeueRunningJobs(jobsRoot);
  if (requeued > 0) log("requeued " + String(requeued) + " interrupted job(s)");
  log("jobs root: " + jobsRoot);
  connect();
  setInterval(() => {
    void drain();
  }, 5_000);
  setInterval(() => {
    void heartbeat();
  }, 60_000);
}

void main();
