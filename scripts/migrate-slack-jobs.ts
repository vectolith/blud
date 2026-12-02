import { join } from "node:path";
import { loadEnvConfig } from "@next/env";

loadEnvConfig(process.cwd());
const { env } = await import("@shared/environment");
const { importLegacySlackJobs } = await import("./slack/import-jobs");
const directory = env.BLUD_JOBS_DIR ?? join(process.cwd(), ".jobs");
const result = await importLegacySlackJobs(directory);
console.log(
  `Inspected ${String(result.inspected)} legacy jobs; copied ${String(result.copied)}.`
);
