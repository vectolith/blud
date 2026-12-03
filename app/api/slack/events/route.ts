/**
 * Native Slack Events route. No agent framework, no hosting SDK: a plain
 * Next route handler that verifies the Slack signature, answers the
 * url_verification handshake, dedupes deliveries and runs the turn through
 * the in-repo runtime.
 *
 * Everything it needs lives in the shared layer: the app layer may not import
 * the agent layer, and the shared layer may not import the app layer.
 */
import { after } from "next/server";
import { z } from "zod";
import { enqueueJob } from "@shared/jobs/queue";
import { defaultDedupeStore } from "@shared/slack/dedupe";
import { slackSigningSecret } from "@shared/slack/env";
import {
  answerInThread,
  classifySlackEvent,
  slackEventSchema,
} from "@shared/slack/inbound";
import { verifySlackSignature } from "@shared/slack/signature";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const envelopeSchema = z.object({
  type: z.string().optional(),
  challenge: z.string().optional(),
  event_id: z.string().optional(),
  event: slackEventSchema.optional(),
});

type SlackRouteResponse =
  | { error: string }
  | { challenge: string }
  | { ignored: true; reason?: string }
  | { duplicate: true }
  | { queued: boolean; id: string }
  | { accepted: true }
  | { ok: true; route: string; framework: string };

function json(payload: SlackRouteResponse, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export async function POST(request: Request): Promise<Response> {
  const raw = await request.text();
  const decision = verifySlackSignature({
    signingSecret: slackSigningSecret() ?? "",
    timestamp: request.headers.get("x-slack-request-timestamp"),
    signature: request.headers.get("x-slack-signature"),
    body: raw,
  });
  if (!decision.ok) return json({ error: decision.error }, decision.status);

  let document: unknown;
  try {
    document = JSON.parse(raw);
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
  const parsed = envelopeSchema.safeParse(document);
  if (!parsed.success) return json({ error: "invalid_envelope" }, 400);
  const envelope = parsed.data;

  if (envelope.type === "url_verification") {
    return json({ challenge: envelope.challenge ?? "" });
  }
  if (envelope.type !== "event_callback" || !envelope.event) {
    return json({ ignored: true, reason: "unsupported_envelope" });
  }

  const eventId =
    envelope.event_id ??
    (envelope.event.channel ?? "x") + ":" + (envelope.event.ts ?? "0");
  const store = defaultDedupeStore();
  if (await store.seen(eventId)) {
    return json({ duplicate: true });
  }
  await store.mark(eventId);

  const meaning = classifySlackEvent(envelope.event);
  if (meaning.action === "ignore") {
    return json({ ignored: true, reason: meaning.reason });
  }

  if (meaning.action === "relay") {
    const queued = await enqueueJob({
      prompt: meaning.prompt,
      channel: meaning.channel,
      threadTs: meaning.threadTs,
      eventId,
    });
    return json({ queued: queued.created, id: queued.path });
  }

  // Answer after the 200 so Slack's 3s deadline is never missed.
  after(async () => {
    await answerInThread({
      prompt: meaning.prompt,
      channel: meaning.channel,
      threadTs: meaning.threadTs,
      userId: meaning.userId,
      eventTs: meaning.eventTs,
    });
  });
  return json({ accepted: true });
}

export function GET(): Response {
  return json({
    ok: true,
    route: "slack-events",
    framework: "native",
  });
}
