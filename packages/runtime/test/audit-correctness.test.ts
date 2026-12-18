import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { GithubBackup, encryptSnapshot, packBundle, parseBackupConfig } from "@blud/runtime/backup.js";
import { appendShare, deleteSharesForAccount, sharesPath } from "@blud/runtime/sharing.js";
import { verifySupabaseToken } from "@blud/runtime/supabase.js";
import { extractPdfText } from "@blud/runtime/user-data.js";
import { deflateSync } from "node:zlib";

const KEY = Buffer.alloc(32, 7).toString("base64");
const ENV = { BLUD_BACKUP_GITHUB_REPO: "vectolith/blud-backups", BLUD_BACKUP_GITHUB_TOKEN: "t", BLUD_BACKUP_KEY: KEY };

function makeDb(path: string, value: string): void {
  const db = new DatabaseSync(path);
  db.exec("create table t (v text)");
  db.prepare("insert into t values (?)").run(value);
  db.close();
}

function fakeGithub() {
  const state: { blob?: Buffer; sha?: string; puts: unknown[] } = { puts: [] };
  let version = 0;
  const fetchFn = (async (_url: string, init: { method?: string; headers: Record<string, string>; body?: string } = { headers: {} }) => {
    if ((init.method ?? "GET") === "PUT") {
      const body = JSON.parse(init.body ?? "{}") as { sha?: string; content: string };
      state.puts.push(body);
      if (state.sha && body.sha !== state.sha) return new Response("conflict", { status: 409 });
      state.blob = Buffer.from(body.content, "base64");
      state.sha = "sha-" + ++version;
      return Response.json({ content: { sha: state.sha } });
    }
    if (!state.blob) return new Response("nf", { status: 404 });
    if (String(init.headers.accept).includes("raw")) return new Response(new Uint8Array(state.blob));
    return Response.json({ sha: state.sha });
  }) as typeof fetch;
  return { state, fetchFn };
}

test("backup restore failure marker persists across restarts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-bk-"));
  try {
    const github = fakeGithub();
    github.state.blob = encryptSnapshot(packBundle([{ name: "blud.db", data: Buffer.alloc(100) }], "t"), Buffer.alloc(32, 9));
    github.state.sha = "sha-x";
    const files = [{ name: "blud.db", path: join(dir, "blud.db") }];
    const first = new GithubBackup({ config: parseBackupConfig(ENV), files, log: () => undefined, fetchFn: github.fetchFn });
    await first.restoreIfEmpty();
    assert.equal(first.status().blocked, true);
    assert.ok(existsSync(join(dir, ".blud-restore-blocked.json")));
    // Fresh DB created, new process: still blocked, no overwrite.
    makeDb(join(dir, "blud.db"), "fresh");
    const second = new GithubBackup({ config: parseBackupConfig(ENV), files, log: () => undefined, fetchFn: github.fetchFn });
    await second.restoreIfEmpty();
    assert.equal(second.status().blocked, true);
    assert.equal(await second.snapshotNow(true), false);
    assert.equal(github.state.puts.length, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("backup refuses incomplete set overwriting complete remote; generation change blocks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-bk2-"));
  try {
    makeDb(join(dir, "blud.db"), "a");
    makeDb(join(dir, "accounts.db"), "b");
    const github = fakeGithub();
    const files = [
      { name: "blud.db", path: join(dir, "blud.db") },
      { name: "accounts.db", path: join(dir, "accounts.db") }
    ];
    const backup = new GithubBackup({ config: parseBackupConfig(ENV), files, log: () => undefined, fetchFn: github.fetchFn });
    assert.equal(await backup.snapshotNow(true), true);
    await rm(join(dir, "accounts.db"));
    assert.equal(await backup.snapshotNow(true), false, "incomplete must not overwrite complete");
    assert.equal(github.state.puts.length, 1);
    // Generation moved under us.
    makeDb(join(dir, "accounts.db"), "b2");
    github.state.sha = "sha-other";
    assert.equal(await backup.snapshotNow(true), false);
    assert.equal(backup.status().blocked, true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("sharing streaming delete keeps others and legacy lines", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-share-"));
  try {
    appendShare(dir, { id: "1", createdAt: "t", accountId: "a", prompt: "p".repeat(5000), reply: "r" });
    appendShare(dir, { id: "2", createdAt: "t", accountId: "b", prompt: "keep", reply: "r" });
    await writeFile(sharesPath(dir), (await readFile(sharesPath(dir), "utf8")) + "not json\n");
    assert.equal(deleteSharesForAccount(dir, "a"), 1);
    const text = await readFile(sharesPath(dir), "utf8");
    assert.match(text, /keep/);
    assert.match(text, /not json/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("supabase token requires verified email", async () => {
  const secret = "s3cret";
  const make = (payload: Record<string, unknown>): string => {
    const head = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const sig = createHmac("sha256", secret).update(head + "." + body).digest("base64url");
    return head + "." + body + "." + sig;
  };
  const base = {
    iss: "https://proj.supabase.co/auth/v1", aud: "authenticated",
    exp: Math.floor(Date.now() / 1000) + 3600, sub: "u1", email: "a@example.com",
    app_metadata: { provider: "google" }
  };
  assert.equal(await verifySupabaseToken(make(base), "https://proj.supabase.co", secret), null);
  assert.equal(await verifySupabaseToken(make({ ...base, user_metadata: { email_verified: false } }), "https://proj.supabase.co", secret), null);
  const ok = await verifySupabaseToken(make({ ...base, user_metadata: { email_verified: true } }), "https://proj.supabase.co", secret);
  assert.equal(ok?.email, "a@example.com");
});

test("pdf inflate is capped (zip bomb stream does not OOM)", () => {
  const bomb = deflateSync(Buffer.alloc(20 * 1024 * 1024, 65));
  const pdf = Buffer.concat([
    Buffer.from("%PDF-1.4\nstream\n"), bomb, Buffer.from("\nendstream\n")
  ]);
  const text = extractPdfText(pdf);
  assert.ok(text.length <= 100_000);
});
