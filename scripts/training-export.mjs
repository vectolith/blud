#!/usr/bin/env node
/**
 * Turn the runtime's shared chat turns (data/training/shares.jsonl) into a
 * Hugging Face-ready JSONL dataset: one { messages: [user, assistant] } per line.
 * Only prompt and reply are emitted: the account id stored with each shared
 * turn (kept server-side for deletion) never reaches the export.
 *
 *   node scripts/training-export.mjs [--data <dir>] [--out <file>]
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const args = process.argv.slice(2);
function flag(name, fallback) {
  const i = args.indexOf("--" + name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

const dataDir = resolve(flag("data", process.env.BLUD_DATA_DIR || "data"));
const out = resolve(flag("out", "training.jsonl"));
const source = join(dataDir, "training", "shares.jsonl");

if (!existsSync(source)) {
  console.error("no shared turns at " + source + " (nobody has turned chat sharing on yet)");
  process.exit(1);
}

const seen = new Set();
const rows = [];
for (const line of readFileSync(source, "utf8").split("\n")) {
  if (!line.trim()) continue;
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    continue;
  }
  const prompt = typeof record.prompt === "string" ? record.prompt.trim() : "";
  const reply = typeof record.reply === "string" ? record.reply.trim() : "";
  if (!prompt || !reply) continue;
  const key = prompt + "\u0000" + reply;
  if (seen.has(key)) continue;
  seen.add(key);
  rows.push({ messages: [{ role: "user", content: prompt }, { role: "assistant", content: reply }] });
}

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : ""));
console.log("wrote " + rows.length + " pairs to " + out);
