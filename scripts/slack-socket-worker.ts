/**
 * Socket Mode worker: runs the blud Slack app with no public URL.
 *
 *   node --env-file=.env --import tsx scripts/slack-socket-worker.ts
 *
 * It opens apps.connections.open, acknowledges every envelope, queues owner
 * "task:" messages from #blud-agent in PostgreSQL, and drains the queue in this
 * same process — posting progress and results back into the origin thread.
 */
import { z } from "zod";
import { legacySlackEventSeen } from "@db/services/slack-event-receipts";
import { enqueueSlackJob, pendingSlackJobCount } from "@db/services/slack-jobs";
import { addReaction, openSocketUrl, postMessage } from "@shared/slack/client";
import { relayRejection } from "@shared/slack/identity";
import { classifySlackEvent, slackEventSchema } from "@shared/slack/inbound";
import { drainJobs } from "./slack/worker";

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
    const ran = await drainJobs({ log });
    if (ran > 0) log("drained " + String(ran) + " job(s)");
  } catch (error) {
    log(
      "job drain failed: " +
        (error instanceof Error ? error.message : "unknown error")
    );
  } finally {
    draining = false;
  }
}

async function queueAndAck(envelope: SocketEnvelope): Promise<void> {
  const event = envelope.body?.event;
  const eventId = envelope.body?.event_id;
  if (!event || !eventId) return;
  const meaning = classifySlackEvent(event);
  if (meaning.action === "ignore") return;

  if (meaning.action === "relay") {
    const rejection = relayRejection(meaning.userId, meaning.channel);
    if (rejection) {
      log("relay task rejected: " + rejection);
      return;
    }
  }

  if (await legacySlackEventSeen(eventId)) {
    log("legacy duplicate event " + eventId + " ignored");
    return;
  }
  const job = {
    prompt: meaning.prompt,
    channel: meaning.channel,
    threadTs: meaning.threadTs,
    eventId,
  };
  const queued = await enqueueSlackJob(
    meaning.action === "turn"
      ? {
          ...job,
          kind: "turn",
          userId: meaning.userId,
          eventTs: meaning.eventTs,
        }
      : job
  );
  if (!queued.created) {
    log("task " + eventId + " already queued");
    return;
  }
  log("queued " + meaning.action + " " + eventId + " -> " + queued.id);

  if (meaning.action === "relay") void notifyQueued(meaning, eventId);
  void drain();
}

async function notifyQueued(
  meaning: Extract<
    ReturnType<typeof classifySlackEvent>,
    { action: "relay" | "turn" }
  >,
  eventId: string
) {
  try {
    await addReaction({
      channel: meaning.channel,
      timestamp: meaning.eventTs,
      name: "eyes",
    });
  } catch {
    log("reaction failed for " + eventId);
  }

  let waiting;
  try {
    waiting = await pendingSlackJobCount();
  } catch (error) {
    log(
      "notification failed: " +
        (error instanceof Error ? error.message : "unknown error")
    );
    return;
  }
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
}

function scheduleReconnect(): void {
  reconnectDelayMs = Math.min(reconnectDelayMs * 2, 30_000);
  log("reconnecting in " + String(reconnectDelayMs) + "ms");
  setTimeout(connect, reconnectDelayMs);
}

async function handleEvent(
  envelope: SocketEnvelope,
  acknowledge: () => void
): Promise<void> {
  try {
    await queueAndAck(envelope);
    acknowledge();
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
      if (envelope.type !== "events_api" && envelope.envelope_id) {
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
        void handleEvent(envelope, () => {
          if (envelope.envelope_id && socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
          }
        });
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
  try {
    const waiting = await pendingSlackJobCount();
    log("heartbeat — " + String(waiting) + " waiting");
  } catch (error) {
    log(
      "heartbeat failed: " +
        (error instanceof Error ? error.message : "unknown error")
    );
  }
}

async function main(): Promise<void> {
  log("using PostgreSQL for Slack jobs");
  connect();
  setInterval(() => {
    void drain();
  }, 5_000);
  setInterval(() => {
    void heartbeat();
  }, 60_000);
}

void main();
