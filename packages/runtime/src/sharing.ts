/**
 * Shared chat turns for training (data/training/shares.jsonl).
 *
 * Sharing is opt-in. Each record carries the account id server-side so a
 * later opt-out or account deletion can actually remove that account's
 * turns; scripts/training-export.mjs strips it (it only emits prompt/reply
 * pairs). Records written before account ids were stored have none and
 * cannot be attributed to an account, so deletion cannot remove them —
 * the privacy policy says so plainly.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface ShareRecord {
  id: string;
  createdAt: string;
  accountId?: string;
  prompt: string;
  reply: string;
}

export function sharesPath(dataDir: string): string {
  return join(dataDir, "training", "shares.jsonl");
}

export function appendShare(dataDir: string, record: ShareRecord): void {
  const dir = join(dataDir, "training");
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, "shares.jsonl"), JSON.stringify(record) + "\n");
}

/**
 * Remove every share attributable to the account. Rewrites the file
 * atomically (tmp + rename); lines that do not parse, and legacy lines
 * with no account id, are kept. Returns how many records were removed.
 */
export function deleteSharesForAccount(dataDir: string, accountId: string): number {
  const path = sharesPath(dataDir);
  if (!existsSync(path)) return 0;
  const lines = readFileSync(path, "utf8").split("\n");
  const kept: string[] = [];
  let removed = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    let record: { accountId?: unknown } | null = null;
    try {
      record = JSON.parse(line) as { accountId?: unknown };
    } catch {
      record = null;
    }
    if (record && record.accountId === accountId) {
      removed += 1;
      continue;
    }
    kept.push(line);
  }
  if (removed === 0) return 0;
  const tmp = path + ".tmp-" + process.pid;
  writeFileSync(tmp, kept.length > 0 ? kept.join("\n") + "\n" : "");
  renameSync(tmp, path);
  return removed;
}
