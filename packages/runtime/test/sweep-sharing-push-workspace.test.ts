/**
 * Sweep coverage: sharing record cap + streaming delete (overlong
 * lines, unterminated tail, rewrite failure), push notify cap /
 * bounded parallelism / payload cap / SSRF-blocked default fetch,
 * and workspace quota / search cap / chunked body / git push guards
 * / jail-refusal 503.
 *
 * Hermetic: loopback port 0, temp dirs, injected push fetch except
 * for endpoints the default fetch must refuse before dialing.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createECDH, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { resetJailProbeForTests } from "@blud/computer/jail.js";
import { FileStore } from "@blud/core";
import type { Store } from "@blud/core/store.js";
import {
  PUSH_SUBSCRIPTIONS_TABLE,
  notifyAccount,
  subscriptionId,
  type PushSubscriptionRecord
} from "@blud/runtime/push.js";
import {
  appendShare,
  deleteSharesForAccount,
  SHARE_RECORD_MAX_BYTES,
  sharesPath
} from "@blud/runtime/sharing.js";
import { WorkspaceApi } from "@blud/runtime/workspace.js";

const execFileAsync = promisify(execFile);

/* ------------------------------ sharing ------------------------------ */

test("sharing: oversized record is truncated to the record cap", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-sweep-share-"));
  try {
    appendShare(dir, {
      id: "big",
      createdAt: new Date().toISOString(),
      accountId: "acct-1",
      prompt: "p".repeat(200_000),
      reply: "r".repeat(200_000)
    });
    appendShare(dir, {
      id: "small",
      createdAt: new Date().toISOString(),
      accountId: "acct-2",
      prompt: "hi",
      reply: "hello"
    });
    const lines = readFileSync(sharesPath(dir), "utf8").trim().split("\n");
    assert.equal(lines.length, 2);
    assert.ok(Buffer.byteLength(lines[0] as string) <= SHARE_RECORD_MAX_BYTES);
    const big = JSON.parse(lines[0] as string) as { prompt: string; reply: string };
    assert.equal(big.prompt.length, 32_000);
    assert.equal(big.reply.length, 32_000);

    assert.equal(deleteSharesForAccount(dir, "acct-1"), 1);
    const kept = readFileSync(sharesPath(dir), "utf8").trim().split("\n");
    assert.equal(kept.length, 1);
    assert.match(kept[0] as string, /"small"/);
    // No match: file untouched, count zero.
    assert.equal(deleteSharesForAccount(dir, "nobody"), 0);
    assert.equal(readFileSync(sharesPath(dir), "utf8").trim().split("\n").length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("sharing delete: overlong lines stream through verbatim", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-sweep-share-"));
  try {
    const path = sharesPath(dir);
    mkdirSync(join(dir, "training"), { recursive: true });
    // >1MB single line (legacy/corrupt): kept byte-for-byte, even
    // though it mentions the account being deleted — it cannot be
    // parsed within the line cap, so it is not attributable.
    const overlong = JSON.stringify({
      id: "legacy",
      accountId: "acct-1",
      prompt: "x".repeat(1_200_000),
      reply: "y"
    });
    const mine = JSON.stringify({ id: "mine", accountId: "acct-1", prompt: "p", reply: "r" });
    const theirs = JSON.stringify({ id: "theirs", accountId: "acct-2", prompt: "p", reply: "r" });
    const garbage = "not json at all";
    writeFileSync(path, [overlong, mine, garbage, theirs].join("\n") + "\n");

    assert.equal(deleteSharesForAccount(dir, "acct-1"), 1);
    const kept = readFileSync(path, "utf8").split("\n");
    assert.equal(kept[0], overlong, "overlong line preserved verbatim");
    assert.ok(kept.includes(garbage), "unparseable lines are kept");
    assert.ok(kept.some((line) => line.includes('"theirs"')));
    assert.ok(!kept.some((line) => line.includes('"mine"')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("sharing delete: unterminated final lines, overlong and normal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-sweep-share-"));
  try {
    const path = sharesPath(dir);
    mkdirSync(join(dir, "training"), { recursive: true });
    const mine = JSON.stringify({ id: "mine", accountId: "acct-1", prompt: "p", reply: "r" });
    const tail = JSON.stringify({ id: "tail", accountId: "acct-2", prompt: "p", reply: "r" });
    // No trailing newline: the pending tail must still be examined.
    writeFileSync(path, mine + "\n" + tail);
    assert.equal(deleteSharesForAccount(dir, "acct-1"), 1);
    assert.equal(readFileSync(path, "utf8"), tail + "\n");

    // Overlong unterminated tail after a deletable line.
    const overlongTail = "z".repeat(1_100_000);
    writeFileSync(path, mine + "\n" + overlongTail);
    assert.equal(deleteSharesForAccount(dir, "acct-1"), 1);
    assert.equal(readFileSync(path, "utf8"), overlongTail);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("sharing delete: rewrite failure throws and leaves no tmp behind", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-sweep-share-"));
  const training = join(dir, "training");
  try {
    // Corrupt store: shares.jsonl is a directory. The streaming read
    // fails mid-rewrite; the tmp file must be cleaned up. (chmod
    // would not work here — CI may run as root.)
    mkdirSync(sharesPath(dir), { recursive: true });
    assert.throws(() => deleteSharesForAccount(dir, "acct-1"));
    assert.deepEqual(readdirSync(training), ["shares.jsonl"]);
    assert.ok(existsSync(sharesPath(dir)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* -------------------------------- push -------------------------------- */

function receiverKeys(): { p256dh: string; auth: string } {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    p256dh: ecdh.getPublicKey().toString("base64url"),
    auth: randomBytes(16).toString("base64url")
  };
}

async function pushStore(count: number, endpointFor: (i: number) => string) {
  const root = await mkdtemp(join(tmpdir(), "blud-sweep-push-"));
  const store = new FileStore(join(root, "store"));
  await store.init();
  const keys = receiverKeys();
  for (let i = 0; i < count; i += 1) {
    const endpoint = endpointFor(i);
    const record: PushSubscriptionRecord = {
      id: subscriptionId("acct-1", endpoint) + "-" + i,
      accountId: "acct-1",
      endpoint,
      keys,
      createdAt: new Date().toISOString()
    };
    await store.put(PUSH_SUBSCRIPTIONS_TABLE, record);
  }
  return {
    store,
    cleanup: async () => {
      await store.close();
      await rm(root, { recursive: true, force: true });
    }
  };
}

test("push notify: 200-subscription cap and bounded parallelism", async () => {
  const { store, cleanup } = await pushStore(
    205,
    (i) => "https://push.example.com/sub/" + i
  );
  try {
    let inFlight = 0;
    let maxInFlight = 0;
    let calls = 0;
    const counts = await notifyAccount(
      {
        store,
        subject: "mailto:me@example.com",
        fetchImpl: async () => {
          calls += 1;
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 5));
          inFlight -= 1;
          return { status: 201 };
        }
      },
      "acct-1",
      { title: "t", body: "b" }
    );
    assert.equal(calls, 200, "hard cap per notify");
    assert.deepEqual(counts, { sent: 200, pruned: 0, failed: 0 });
    assert.ok(maxInFlight <= 8, "parallelism bounded, saw " + maxInFlight);
    assert.ok(maxInFlight > 1, "delivery is actually parallel");
  } finally {
    await cleanup();
  }
});

test("push notify: oversized multibyte payload is refused before sending", async () => {
  const { store, cleanup } = await pushStore(1, () => "https://push.example.com/sub/0");
  try {
    let calls = 0;
    const counts = await notifyAccount(
      {
        store,
        subject: "mailto:me@example.com",
        fetchImpl: async () => {
          calls += 1;
          return { status: 201 };
        }
      },
      "acct-1",
      {
        // Field caps are in UTF-16 units; 3-byte chars push the JSON
        // body past the push-service ceiling even after truncation.
        title: "界".repeat(200),
        body: "界".repeat(1000),
        url: "/" + "界".repeat(499),
        tag: "界".repeat(100)
      }
    );
    assert.equal(calls, 0);
    assert.deepEqual(counts, { sent: 0, pruned: 0, failed: 0 });
  } finally {
    await cleanup();
  }
});

test("push default fetch: non-public endpoints fail without dialing", async () => {
  const endpoints = [
    "http://push.example.com/sub",
    "https://user:pass@push.example.com/sub",
    "https://localhost/sub",
    "https://sub.localhost/sub",
    "https://127.0.0.1/sub",
    "https://[::1]/sub",
    "https://169.254.169.254/latest/meta-data",
    "https://10.0.0.5/sub",
    "https://[fd00::1]/sub"
  ];
  const { store, cleanup } = await pushStore(endpoints.length, (i) => endpoints[i] as string);
  try {
    const logs: string[] = [];
    // No fetchImpl: the SSRF-pinned default fetch must refuse every
    // one of these before any connection is attempted.
    const counts = await notifyAccount(
      { store, subject: "mailto:me@example.com", log: (message) => logs.push(message) },
      "acct-1",
      { title: "t", body: "b" }
    );
    assert.deepEqual(counts, { sent: 0, pruned: 0, failed: endpoints.length });
    assert.equal(logs.length, endpoints.length);
    assert.ok(logs.every((line) => /push delivery failed/.test(line)));
    // Failures are not prunes: subscriptions remain for a later retry.
    assert.equal((await store.list(PUSH_SUBSCRIPTIONS_TABLE)).length, endpoints.length);
  } finally {
    await cleanup();
  }
});

/* ------------------------------ workspace ------------------------------ */

class MemStore {
  readonly tables = new Map<string, Map<string, any>>();
  async init(): Promise<void> {}
  async put(table: string, value: any): Promise<any> {
    let rows = this.tables.get(table);
    if (!rows) {
      rows = new Map();
      this.tables.set(table, rows);
    }
    rows.set(value.id, value);
    return value;
  }
  async get(table: string, id: string): Promise<any> {
    return this.tables.get(table)?.get(id);
  }
  async list(table: string): Promise<any[]> {
    return [...(this.tables.get(table)?.values() ?? [])];
  }
  async remove(table: string, id: string): Promise<boolean> {
    return this.tables.get(table)?.delete(id) ?? false;
  }
  async compact(): Promise<number> {
    return 0;
  }
  async drop(table: string): Promise<void> {
    this.tables.delete(table);
  }
  async close(): Promise<void> {}
}

interface Harness {
  base: string;
  root: string;
  acctDir: string;
  close(): Promise<void>;
}

async function harness(env: Record<string, string> = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "blud-sweep-ws-"));
  const wsRoot = join(root, "workspace");
  const acctDir = join(wsRoot, "accounts", "acct1");
  await mkdir(acctDir, { recursive: true });
  const api = new WorkspaceApi({
    store: new MemStore() as unknown as Store,
    workspaceDirFor: (accountId) => (accountId ? join(wsRoot, "accounts", accountId) : wsRoot),
    env,
    log: () => undefined
  });
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    void api
      .handle(req, res, url, path, {
        kind: "account",
        account: { id: "acct1", email: "acct1@example.com" }
      })
      .then((handled) => {
        if (!handled && !res.writableEnded) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unhandled" }));
        }
      });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    base: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
    root,
    acctDir,
    async close() {
      api.shutdown();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  };
}

async function call(
  h: Harness,
  method: string,
  path: string,
  body?: Record<string, unknown>
): Promise<{ status: number; body: any; text: string }> {
  const response = await fetch(h.base + path, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : {},
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  const text = await response.text();
  let parsed: any = {};
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = {};
  }
  return { status: response.status, body: parsed, text };
}

test("workspace quota: pre-existing bytes count, replacement is credited", async () => {
  const h = await harness({
    BLUD_WORKSPACE_QUOTA_BYTES: "100",
    BLUD_WORKSPACE_FILE_MAX_BYTES: "1000"
  });
  try {
    await writeFile(join(h.acctDir, "existing.txt"), "x".repeat(90));
    const over = await call(h, "PUT", "/v1/workspace/file", {
      path: "new.txt",
      content: "y".repeat(20)
    });
    assert.equal(over.status, 413);
    assert.match(over.body.error, /disk quota/);
    // Replacing the 90-byte file with 100 bytes fits exactly.
    const replaced = await call(h, "PUT", "/v1/workspace/file", {
      path: "existing.txt",
      content: "z".repeat(100)
    });
    assert.equal(replaced.status, 200, replaced.text);
    assert.equal(replaced.body.size, 100);
  } finally {
    await h.close();
  }
});

test("workspace search: file-count cap truncates and reports scanned", async () => {
  const h = await harness({ BLUD_WORKSPACE_SEARCH_MAX_FILES: "2" });
  try {
    for (let i = 0; i < 5; i += 1) {
      await writeFile(join(h.acctDir, "f" + i + ".txt"), "needle " + i + "\n");
    }
    const result = await call(h, "POST", "/v1/workspace/search", { query: "needle" });
    assert.equal(result.status, 200, result.text);
    assert.equal(result.body.truncated, true);
    assert.equal(result.body.scannedFiles, 2);
    assert.equal(result.body.matches.length, 2);
  } finally {
    await h.close();
  }
});

test("workspace body: declared-oversize 413, chunked large body accepted", async () => {
  const h = await harness({ BLUD_WORKSPACE_FILE_MAX_BYTES: "1048576" });
  try {
    // Declared content-length beyond the route cap: refused up front.
    const oversize = await call(h, "PUT", "/v1/workspace/file", {
      path: "big.txt",
      content: "x".repeat(2_000_000)
    });
    assert.equal(oversize.status, 413);
    assert.match(oversize.body.error, /request body too large/);

    // Chunked (no content-length) body larger than the 64KB initial
    // buffer but within the cap: streamed and stored whole.
    const content = "y".repeat(150_000);
    const payload = JSON.stringify({ path: "chunked.txt", content });
    const port = Number(new URL(h.base).port);
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          path: "/v1/workspace/file",
          method: "PUT",
          headers: { "content-type": "application/json" }
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        }
      );
      req.on("error", reject);
      for (let i = 0; i < payload.length; i += 16_384) {
        req.write(payload.slice(i, i + 16_384));
      }
      req.end();
    });
    assert.equal(status, 201);
    assert.equal(readFileSync(join(h.acctDir, "chunked.txt"), "utf8").length, 150_000);
  } finally {
    await h.close();
  }
});

test("workspace git push guards: multiple push URLs and insteadOf rewrites", async () => {
  const h = await harness();
  try {
    const repo = join(h.acctDir, "repo");
    await mkdir(repo, { recursive: true });
    const git = async (args: string[]) => {
      await execFileAsync(
        "git",
        ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
        { cwd: repo }
      );
    };
    await git(["init", "-q", "-b", "main"]);
    await writeFile(join(repo, "a.txt"), "alpha\n");
    await git(["add", "a.txt"]);
    await git(["commit", "-q", "-m", "initial"]);
    await git(["remote", "add", "origin", "https://93.184.216.34/x.git"]);
    // Two stored push URLs (the fetch URL alone does not count).
    await git(["remote", "set-url", "--add", "--push", "origin", "https://93.184.216.35/y.git"]);
    await git(["remote", "set-url", "--add", "--push", "origin", "https://93.184.216.36/z.git"]);

    const push = (body: Record<string, unknown>) =>
      call(h, "POST", "/v1/workspace/git", {
        action: "push",
        path: "repo",
        confirm: true,
        token: "tok-secret",
        ...body
      });

    const multi = await push({});
    assert.equal(multi.status, 400);
    assert.match(multi.body.error, /exactly one push URL/);
    assert.ok(!multi.text.includes("tok-secret"));

    await git(["remote", "set-url", "--delete", "--push", "origin", "https://93.184.216.35/y.git"]);
    await git(["remote", "set-url", "--delete", "--push", "origin", "https://93.184.216.36/z.git"]);
    await git(["config", "url.https://93.184.216.34/.insteadOf", "https://example.com/"]);
    const rewritten = await push({});
    assert.equal(rewritten.status, 400);
    assert.match(rewritten.body.error, /insteadOf rewrites are not allowed/);
    assert.ok(!rewritten.text.includes("tok-secret"));
  } finally {
    await h.close();
  }
});

test("workspace git: jail refusal is a clean 503, not a 500", async () => {
  const h = await harness();
  const previous = {
    BLUD_JAIL: process.env.BLUD_JAIL,
    BLUD_ALLOW_UNJAILED: process.env.BLUD_ALLOW_UNJAILED,
    NODE_ENV: process.env.NODE_ENV,
    NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT
  };
  try {
    await mkdir(join(h.acctDir, "repo"), { recursive: true });
    process.env.BLUD_JAIL = "0";
    delete process.env.BLUD_ALLOW_UNJAILED;
    process.env.NODE_ENV = "production";
    delete process.env.NODE_TEST_CONTEXT;
    resetJailProbeForTests();
    const result = await call(h, "POST", "/v1/workspace/git", {
      action: "init",
      path: "repo"
    });
    assert.equal(result.status, 503, result.text);
    assert.match(result.body.error, /sandbox jail unavailable/);
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    resetJailProbeForTests();
    await h.close();
  }
});
