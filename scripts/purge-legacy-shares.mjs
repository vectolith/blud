#!/usr/bin/env node
/**
 * Remove legacy shared turns that carry no account id from
 * data/training/shares.jsonl.
 *
 * Shared turns recorded before account ids were stored cannot be
 * attributed to an account, so opt-out and account deletion cannot
 * remove them (see PRIVACY.md). This offline script is the operator's
 * way to erase them: every line that is not a JSON object with a
 * non-empty string `accountId` is dropped — legacy records, records
 * with a missing/blank/non-string accountId, and unparseable lines.
 * Attributable lines are kept verbatim.
 *
 *   node scripts/purge-legacy-shares.mjs --data <dir> [--dry-run]
 *
 * --data defaults to $BLUD_DATA_DIR or ./data. Stop the runtime first:
 * the file is rewritten atomically (tmp + rename in the same
 * directory), but a turn appended by a running runtime between the
 * read and the rename would be lost. A missing file is not an error.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { existsSync, fsyncSync, openSync, closeSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const USAGE = "usage: node scripts/purge-legacy-shares.mjs --data <dir> [--dry-run]";

const args = process.argv.slice(2);
let dataDir = process.env.BLUD_DATA_DIR || "data";
let dryRun = false;
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === "--data" && args[i + 1]) {
    dataDir = args[i + 1];
    i += 1;
  } else if (arg === "--dry-run") {
    dryRun = true;
  } else if (arg === "--help" || arg === "-h") {
    console.log(USAGE);
    process.exit(0);
  } else {
    console.error("unknown argument: " + arg + "\n" + USAGE);
    process.exit(2);
  }
}

const path = join(resolve(dataDir), "training", "shares.jsonl");
if (!existsSync(path)) {
  console.log("no shares file at " + path + "; nothing to purge (kept 0, removed 0)");
  process.exit(0);
}

const kept = [];
let removed = 0;
let unparseable = 0;
for (const line of readFileSync(path, "utf8").split("\n")) {
  if (!line.trim()) continue; // blank lines are not records
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    record = undefined;
  }
  if (record === undefined) unparseable += 1;
  const accountId =
    record && typeof record === "object" && typeof record.accountId === "string"
      ? record.accountId.trim()
      : "";
  if (accountId.length > 0) kept.push(line);
  else removed += 1;
}

const summary =
  "kept " + kept.length + ", removed " + removed +
  (unparseable > 0 ? " (including " + unparseable + " unparseable)" : "") +
  " legacy share line(s) in " + path;

if (dryRun) {
  console.log("dry run: would keep/remove — " + summary + "; file unchanged");
  process.exit(0);
}
if (removed === 0) {
  console.log(summary + "; nothing to remove, file unchanged");
  process.exit(0);
}

// Atomic rewrite: tmp file in the same directory, fsync, rename over
// the original, fsync the directory so the rename itself is durable.
const tmp = path + ".tmp-" + process.pid;
try {
  writeFileSync(tmp, kept.length > 0 ? kept.join("\n") + "\n" : "");
  const handle = openSync(tmp, "r");
  try {
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
  renameSync(tmp, path);
  try {
    const dir = openSync(dirname(path), "r");
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  } catch {
    // Some platforms/filesystems refuse directory fsync; the rename
    // is still atomic, just not power-loss durable there.
  }
} catch (error) {
  try {
    unlinkSync(tmp);
  } catch {
    // tmp may never have been created.
  }
  throw error;
}
console.log(summary);
