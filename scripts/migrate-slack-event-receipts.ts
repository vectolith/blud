import { join } from "node:path";
import { loadEnvConfig } from "@next/env";

loadEnvConfig(process.cwd());
const { env } = await import("@shared/environment");
const { importLegacySlackEventReceipts } =
  await import("./slack/import-event-receipts");
const directory =
  env.BLUD_SLACK_DEDUPE_DIR ?? join(process.cwd(), ".slack-events");
const result = await importLegacySlackEventReceipts(directory);
console.log(
  `Inspected ${String(result.inspected)} legacy event markers; copied ${String(result.copied)}.`
);
