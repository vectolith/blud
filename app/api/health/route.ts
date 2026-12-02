import { sql } from "drizzle-orm";
import { db } from "@db";

const responseHeaders = { "cache-control": "no-store" };

export async function GET() {
  try {
    await db.execute(sql`select 1`);
    return Response.json({ status: "healthy" }, { headers: responseHeaders });
  } catch (error) {
    console.error("[health] readiness check failed", {
      dependency: "database",
      error: error instanceof Error ? error.name : "unknown",
    });
    return Response.json(
      { status: "unavailable" },
      { status: 503, headers: responseHeaders }
    );
  }
}
