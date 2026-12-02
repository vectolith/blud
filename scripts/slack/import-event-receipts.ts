import { readdir } from "node:fs/promises";
import { importLegacySlackEventKey } from "@db/services/slack-event-receipts";

export async function importLegacySlackEventReceipts(directory: string) {
  const entries = (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.name.endsWith(".seen"))
    .toSorted((a, b) => a.name.localeCompare(b.name));
  let copied = 0;
  /* oxlint-disable eslint/no-await-in-loop -- Stop on the first invalid legacy marker. */
  for (const entry of entries) {
    if (!entry.isFile()) {
      throw new Error("Legacy Slack event marker is not a file: " + entry.name);
    }
    if (await importLegacySlackEventKey(entry.name.slice(0, -".seen".length))) {
      copied += 1;
    }
  }
  /* oxlint-enable eslint/no-await-in-loop */
  return { inspected: entries.length, copied };
}
