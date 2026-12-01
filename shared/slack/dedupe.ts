import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { slackDedupeDir } from "@shared/slack/env";

/**
 * Slack retries deliveries (x-slack-retry-num) and Socket Mode redelivers after a
 * reconnect. Every accepted event id is recorded once; the second sighting is dropped.
 */
export interface DedupeStore {
  seen(key: string): Promise<boolean>;
  mark(key: string): Promise<void>;
}

function safeKey(key: string): string {
  return key.replace(/[^A-Za-z0-9._-]/gu, "_");
}

export function memoryDedupeStore(): DedupeStore {
  const seen = new Set<string>();
  return {
    async seen(key) {
      return seen.has(key);
    },
    async mark(key) {
      seen.add(key);
    },
  };
}

export function fileDedupeStore(directory: string): DedupeStore {
  const memory = new Set<string>();
  return {
    async seen(key) {
      if (memory.has(key)) return true;
      try {
        const entries = await readdir(directory);
        return entries.includes(safeKey(key) + ".seen");
      } catch {
        return false;
      }
    },
    async mark(key) {
      memory.add(key);
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, safeKey(key) + ".seen"),
        String(Date.now())
      );
    },
  };
}

let defaultStore: DedupeStore | null = null;

export function defaultDedupeStore(): DedupeStore {
  defaultStore ??= fileDedupeStore(
    slackDedupeDir() ?? join(process.cwd(), ".slack-events")
  );
  return defaultStore;
}

export function resetDefaultDedupeStore(
  store: DedupeStore | null = null
): void {
  defaultStore = store;
}
