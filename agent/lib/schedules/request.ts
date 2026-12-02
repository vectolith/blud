import { timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { env } from "@shared/environment";
import { applicationOrigin } from "@shared/environment/origin";

const eveDevServerSchema = z.object({
  appRoot: z.string(),
  origin: z.url(),
});

interface ScheduledRunRequestBodies {
  "/eve/v1/scheduled-run/report": { runId: string };
  "/eve/v1/scheduled-run/respond": {
    answer: string;
    leaseToken: string;
    runId: string;
  };
}

export function authorizeScheduledRunRequest(
  request: Request
): Response | null {
  const expected = env.BLUD_INTERNAL_KEY;
  if (!expected) {
    return new Response(
      "Scheduled callback authentication is not configured.",
      {
        status: 503,
      }
    );
  }
  const authorization = request.headers.get("authorization");
  const supplied = authorization?.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length)
    : "";
  const actualBytes = Buffer.from(supplied);
  const expectedBytes = Buffer.from(expected);
  if (
    actualBytes.length !== expectedBytes.length ||
    !timingSafeEqual(actualBytes, expectedBytes)
  ) {
    return new Response(null, {
      status: 401,
      headers: { "www-authenticate": "Bearer" },
    });
  }
  return null;
}

export async function postScheduledRunRoute<
  Route extends keyof ScheduledRunRequestBodies,
>(route: Route, body: ScheduledRunRequestBodies[Route]) {
  const token = env.BLUD_INTERNAL_KEY;
  if (!token) {
    throw new Error("BLUD_INTERNAL_KEY is required for scheduled callbacks.");
  }
  const headers = new Headers({ "content-type": "application/json" });
  headers.set("authorization", `Bearer ${token}`);
  const origin = await scheduledRunOrigin();
  return fetch(new URL(route, origin), {
    body: JSON.stringify(body),
    headers,
    method: "POST",
    redirect: "error",
  });
}

async function scheduledRunOrigin() {
  if (env.NODE_ENV === "development") {
    try {
      const registry = eveDevServerSchema.parse(
        JSON.parse(await readFile(".eve/next-dev-server.json", "utf8"))
      );
      if (registry.appRoot === process.cwd()) {
        return new URL(registry.origin).origin;
      }
    } catch {
      // Standalone development does not create the Next.js server registry.
    }
  }
  return applicationOrigin();
}

export async function postScheduledReport(runId: string) {
  const response = await postScheduledRunRoute("/eve/v1/scheduled-run/report", {
    runId,
  });
  if (response.status !== 202) {
    throw new Error(
      `Scheduled report callback failed (${String(response.status)}).`
    );
  }
}
