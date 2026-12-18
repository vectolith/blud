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
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readSync, renameSync, rmSync, statSync, writeSync
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";

export interface ShareRecord {
  id: string;
  createdAt: string;
  accountId?: string;
  prompt: string;
  reply: string;
}

/** One share record cap; oversized prompt/reply are truncated, not stored whole. */
export const SHARE_RECORD_MAX_BYTES = 256 * 1024;
const LINE_MAX_BYTES = 1024 * 1024;

export function sharesPath(dataDir: string): string {
  return join(dataDir, "training", "shares.jsonl");
}

function writeAll(fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.length) {
    const written = writeSync(fd, data, offset, data.length - offset);
    if (written <= 0) throw new Error("short write to shares file");
    offset += written;
  }
}

export function appendShare(dataDir: string, record: ShareRecord): void {
  const dir = join(dataDir, "training");
  mkdirSync(dir, { recursive: true });
  let line = JSON.stringify(record) + "\n";
  if (Buffer.byteLength(line, "utf8") > SHARE_RECORD_MAX_BYTES) {
    const trimmed: ShareRecord = {
      ...record,
      prompt: record.prompt.slice(0, 32_000),
      reply: record.reply.slice(0, 32_000)
    };
    line = JSON.stringify(trimmed) + "\n";
  }
  const fd = openSync(join(dir, "shares.jsonl"), "a", 0o600);
  try {
    writeAll(fd, Buffer.from(line, "utf8"));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Remove every share attributable to the account. Streaming rewrite
 * (chunked read, line-at-a-time) so a huge shares file never loads
 * whole into RAM; atomic tmp + fsync + rename + dir fsync. Lines that
 * do not parse, and legacy lines with no account id, are kept.
 * Overlong lines are kept verbatim (streamed through in pieces).
 */
export function deleteSharesForAccount(dataDir: string, accountId: string): number {
  const path = sharesPath(dataDir);
  if (!existsSync(path)) return 0;
  const tmp = path + ".tmp-" + process.pid + "-" + randomBytes(6).toString("hex");
  let removed = 0;
  const inFd = openSync(path, "r");
  let outFd: number | undefined;
  try {
    outFd = openSync(tmp, "wx", 0o600);
    const chunk = Buffer.alloc(64 * 1024);
    let pending = Buffer.alloc(0);
    let overlong = false;
    const emitLine = (lineBuf: Buffer): void => {
      const line = lineBuf.toString("utf8");
      if (!line.trim()) return;
      let record: { accountId?: unknown } | null = null;
      try { record = JSON.parse(line) as { accountId?: unknown }; } catch { record = null; }
      if (record && record.accountId === accountId) { removed += 1; return; }
      writeAll(outFd as number, Buffer.from(line + "\n", "utf8"));
    };
    for (;;) {
      const read = readSync(inFd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      let data = Buffer.concat([pending, chunk.subarray(0, read)]);
      pending = Buffer.alloc(0);
      for (;;) {
        const nl = data.indexOf(0x0a);
        if (nl === -1) {
          if (overlong || data.length > LINE_MAX_BYTES) {
            // Stream overlong line through verbatim, keep only tail.
            overlong = true;
            const keep = Math.min(data.length, 1024);
            writeAll(outFd, data.subarray(0, data.length - keep));
            pending = Buffer.from(data.subarray(data.length - keep));
          } else {
            pending = data;
          }
          break;
        }
        const lineBuf = data.subarray(0, nl);
        if (overlong) {
          writeAll(outFd, Buffer.concat([lineBuf, Buffer.from("\n")]));
          overlong = false;
        } else {
          emitLine(lineBuf);
        }
        data = data.subarray(nl + 1);
      }
    }
    if (pending.length > 0) {
      if (overlong) writeAll(outFd, pending);
      else emitLine(pending);
    }
    fsyncSync(outFd);
    closeSync(outFd);
    outFd = undefined;
  } catch (error) {
    if (outFd !== undefined) closeSync(outFd);
    rmSync(tmp, { force: true });
    throw error;
  } finally {
    closeSync(inFd);
  }
  if (removed === 0) {
    rmSync(tmp, { force: true });
    return 0;
  }
  renameSync(tmp, path);
  try {
    const dirFd = openSync(dirname(path), "r");
    try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
  } catch { /* dir fsync unsupported */ }
  void statSync;
  return removed;
}
