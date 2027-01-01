/**
 * Coverage-oriented behavior tests for the workspace coding
 * environment (workspace.ts) plus the error branches of server.ts,
 * accounts.ts, backup.ts and user-data.ts that the feature suites
 * (workspace/auth/backup/console-api) do not reach: bad paths,
 * oversized/binary files, rename conflicts, terminal concurrency,
 * dev-server start failures and port conflicts, preview-token
 * forgery/expiry, git clone URL validation, env-var name rules,
 * malformed JSON / wrong-method routes, cron runner edges, token
 * expiry/reuse, restore corruption and snapshot failure handling.
 *
 * Hermetic: loopback port 0 only, temp dirs, fake fetch for GitHub,
 * no external network (clone/push URLs are all rejected before any
 * dial, or use public IP literals that fail validation first).
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createCipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { deflateSync } from "node:zlib";

import { Agent, EchoModel, FileStore, ToolRegistry, loadConfig } from "@blud/core";
import type { Store } from "@blud/core/store.js";
import { Scheduler } from "@blud/core/scheduler.js";
import { SkillRegistry } from "@blud/skills";
import { buildAdapters } from "@blud/transports/adapters.js";
import { Accounts, accountInputProblem } from "@blud/runtime/accounts.js";
import {
  GithubBackup,
  decryptSnapshot,
  encryptSnapshot,
  isSafeWorkspacePath,
  packBundle,
  parseBackupConfig,
  unpackBundle
} from "@blud/runtime/backup.js";
import { ChannelRegistry } from "@blud/runtime/channel-registry.js";
import { createMetricsCounters } from "@blud/runtime/metrics.js";
import { JOBS, createRuntimeServer, runCronJob, type JobRecord } from "@blud/runtime/server.js";
import {
  classifyUpload,
  extractPdfText,
  sanitizeUploadName,
  scanArtifacts,
  sessionExportMarkdown,
  verifyUploadBytes
} from "@blud/runtime/user-data.js";
import { WorkspaceApi, sanitizeRemoteUrl } from "@blud/runtime/workspace.js";

type Json = Record<string, any>;

/** In-memory Store stand-in: enough for workspace env records + jobs. */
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

/* ------------------------------------------------------------------ */
/* WorkspaceApi harness: the API mounted directly, env limits shrunk  */
/* so caps are reachable with tiny fixtures. Principal is chosen by   */
/* the x-who header ("operator" or an account id).                    */
/* ------------------------------------------------------------------ */

interface WsHarness {
  base: string;
  root: string;
  wsRoot: string;
  store: MemStore;
  api: WorkspaceApi;
  logs: string[];
  dirFor(who: string): string;
  close(): Promise<void>;
}

async function wsHarness(
  env: Record<string, string> = {},
  options: { apiKey?: string } = {}
): Promise<WsHarness> {
  const root = await mkdtemp(join(tmpdir(), "blud-cov-ws-"));
  const wsRoot = join(root, "workspace");
  await mkdir(wsRoot, { recursive: true });
  const store = new MemStore();
  const logs: string[] = [];
  const api = new WorkspaceApi({
    store: store as unknown as Store,
    workspaceDirFor: (accountId) =>
      accountId ? join(wsRoot, "accounts", accountId) : wsRoot,
    env: {
      BLUD_WORKSPACE_FILE_MAX_BYTES: "64",
      BLUD_WORKSPACE_ENV_MAX_VARS: "2",
      BLUD_WORKSPACE_TERMINAL_MAX_CONCURRENT: "1",
      BLUD_WORKSPACE_TERMINAL_MAX_BYTES: "16",
      BLUD_WORKSPACE_PREVIEW_MAX_BODY_BYTES: "8",
      ...env
    },
    ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
    log: (message) => logs.push(message)
  });
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const whoHeader = String(req.headers["x-who"] ?? "operator");
    const who =
      whoHeader === "operator"
        ? ({ kind: "operator" } as const)
        : ({ kind: "account", account: { id: whoHeader, email: whoHeader + "@example.com" } } as const);
    void api.handle(req, res, url, path, who).then((handled) => {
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
    wsRoot,
    store,
    api,
    logs,
    dirFor: (who) => (who === "operator" ? wsRoot : join(wsRoot, "accounts", who)),
    async close() {
      api.shutdown();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  };
}

interface WsResult {
  status: number;
  body: Json;
  text: string;
  headers: Headers;
}

async function ws(
  h: WsHarness,
  method: string,
  path: string,
  options: { who?: string; body?: unknown; rawBody?: string; headers?: Record<string, string> } = {}
): Promise<WsResult> {
  const response = await fetch(h.base + path, {
    method,
    headers: {
      "x-who": options.who ?? "acct1",
      ...(options.body !== undefined || options.rawBody !== undefined
        ? { "content-type": "application/json" }
        : {}),
      ...(options.headers ?? {})
    },
    ...(options.rawBody !== undefined
      ? { body: options.rawBody }
      : options.body !== undefined
        ? { body: JSON.stringify(options.body) }
        : {})
  });
  const text = await response.text();
  let body: Json = {};
  try {
    body = JSON.parse(text) as Json;
  } catch {
    body = {};
  }
  return { status: response.status, body, text, headers: response.headers };
}

const putWsFile = (h: WsHarness, path: string, content: string, who = "acct1") =>
  ws(h, "PUT", "/v1/workspace/file", { who, body: { path, content } });

async function terminalEvents(
  h: WsHarness,
  body: Record<string, unknown>,
  who = "acct1"
): Promise<{ status: number; events: Json[] }> {
  const result = await ws(h, "POST", "/v1/workspace/terminal", { who, body });
  const events = result.text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Json);
  return { status: result.status, events };
}

const stdoutOf = (events: Json[]): string =>
  events.filter((event) => event.type === "stdout").map((event) => String(event.data)).join("");

/** Poll a condition with a deadline; returns false on timeout. */
async function until(check: () => Promise<boolean>, timeoutMs = 20000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function hostGit(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
      { cwd },
      (error, stdout, stderr) => {
        if (error) reject(new Error("git " + args.join(" ") + ": " + stderr));
        else resolve(stdout);
      }
    );
  });
}

/* ------------------------- workspace files ------------------------- */

test("workspace files: bad paths, oversized, binary, dir/symlink conflicts", async () => {
  const h = await wsHarness();
  try {
    // Every escape/malformed shape is the same indistinguishable 404.
    const badPaths = [
      "../secret",
      "a/../../secret",
      "/etc/passwd",
      "C:\\windows\\win.ini",
      "C:/windows/win.ini",
      "x".repeat(256),
      Array.from({ length: 30 }, () => "segment-" + "y".repeat(40)).join("/")
    ];
    for (const bad of badPaths) {
      const got = await ws(h, "GET", "/v1/workspace/file?path=" + encodeURIComponent(bad));
      assert.equal(got.status, 404, bad.slice(0, 40));
      const put = await putWsFile(h, bad, "x");
      assert.equal(put.status, 404, "PUT " + bad.slice(0, 40));
    }
    // NUL byte in the path.
    assert.equal((await ws(h, "GET", "/v1/workspace/file?path=a%00b")).status, 404);

    // Missing/empty path and wrong node types.
    assert.equal((await ws(h, "GET", "/v1/workspace/file")).status, 400);
    assert.equal((await ws(h, "GET", "/v1/workspace/file?path=.")).status, 400);
    assert.equal((await putWsFile(h, "", "x")).status, 400);
    await ws(h, "POST", "/v1/workspace/mkdir", { body: { path: "dir" } });
    assert.equal((await ws(h, "GET", "/v1/workspace/file?path=dir")).status, 400);
    assert.equal((await ws(h, "GET", "/v1/workspace/tree?path=missing")).status, 404);
    await putWsFile(h, "plain.txt", "hello");
    assert.equal((await ws(h, "GET", "/v1/workspace/tree?path=plain.txt")).status, 400);

    // Malformed bodies: bad JSON, non-object JSON, missing content,
    // unknown encoding — all 400, never 500.
    for (const rawBody of ["{nope", "[1,2]", '"str"', "42", "null", ""]) {
      const result = await ws(h, "PUT", "/v1/workspace/file", { rawBody });
      assert.equal(result.status, 400, JSON.stringify(rawBody));
    }
    assert.equal(
      (await ws(h, "PUT", "/v1/workspace/file", { body: { path: "a.txt" } })).status,
      400
    );
    assert.equal(
      (await ws(h, "PUT", "/v1/workspace/file", { body: { path: "a.txt", content: 42 } })).status,
      400
    );
    assert.equal(
      (
        await ws(h, "PUT", "/v1/workspace/file", {
          body: { path: "a.txt", content: "x", encoding: "hex" }
        })
      ).status,
      400
    );

    // Oversized: utf8 content, base64 content, and a body so large it
    // trips the transport cap before the content cap (file cap = 64).
    assert.equal((await putWsFile(h, "big.txt", "x".repeat(65))).status, 413);
    assert.equal((await putWsFile(h, "big.txt", "x".repeat(64))).status, 201);
    const bigB64 = await ws(h, "PUT", "/v1/workspace/file", {
      body: { path: "big.bin", content: Buffer.alloc(65).toString("base64"), encoding: "base64" }
    });
    assert.equal(bigB64.status, 413);
    // Body past the transport cap: the server 413s mid-upload, so
    // drive it with raw http and stop sending once answered.
    const hugeStatus = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(h.base + "/v1/workspace/file", {
        method: "PUT",
        headers: { "x-who": "acct1", "content-type": "application/json" }
      });
      req.on("response", (res) => {
        res.resume();
        res.on("end", () => {
          req.destroy();
          resolve(res.statusCode ?? 0);
        });
      });
      req.on("error", (error) => {
        // Reset after the 413 landed is fine; only fail pre-response.
        if ((error as NodeJS.ErrnoException).code !== "ECONNRESET") reject(error);
      });
      req.write(JSON.stringify({ path: "huge.txt", content: "x".repeat(200_000) }));
    });
    assert.equal(hugeStatus, 413);
    // A file that grew past the cap on disk cannot be read back either.
    await writeFile(join(h.dirFor("acct1"), "ondisk.txt"), "y".repeat(100));
    assert.equal((await ws(h, "GET", "/v1/workspace/file?path=ondisk.txt")).status, 413);
    assert.equal(
      (await ws(h, "GET", "/v1/workspace/file?path=ondisk.txt&encoding=base64")).status,
      413
    );

    // Binary detection: NUL bytes and invalid UTF-8 both read as 415
    // in utf8 mode and round-trip in base64 mode.
    for (const [name, bytes] of [
      ["nul.bin", Buffer.from([0x41, 0x00, 0x42])],
      ["latin.bin", Buffer.from([0xff, 0xfe, 0x41])]
    ] as const) {
      const put = await ws(h, "PUT", "/v1/workspace/file", {
        body: { path: name, content: bytes.toString("base64"), encoding: "base64" }
      });
      assert.equal(put.status, 201, name);
      const utf8 = await ws(h, "GET", "/v1/workspace/file?path=" + name);
      assert.equal(utf8.status, 415, name);
      assert.equal(utf8.body.binary, true);
      const b64 = await ws(h, "GET", "/v1/workspace/file?path=" + name + "&encoding=base64");
      assert.deepEqual(Buffer.from(b64.body.content, "base64"), bytes);
    }
    const textB64 = await ws(h, "GET", "/v1/workspace/file?path=plain.txt&encoding=base64");
    assert.equal(textB64.body.binary, false);
    assert.equal(Buffer.from(textB64.body.content, "base64").toString(), "hello");

    // Writing onto a directory is a conflict; writing through a
    // symlink (even one pointing inside the workspace) is refused,
    // while reading through an in-workspace symlink works.
    assert.equal((await putWsFile(h, "dir", "x")).status, 409);
    await symlink(join(h.dirFor("acct1"), "plain.txt"), join(h.dirFor("acct1"), "alias.txt"));
    assert.equal((await putWsFile(h, "alias.txt", "overwrite")).status, 400);
    const viaLink = await ws(h, "GET", "/v1/workspace/file?path=alias.txt");
    assert.equal(viaLink.status, 200);
    assert.equal(viaLink.body.content, "hello");
    // Deleting a symlink removes the link, never the target.
    assert.equal((await ws(h, "DELETE", "/v1/workspace/file?path=alias.txt")).status, 200);
    assert.equal((await ws(h, "GET", "/v1/workspace/file?path=plain.txt")).status, 200);
    assert.equal((await ws(h, "DELETE", "/v1/workspace/file?path=missing.txt")).status, 404);
    // Deleting an EMPTY directory without recursive=1 rmdirs it.
    const deleteDir = await ws(h, "DELETE", "/v1/workspace/file?path=dir");
    assert.equal(deleteDir.status, 200, deleteDir.text);
    assert.equal((await ws(h, "GET", "/v1/workspace/file?path=dir")).status, 404);
  } finally {
    await h.close();
  }
});

test("workspace mkdir/rename: conflicts, overwrite, into-itself, parent creation", async () => {
  const h = await wsHarness();
  try {
    const mkdir = (path: string) => ws(h, "POST", "/v1/workspace/mkdir", { body: { path } });
    const rename = (body: Record<string, unknown>) =>
      ws(h, "POST", "/v1/workspace/rename", { body });

    assert.equal((await mkdir("")).status, 400);
    assert.equal((await mkdir("a/b")).status, 201);
    const again = await mkdir("a/b");
    assert.equal(again.status, 200);
    assert.equal(again.body.created, false);
    await putWsFile(h, "file.txt", "data");
    assert.equal((await mkdir("file.txt")).status, 409);
    assert.equal((await mkdir("../evil")).status, 404);

    assert.equal((await rename({ from: "", to: "x" })).status, 400);
    assert.equal((await rename({ from: "file.txt", to: "" })).status, 400);
    assert.equal((await rename({ from: "file.txt", to: "file.txt" })).status, 400);
    assert.equal((await rename({ from: "a", to: "a/b/c" })).status, 400);
    assert.equal((await rename({ from: "missing.txt", to: "x.txt" })).status, 404);
    assert.equal((await rename({ from: "file.txt", to: "../x.txt" })).status, 404);

    // Destination conflict needs explicit overwrite.
    await putWsFile(h, "other.txt", "other");
    assert.equal((await rename({ from: "file.txt", to: "other.txt" })).status, 409);
    assert.equal(
      (await rename({ from: "file.txt", to: "other.txt", overwrite: false })).status,
      409
    );
    const overwritten = await rename({ from: "file.txt", to: "other.txt", overwrite: true });
    assert.equal(overwritten.status, 200);
    assert.equal(
      (await ws(h, "GET", "/v1/workspace/file?path=other.txt")).body.content,
      "data"
    );
    assert.equal((await ws(h, "GET", "/v1/workspace/file?path=file.txt")).status, 404);

    // Rename creates destination parents; a directory moves whole.
    await putWsFile(h, "a/b/deep.txt", "deep");
    assert.equal((await rename({ from: "a", to: "moved/nested" })).status, 200);
    assert.equal(
      (await ws(h, "GET", "/v1/workspace/file?path=moved/nested/b/deep.txt")).body.content,
      "deep"
    );
    // Overwriting a non-empty directory with a file replaces it.
    assert.equal(
      (await rename({ from: "other.txt", to: "moved", overwrite: true })).status,
      200
    );
    assert.equal((await ws(h, "GET", "/v1/workspace/file?path=moved")).body.content, "data");
  } finally {
    await h.close();
  }
});

test("workspace tree/search: caps, truncation, skip dirs, case, columns", async () => {
  const h = await wsHarness({ BLUD_WORKSPACE_TREE_MAX_ENTRIES: "3" });
  try {
    const acct = h.dirFor("acct1");
    await mkdir(join(acct, "node_modules", "pkg"), { recursive: true });
    await mkdir(join(acct, ".git"), { recursive: true });
    await writeFile(join(acct, "node_modules", "pkg", "index.js"), "needle in deps\n");
    await writeFile(join(acct, ".git", "config"), "needle in git\n");
    await putWsFile(h, "one.txt", "Needle first\nsecond needle here\n");
    await putWsFile(h, "two.txt", "needle again\n");
    await putWsFile(h, "sub/three.txt", "deep needle\n");
    await symlink(join(acct, "one.txt"), join(acct, "link.txt"));

    // Tree cap truncates and says so; depth is clamped, junk depth = 1.
    const tree = await ws(h, "GET", "/v1/workspace/tree?depth=5");
    assert.equal(tree.body.truncated, true);
    assert.equal(tree.body.entries.length, 3);
    const junkDepth = await ws(h, "GET", "/v1/workspace/tree?depth=banana");
    assert.equal(junkDepth.status, 200);
    assert.ok(junkDepth.body.entries.every((entry: Json) => !entry.path.includes("/")));
    const zeroDepth = await ws(h, "GET", "/v1/workspace/tree?depth=0");
    assert.equal(zeroDepth.status, 200);

    const search = (body: Record<string, unknown>) =>
      ws(h, "POST", "/v1/workspace/search", { body });
    assert.equal((await search({ query: "" })).status, 400);
    assert.equal((await search({})).status, 400);
    assert.equal((await search({ query: "x".repeat(501) })).status, 400);
    assert.equal((await search({ query: "needle", path: "missing" })).status, 404);
    assert.equal((await search({ query: "needle", path: "../x" })).status, 404);

    // Case-insensitive by default, skip dirs excluded, column reported.
    const all = await search({ query: "needle" });
    const paths = all.body.matches.map((match: Json) => match.path);
    assert.ok(!paths.some((path: string) => path.includes("node_modules")), paths.join());
    assert.ok(!paths.some((path: string) => path.includes(".git")), paths.join());
    assert.ok(!paths.includes("link.txt"), "symlinks are not scanned");
    const second = all.body.matches.find(
      (match: Json) => match.path === "one.txt" && match.line === 2
    );
    assert.equal(second.column, 8);
    assert.equal(all.body.truncated, false);
    assert.ok(all.body.scannedFiles >= 3);

    const sensitive = await search({ query: "Needle", caseSensitive: true });
    assert.deepEqual(
      sensitive.body.matches.map((match: Json) => [match.path, match.line]),
      [["one.txt", 1]]
    );

    // Limit truncates; a file scope scans just that file.
    const limited = await search({ query: "needle", limit: 1 });
    assert.equal(limited.body.matches.length, 1);
    assert.equal(limited.body.truncated, true);
    const fileScope = await search({ query: "needle", path: "two.txt" });
    assert.deepEqual(
      fileScope.body.matches.map((match: Json) => match.path),
      ["two.txt"]
    );
    // Plain queries are literal, not regex.
    await putWsFile(h, "dots.txt", "a.c\nabc\n");
    const literal = await search({ query: "a.c", path: "dots.txt" });
    assert.deepEqual(
      literal.body.matches.map((match: Json) => match.line),
      [1]
    );
  } finally {
    await h.close();
  }
});

test("workspace env: reserved/invalid names, value rules, cap, delete shapes", async () => {
  const h = await wsHarness();
  try {
    const put = (name: unknown, value: unknown, who = "acct1") =>
      ws(h, "PUT", "/v1/workspace/env", { who, body: { name, value } });

    for (const name of [
      "PATH", "HOME", "TMPDIR", "TEMP", "TMP", "SHELL", "USER", "LOGNAME",
      "LD_PRELOAD", "LD_LIBRARY_PATH", "NODE_OPTIONS", "GIT_SSH_COMMAND",
      "GIT_ASKPASS", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM",
      "BLUD_API_KEY", "BLUD_ANYTHING", "DYLD_INSERT_LIBRARIES"
    ]) {
      assert.equal((await put(name, "x")).status, 400, name);
    }
    for (const name of ["", "1ABC", "a-b", "a b", "a.b", "éclair", "A".repeat(129), 42, null]) {
      assert.equal((await put(name, "x")).status, 400, JSON.stringify(name));
    }
    // Value rules: required, bounded, NUL-free. Empty string is a value.
    assert.equal((await put("OK_NAME", undefined)).status, 400);
    assert.equal((await put("OK_NAME", 42)).status, 400);
    assert.equal((await put("OK_NAME", "x".repeat(8193))).status, 400);
    assert.equal((await put("OK_NAME", "a\0b")).status, 400);
    assert.equal((await put("lower_case9", "")).status, 201);

    // Cap is 2 in this harness: a third new name is 413, updating an
    // existing name at the cap still works.
    assert.equal((await put("SECOND", "2")).status, 201);
    assert.equal((await put("THIRD", "3")).status, 413);
    const update = await put("SECOND", "two");
    assert.equal(update.status, 200);
    // The cap is per scope: another account and the operator differ.
    assert.equal((await put("THIRD", "3", "acct2")).status, 201);
    assert.equal((await put("THIRD", "3", "operator")).status, 201);

    // No key material configured: stored as-is and the list says so.
    const list = await ws(h, "GET", "/v1/workspace/env");
    assert.match(list.body.storage, /as-is/);
    assert.ok(list.body.vars.every((entry: Json) => entry.encrypted === false));

    // Delete: unknown 404, missing name 400, body-carried name works.
    assert.equal((await ws(h, "DELETE", "/v1/workspace/env?name=NOPE")).status, 404);
    assert.equal((await ws(h, "DELETE", "/v1/workspace/env")).status, 400);
    const viaBody = await ws(h, "DELETE", "/v1/workspace/env", { body: { name: "SECOND" } });
    assert.equal(viaBody.status, 200);
    assert.equal((await ws(h, "DELETE", "/v1/workspace/env?name=SECOND")).status, 404);
    // After deleting, a new name fits under the cap again.
    assert.equal((await put("THIRD", "3")).status, 201);
  } finally {
    await h.close();
  }
});

test("workspace env: encryption keys, legacy rows, corrupt/copied ciphertext", async () => {
  const apiKey = "operator-secret";
  const h = await wsHarness({ BLUD_WORKSPACE_TERMINAL_MAX_BYTES: "4096" }, { apiKey });
  try {
    const put = await ws(h, "PUT", "/v1/workspace/env", {
      body: { name: "TOKEN", value: "s3cret" }
    });
    assert.equal(put.status, 201);
    assert.equal(put.body.encrypted, true);
    const stored = [...h.store.tables.get("workspace_env")!.values()][0];
    assert.ok(!String(stored.value).includes("s3cret"));

    // A pre-AAD row (encrypted without the record-id binding) still
    // decrypts; a row copied to another account does not; a corrupt
    // row is treated as unset and logged, never fatal.
    const key = createHash("sha256").update("blud-workspace-env\0" + apiKey).digest();
    const legacyIv = randomBytes(12);
    const legacyCipher = createCipheriv("aes-256-gcm", key, legacyIv);
    const legacyCiphertext = Buffer.concat([
      legacyCipher.update("legacy-value", "utf8"),
      legacyCipher.final()
    ]);
    const legacyValue = Buffer.concat([
      legacyIv,
      legacyCipher.getAuthTag(),
      legacyCiphertext
    ]).toString("base64");
    await h.store.put("workspace_env", {
      id: "acct1:LEGACY",
      accountId: "acct1",
      name: "LEGACY",
      value: legacyValue,
      encrypted: true,
      updatedAt: new Date().toISOString()
    });
    await h.store.put("workspace_env", {
      id: "acct1:CORRUPT",
      accountId: "acct1",
      name: "CORRUPT",
      value: Buffer.alloc(40, 9).toString("base64"),
      encrypted: true,
      updatedAt: new Date().toISOString()
    });
    // acct1's TOKEN blob transplanted into acct2's row.
    await h.store.put("workspace_env", {
      id: "acct2:TOKEN",
      accountId: "acct2",
      name: "TOKEN",
      value: stored.value,
      encrypted: true,
      updatedAt: new Date().toISOString()
    });

    const mine = await terminalEvents(h, {
      command: "printf '%s|%s|%s' \"$TOKEN\" \"$LEGACY\" \"${CORRUPT:-unset}\""
    });
    assert.equal(stdoutOf(mine.events), "s3cret|legacy-value|unset");
    assert.ok(h.logs.some((line) => line.includes("CORRUPT")), h.logs.join("\n"));

    const theirs = await terminalEvents(
      h,
      { command: "printf '%s' \"${TOKEN:-unset}\"" },
      "acct2"
    );
    assert.equal(stdoutOf(theirs.events), "unset");
  } finally {
    await h.close();
  }

  // An explicit 32-byte workspace key wins; a malformed one falls
  // back to the operator key rather than storing plaintext.
  const keyed = await wsHarness(
    { BLUD_WORKSPACE_ENV_KEY: Buffer.alloc(32, 3).toString("base64") },
    { apiKey }
  );
  try {
    const put = await ws(keyed, "PUT", "/v1/workspace/env", { body: { name: "A", value: "1" } });
    assert.equal(put.body.encrypted, true);
    const list = await ws(keyed, "GET", "/v1/workspace/env");
    assert.match(list.body.storage, /encrypted at rest/);
  } finally {
    await keyed.close();
  }
  const badKey = await wsHarness({ BLUD_WORKSPACE_ENV_KEY: "aGk=" }, { apiKey });
  try {
    const put = await ws(badKey, "PUT", "/v1/workspace/env", { body: { name: "A", value: "1" } });
    assert.equal(put.body.encrypted, true, "falls back to operator key");
  } finally {
    await badKey.close();
  }
});

/* --------------------- terminal + dev server ----------------------- */

test("workspace terminal: validation, output cap, concurrency cap", async () => {
  const h = await wsHarness();
  try {
    for (const body of [
      {},
      { command: "" },
      { command: "   " },
      { command: "x".repeat(32769) },
      { command: 42 }
    ]) {
      assert.equal((await terminalEvents(h, body)).status, 400, JSON.stringify(body).slice(0, 40));
    }
    assert.equal((await terminalEvents(h, { command: "true", cwd: "missing" })).status, 404);
    await putWsFile(h, "file.txt", "x");
    assert.equal((await terminalEvents(h, { command: "true", cwd: "file.txt" })).status, 400);
    assert.equal((await terminalEvents(h, { command: "true", cwd: "../" })).status, 404);
    assert.equal(
      (await ws(h, "POST", "/v1/workspace/terminal", { rawBody: "{bad" })).status,
      400
    );

    // Output cap (16 bytes here): stream is truncated, the command is
    // killed, and the exit event reports truncated=true.
    const capped = await terminalEvents(h, {
      command: "printf '0123456789abcdef0123456789'; sleep 5"
    });
    assert.equal(capped.status, 200);
    const exit = capped.events.at(-1)!;
    assert.equal(exit.type, "exit");
    assert.equal(exit.truncated, true);
    assert.ok(stdoutOf(capped.events).length <= 16, stdoutOf(capped.events));

    // Concurrency cap = 1: while one command runs (meta chunk read =
    // deterministic barrier), a second is 429; another scope is not
    // blocked; aborting frees the slot.
    const controller = new AbortController();
    const running = await fetch(h.base + "/v1/workspace/terminal", {
      method: "POST",
      headers: { "x-who": "acct1", "content-type": "application/json" },
      body: JSON.stringify({ command: "sleep 30" }),
      signal: controller.signal
    });
    assert.equal(running.status, 200);
    const reader = running.body!.getReader();
    const first = await reader.read();
    assert.match(new TextDecoder().decode(first.value), /"type":"meta"/);

    const second = await terminalEvents(h, { command: "echo nope" });
    assert.equal(second.status, 429);
    const otherScope = await terminalEvents(h, { command: "echo fine" }, "acct2");
    assert.equal(otherScope.status, 200);
    assert.match(stdoutOf(otherScope.events), /fine/);

    controller.abort();
    await reader.cancel().catch(() => undefined);
    const freed = await until(async () => {
      const retry = await terminalEvents(h, { command: "echo back" });
      return retry.status === 200 && stdoutOf(retry.events).includes("back");
    });
    assert.ok(freed, "terminal slot freed after abort");
  } finally {
    await h.close();
  }
});

test("workspace devserver: start failures, already-running, port conflicts, exit", async () => {
  const h = await wsHarness({ BLUD_WORKSPACE_FILE_MAX_BYTES: "8192" });
  const dev = (body: Record<string, unknown>, who = "acct1") =>
    ws(h, "POST", "/v1/workspace/devserver", { who, body });
  try {
    assert.equal((await dev({ action: "bogus" })).status, 400);
    assert.equal((await dev({})).status, 400);
    // No command and no package.json.
    const noScript = await dev({ action: "start" });
    assert.equal(noScript.status, 400);
    assert.match(noScript.body.error, /no dev\/start script/);
    // Scripts exist but neither dev nor start: they are named.
    await putWsFile(h, "package.json", JSON.stringify({ scripts: { build: "true", test: 42 } }));
    const named = await dev({ action: "start" });
    assert.equal(named.status, 400);
    assert.match(named.body.error, /scripts: build/);
    assert.ok(!named.body.error.includes("test"), "non-string scripts are ignored");
    // Malformed package.json reads as no scripts.
    await putWsFile(h, "bad/package.json", "{oops");
    assert.equal((await dev({ action: "start", cwd: "bad" })).status, 400);
    // cwd validation + command length + port range.
    assert.equal((await dev({ action: "start", command: "true", cwd: "missing" })).status, 404);
    await putWsFile(h, "file.txt", "x");
    assert.equal((await dev({ action: "start", command: "true", cwd: "file.txt" })).status, 400);
    assert.equal((await dev({ action: "start", command: "x".repeat(2001) })).status, 400);
    for (const port of [80, 1023, 65536, -5]) {
      assert.equal((await dev({ action: "start", command: "true", port })).status, 400, String(port));
    }

    // Status/logs/stop while stopped.
    const stopped = await ws(h, "GET", "/v1/workspace/devserver");
    assert.equal(stopped.body.running, false);
    assert.equal(stopped.body.status, "stopped");
    assert.deepEqual((await ws(h, "GET", "/v1/workspace/devserver/logs")).body.logs, []);
    assert.equal((await dev({ action: "stop" })).body.running, false);

    // Port conflict with an unrelated listener on this host.
    const blocker = createNetServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const blockedPort = (blocker.address() as AddressInfo).port;
    try {
      const conflict = await dev({ action: "start", command: "sleep 30", port: blockedPort });
      assert.equal(conflict.status, 409);
      assert.match(conflict.body.error, /already in use/);
    } finally {
      blocker.close();
    }

    // Start via start-script fallback; PORT/HOST are injected.
    await putWsFile(
      h,
      "app/package.json",
      JSON.stringify({ scripts: { start: "node -e \"console.log('port='+process.env.PORT+' host='+process.env.HOST); setTimeout(()=>{},30000)\"" } })
    );
    const started = await dev({ action: "start", cwd: "app" });
    assert.equal(started.status, 200, started.text);
    assert.equal(started.body.command, "npm run start");
    assert.equal(started.body.cwd, "app");
    const sawEnv = await until(async () => {
      const logs = await ws(h, "GET", "/v1/workspace/devserver/logs?tail=5");
      return logs.body.logs.some((line: Json) =>
        line.text.includes("port=" + started.body.port + " host=127.0.0.1")
      );
    });
    assert.ok(sawEnv, "PORT/HOST injected into dev server");

    // Already running: start is idempotent (same port, same process),
    // even with a different command requested.
    const again = await dev({ action: "start", command: "sleep 99" });
    assert.equal(again.status, 200);
    assert.equal(again.body.port, started.body.port);
    assert.equal(again.body.command, "npm run start");
    assert.equal(again.body.startedAt, started.body.startedAt);

    // Restart replaces the process and takes the new command.
    const restarted = await dev({ action: "restart", command: "echo restarted; sleep 30" });
    assert.equal(restarted.status, 200);
    assert.equal(restarted.body.command, "echo restarted; sleep 30");
    assert.equal(restarted.body.running, true);
    const sawRestart = await until(async () => {
      const logs = await ws(h, "GET", "/v1/workspace/devserver/logs?tail=banana");
      return logs.body.logs.some((line: Json) => line.text.includes("restarted"));
    });
    assert.ok(sawRestart);
    // tail is clamped both ways.
    assert.ok((await ws(h, "GET", "/v1/workspace/devserver/logs?tail=0")).body.logs.length <= 1);
    assert.equal((await dev({ action: "stop" })).body.running, false);

    // A dev server that exits on its own: status flips to exited with
    // the code, logs survive, preview is 502, restart works after exit.
    const exiting = await dev({ action: "start", command: "echo bye; exit 3" });
    assert.equal(exiting.status, 200);
    const exited = await until(async () => {
      const status = await ws(h, "GET", "/v1/workspace/devserver");
      return status.body.status === "exited";
    });
    assert.ok(exited);
    const finalStatus = await ws(h, "GET", "/v1/workspace/devserver");
    assert.equal(finalStatus.body.running, false);
    assert.equal(finalStatus.body.exitCode, 3);
    assert.ok(
      (await ws(h, "GET", "/v1/workspace/devserver/logs")).body.logs.some((line: Json) =>
        line.text.includes("bye")
      )
    );
    assert.equal((await ws(h, "GET", "/v1/workspace/preview/")).status, 502);
    const revived = await dev({ action: "restart", command: "sleep 30" });
    assert.equal(revived.body.running, true);
    await dev({ action: "stop" });
  } finally {
    await h.close();
  }
});

test("workspace preview: proxy rules, body cap, header stripping, bad path", async () => {
  const h = await wsHarness({ BLUD_WORKSPACE_FILE_MAX_BYTES: "8192" });
  try {
    await putWsFile(
      h,
      "server.js",
      [
        "const http = require('node:http');",
        "http.createServer((req, res) => {",
        "  const chunks = [];",
        "  req.on('data', (c) => chunks.push(c));",
        "  req.on('end', () => {",
        "    if (req.url === '/redirect') { res.writeHead(302, { location: '/there' }); res.end(); return; }",
        "    res.writeHead(201, {",
        "      'content-type': 'application/json',",
        "      'set-cookie': 'evil=1',",
        "      'content-security-policy': 'default-src *',",
        "      'x-custom': 'kept'",
        "    });",
        "    res.end(JSON.stringify({",
        "      method: req.method, url: req.url,",
        "      body: Buffer.concat(chunks).toString(),",
        "      cookie: req.headers.cookie ?? null,",
        "      auth: req.headers.authorization ?? null,",
        "      custom: req.headers['x-custom'] ?? null",
        "    }));",
        "  });",
        "}).listen(Number(process.env.PORT), '127.0.0.1');"
      ].join("\n")
    );
    const started = await ws(h, "POST", "/v1/workspace/devserver", {
      body: { action: "start", command: "node server.js" }
    });
    assert.equal(started.status, 200, started.text);
    const ready = await until(async () => (await ws(h, "GET", "/v1/workspace/preview/ping")).status === 201);
    assert.ok(ready, "dev server answers through preview");

    const posted = await fetch(h.base + "/v1/workspace/preview/echo?a=1", {
      method: "POST",
      headers: {
        "x-who": "acct1",
        authorization: "Bearer secret-token",
        cookie: "blud_preview=whatever",
        "x-custom": "yes"
      },
      body: "hi"
    });
    assert.equal(posted.status, 201);
    const echoed = (await posted.json()) as Json;
    assert.equal(echoed.method, "POST");
    assert.equal(echoed.url, "/echo?a=1");
    assert.equal(echoed.body, "hi");
    assert.equal(echoed.cookie, null, "cookies stripped before forwarding");
    assert.equal(echoed.auth, null, "authorization stripped before forwarding");
    assert.equal(echoed.custom, "yes");
    // Upstream cannot set cookies on the blud origin or relax the CSP.
    assert.equal(posted.headers.get("set-cookie"), null);
    assert.match(posted.headers.get("content-security-policy") ?? "", /sandbox/);
    assert.equal(posted.headers.get("x-custom"), "kept");
    assert.equal(posted.headers.get("x-content-type-options"), "nosniff");

    // Redirects pass through untouched (not followed server-side).
    const redirect = await fetch(h.base + "/v1/workspace/preview/redirect", {
      headers: { "x-who": "acct1" },
      redirect: "manual"
    });
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get("location"), "/there");
    await redirect.text();

    // Body cap is 8 bytes in this harness.
    const tooBig = await fetch(h.base + "/v1/workspace/preview/echo", {
      method: "POST",
      headers: { "x-who": "acct1" },
      body: "x".repeat(64)
    });
    assert.equal(tooBig.status, 413);
    await tooBig.text();

    // Malformed percent-encoding in the preview path is a 400.
    const badPath = await fetch(h.base + "/v1/workspace/preview/%zz", {
      headers: { "x-who": "acct1" }
    });
    assert.equal(badPath.status, 400);
    await badPath.text();

    await ws(h, "POST", "/v1/workspace/devserver", { body: { action: "stop" } });
  } finally {
    await h.close();
  }
});

test("workspace preview token: forge, tamper, expiry, generation, cookie parsing", async () => {
  const apiKey = "preview-key-material";
  const h = await wsHarness({}, { apiKey });
  try {
    const mint = await ws(h, "POST", "/v1/workspace/preview-token");
    assert.equal(mint.status, 200);
    assert.ok(Date.parse(mint.body.expiresAt) > Date.now());
    const setCookie = mint.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /^blud_preview=[^;]+; Path=\/v1\/workspace\/preview; HttpOnly; SameSite=Strict; Max-Age=3600$/);
    const cookie = setCookie.split(";")[0]!;
    assert.deepEqual(h.api.principalForPreviewCookie(cookie), {
      kind: "account",
      account: { id: "acct1", email: "" }
    });
    // Cookie among other cookies still resolves.
    assert.ok(h.api.principalForPreviewCookie("other=1; " + cookie + "; theme=dark"));
    // Operator scope mints an operator principal.
    const opMint = await ws(h, "POST", "/v1/workspace/preview-token", { who: "operator" });
    const opCookie = (opMint.headers.get("set-cookie") ?? "").split(";")[0]!;
    assert.deepEqual(h.api.principalForPreviewCookie(opCookie), { kind: "operator" });

    // Forgery shapes: none, empty, no signature, garbage, wrong sig.
    for (const forged of [
      undefined,
      "",
      "blud_preview=",
      "blud_preview=abc",
      "blud_preview=abc.def",
      "blud_preview=....",
      "other=1",
      cookie.slice(0, -2) + "xx"
    ]) {
      assert.equal(h.api.principalForPreviewCookie(forged), undefined, String(forged));
    }
    // Tampered payload (scope escalation to operator) with the
    // original signature does not verify.
    const [payload, sig] = cookie.slice("blud_preview=".length).split(".");
    const escalated = Buffer.from(
      JSON.stringify({ k: "operator", exp: Date.now() + 60_000, gen: 0 })
    ).toString("base64url");
    assert.equal(
      h.api.principalForPreviewCookie("blud_preview=" + escalated + "." + sig),
      undefined
    );
    void payload;

    // Correctly signed but expired / wrong-generation / malformed
    // payloads are rejected: expiry and revocation are checked after
    // the signature, so even a key-holder's stale token dies.
    const key = createHash("sha256").update("blud-preview\0" + apiKey).digest();
    const sign = (data: unknown): string => {
      const body = Buffer.from(
        typeof data === "string" ? data : JSON.stringify(data)
      ).toString("base64url");
      const signature = createHmac("sha256", key).update(body).digest("base64url");
      return "blud_preview=" + body + "." + signature;
    };
    assert.ok(
      h.api.principalForPreviewCookie(sign({ k: "acct1", exp: Date.now() + 60_000, gen: 0 }))
    );
    assert.equal(
      h.api.principalForPreviewCookie(sign({ k: "acct1", exp: Date.now() - 1, gen: 0 })),
      undefined,
      "expired"
    );
    assert.equal(
      h.api.principalForPreviewCookie(sign({ k: "acct1", exp: Date.now() + 60_000, gen: 7 })),
      undefined,
      "stale generation"
    );
    assert.equal(h.api.principalForPreviewCookie(sign("not json")), undefined);
    assert.equal(
      h.api.principalForPreviewCookie(sign({ k: 42, exp: Date.now() + 60_000 })),
      undefined
    );
    assert.equal(h.api.principalForPreviewCookie(sign({ k: "acct1" })), undefined);

    // invalidateScope revokes minted cookies (generation bump).
    h.api.invalidateScope("acct1");
    assert.equal(h.api.principalForPreviewCookie(cookie), undefined);
    const remint = await ws(h, "POST", "/v1/workspace/preview-token");
    const freshCookie = (remint.headers.get("set-cookie") ?? "").split(";")[0]!;
    assert.ok(h.api.principalForPreviewCookie(freshCookie));
  } finally {
    await h.close();
  }

  // Secure flag: public https URL, or trusted forwarded proto.
  const secure = await wsHarness({ BLUD_PUBLIC_URL: "https://blud.example.com" });
  try {
    const mint = await ws(secure, "POST", "/v1/workspace/preview-token");
    assert.match(mint.headers.get("set-cookie") ?? "", /; Secure$/);
  } finally {
    await secure.close();
  }
  const proxied = await wsHarness({ BLUD_TRUST_PROXY: "1" });
  try {
    const mint = await ws(proxied, "POST", "/v1/workspace/preview-token", {
      headers: { "x-forwarded-proto": "https, http" }
    });
    assert.match(mint.headers.get("set-cookie") ?? "", /; Secure$/);
    const plain = await ws(proxied, "POST", "/v1/workspace/preview-token", {
      headers: { "x-forwarded-proto": "http" }
    });
    assert.doesNotMatch(plain.headers.get("set-cookie") ?? "", /Secure/);
  } finally {
    await proxied.close();
  }
  // Without trust-proxy, a spoofed forwarded proto is ignored.
  const untrusted = await wsHarness();
  try {
    const mint = await ws(untrusted, "POST", "/v1/workspace/preview-token", {
      headers: { "x-forwarded-proto": "https" }
    });
    assert.doesNotMatch(mint.headers.get("set-cookie") ?? "", /Secure/);
  } finally {
    await untrusted.close();
  }
});

/* ------------------------------ git -------------------------------- */

test("workspace git: clone URL validation variants never dial out", async () => {
  const h = await wsHarness();
  try {
    const git = (body: Record<string, unknown>) => ws(h, "POST", "/v1/workspace/git", { body });
    const rejected: [string, RegExp][] = [
      ["", /public https/],
      ["not a url", /public https/],
      ["ftp://example.com/x.git", /only https/],
      ["ssh://git@example.com/x.git", /only https/],
      ["https://user@example.com/x.git", /credentials/],
      ["https://:pass@example.com/x.git", /credentials/],
      ["https://example.local/x.git", /must be public/],
      ["https://foo.internal/x.git", /must be public/],
      ["https://sub.localhost/x.git", /must be public/],
      ["https://localhost./x.git", /must be public/],
      ["https://10.0.0.5/x.git", /must be public/],
      ["https://172.16.0.9/x.git", /must be public/],
      ["https://192.168.0.1/x.git", /must be public/],
      ["https://0.0.0.0/x.git", /must be public/],
      ["https://[fe80::1]/x.git", /must be public/],
      ["https://[::]/x.git", /must be public/]
    ];
    for (const [url, pattern] of rejected) {
      const result = await git({ action: "clone", url });
      assert.equal(result.status, 400, url);
      assert.match(result.body.error, pattern, url);
    }
    // Public IP literal passes URL validation, then destination rules
    // bite before any network: no derivable name, existing non-empty
    // destination, traversal destination.
    const noName = await git({ action: "clone", url: "https://93.184.216.34/" });
    assert.equal(noName.status, 400);
    assert.match(noName.body.error, /path is required/);
    await putWsFile(h, "taken/file.txt", "here");
    const taken = await git({
      action: "clone",
      url: "https://93.184.216.34/repo.git",
      path: "taken"
    });
    assert.equal(taken.status, 409);
    const traversal = await git({
      action: "clone",
      url: "https://93.184.216.34/repo.git",
      path: "../outside"
    });
    assert.equal(traversal.status, 404);
    // A file (not empty dir) as destination is also a conflict.
    const fileDest = await git({
      action: "clone",
      url: "https://93.184.216.34/repo.git",
      path: "taken/file.txt"
    });
    assert.equal(fileDest.status, 409);
  } finally {
    await h.close();
  }

  // sanitizeRemoteUrl: userinfo never survives for display.
  assert.equal(
    sanitizeRemoteUrl("https://user:pass@github.com/x/y.git"),
    "https://github.com/x/y.git"
  );
  assert.equal(sanitizeRemoteUrl("https://github.com/x/y.git"), "https://github.com/x/y.git");
  assert.equal(sanitizeRemoteUrl("git@github.com:x/y.git"), "github.com:x/y.git");
  assert.equal(sanitizeRemoteUrl("plain-junk"), "plain-junk");
});

test("workspace git: commit/push validation, staged diff, rename status, ahead", async () => {
  const h = await wsHarness({ BLUD_WORKSPACE_GIT_DIFF_MAX_BYTES: "128" });
  try {
    const git = (body: Record<string, unknown>) => ws(h, "POST", "/v1/workspace/git", { body });
    assert.equal((await git({ action: "bogus" })).status, 400);
    assert.equal((await git({ action: "init", path: "missing" })).status, 404);
    await putWsFile(h, "file.txt", "x");
    assert.equal((await git({ action: "status", path: "file.txt" })).status, 400);

    await ws(h, "POST", "/v1/workspace/mkdir", { body: { path: "repo" } });
    // Log of a fresh repo is an empty list, not an error.
    assert.equal((await git({ action: "init", path: "repo" })).status, 200);
    const emptyLog = await git({ action: "log", path: "repo" });
    assert.equal(emptyLog.status, 200);
    assert.deepEqual(emptyLog.body.commits, []);
    const freshStatus = await git({ action: "status", path: "repo" });
    assert.equal(freshStatus.body.branch, "main");
    assert.equal(freshStatus.body.clean, true);
    assert.deepEqual(freshStatus.body.remotes, []);

    // Commit validation.
    await putWsFile(h, "repo/a.txt", "alpha\n");
    await putWsFile(h, "repo/b.txt", "beta\n");
    assert.equal((await git({ action: "commit", path: "repo", message: "  " })).status, 400);
    assert.equal(
      (await git({ action: "commit", path: "repo", message: "x".repeat(2001) })).status,
      400
    );
    // all:false with nothing staged is nothing-to-commit.
    assert.equal(
      (await git({ action: "commit", path: "repo", message: "m", all: false })).status,
      409
    );
    // Path-scoped commit leaves the other file untracked.
    const scoped = await git({ action: "commit", path: "repo", message: "only a", paths: ["a.txt"] });
    assert.equal(scoped.status, 200, scoped.text);
    const afterScoped = await git({ action: "status", path: "repo" });
    assert.deepEqual(
      afterScoped.body.entries.map((entry: Json) => entry.path),
      ["b.txt"]
    );
    // Author validation. NOTE: these attempts run `git add -A`
    // before validating the author, so b.txt is left staged.
    assert.equal(
      (await git({ action: "commit", path: "repo", message: "m", authorEmail: "nope" })).status,
      400
    );
    assert.equal(
      (
        await git({
          action: "commit",
          path: "repo",
          message: "m",
          authorName: "Evil <x>",
          authorEmail: "evil@example.com"
        })
      ).status,
      400
    );
    assert.equal((await git({ action: "commit", path: "repo", message: "rest" })).status, 200);

    // Staged vs unstaged diff, file filter, diff truncation cap.
    await putWsFile(h, "repo/a.txt", "alpha changed with a fairly long line of text\n");
    const unstaged = await git({ action: "diff", path: "repo", file: "a.txt" });
    assert.match(unstaged.body.diff, /^diff --git a\/a\.txt/);
    assert.ok(unstaged.body.diff.length <= 128);
    assert.equal(unstaged.body.truncated, true, "128-byte diff cap");
    const stagedEmpty = await git({ action: "diff", path: "repo", staged: true });
    assert.equal(stagedEmpty.body.diff, "");
    assert.equal(stagedEmpty.body.staged, true);
    const repoDir = join(h.dirFor("acct1"), "repo");
    await hostGit(repoDir, ["add", "a.txt"]);
    const staged = await git({ action: "diff", path: "repo", staged: true, file: "a.txt" });
    assert.match(staged.body.diff, /^diff --git a\/a\.txt/);
    assert.equal(staged.body.truncated, true);
    await hostGit(repoDir, ["commit", "-m", "change a"]);

    // Rename shows origPath in status.
    await hostGit(repoDir, ["mv", "b.txt", "renamed.txt"]);
    const renameStatus = await git({ action: "status", path: "repo" });
    const renameEntry = renameStatus.body.entries.find((entry: Json) => entry.path === "renamed.txt");
    assert.ok(renameEntry, JSON.stringify(renameStatus.body.entries));
    assert.equal(renameEntry.origPath, "b.txt");
    await hostGit(repoDir, ["commit", "-m", "rename b"]);

    // Ahead count against a crafted remote-tracking ref.
    await hostGit(repoDir, ["remote", "add", "origin", "https://93.184.216.34/x.git"]);
    await hostGit(repoDir, ["update-ref", "refs/remotes/origin/main", "HEAD~1"]);
    await hostGit(repoDir, ["branch", "--set-upstream-to=origin/main"]);
    const tracking = await git({ action: "status", path: "repo" });
    assert.equal(tracking.body.upstream, "origin/main");
    assert.equal(tracking.body.ahead, 1);
    assert.equal(tracking.body.behind, 0);
    assert.deepEqual(tracking.body.remotes, [
      { name: "origin", url: "https://93.184.216.34/x.git" }
    ]);

    // Push validation: remote/branch/token shapes before any dial.
    const push = (body: Record<string, unknown>) =>
      git({ action: "push", path: "repo", confirm: true, ...body });
    assert.equal((await push({ remote: "-evil" })).status, 400);
    assert.equal((await push({ remote: "a b" })).status, 400);
    assert.equal((await push({ branch: "-evil" })).status, 400);
    assert.equal((await push({ branch: "a..b" })).status, 400);
    assert.equal((await push({ token: "x".repeat(501) })).status, 400);
    assert.equal((await push({ remote: "upstream" })).status, 400);

    // A planted private/ssh/credentialed remote URL is refused and
    // the token is never echoed.
    for (const url of [
      "https://127.0.0.1/x.git",
      "git@github.com:x/y.git",
      "https://user:pass@93.184.216.34/x.git",
      "file:///etc/passwd"
    ]) {
      await hostGit(repoDir, ["remote", "set-url", "origin", url]);
      const result = await push({ token: "tok-secret" });
      assert.equal(result.status, 400, url);
      assert.ok(!result.text.includes("tok-secret"), url);
      assert.ok(!result.text.includes("pass"), url);
    }
    // Status sanitizes a credentialed remote URL for display.
    await hostGit(repoDir, ["remote", "set-url", "origin", "https://user:pass@93.184.216.34/x.git"]);
    const sanitized = await git({ action: "status", path: "repo" });
    assert.equal(sanitized.body.remotes[0].url, "https://93.184.216.34/x.git");
  } finally {
    await h.close();
  }

  // Missing git binary: clean 400 with the spawn error, not a 500.
  const noGit = await wsHarness({ BLUD_GIT_PATH: "/nonexistent/blud-git" });
  try {
    await ws(noGit, "POST", "/v1/workspace/mkdir", { body: { path: "repo" } });
    const result = await ws(noGit, "POST", "/v1/workspace/git", {
      body: { action: "init", path: "repo" }
    });
    assert.equal(result.status, 400);
    assert.match(result.body.error, /git init failed/);
  } finally {
    await noGit.close();
  }
});

/* ----------------------------- accounts ---------------------------- */

async function accountsFixture(): Promise<{
  accounts: Accounts;
  dbPath: string;
  sql: (query: string, ...params: unknown[]) => void;
  cleanup(): Promise<void>;
}> {
  const root = await mkdtemp(join(tmpdir(), "blud-cov-accounts-"));
  const dbPath = join(root, "accounts.db");
  const accounts = new Accounts(dbPath);
  return {
    accounts,
    dbPath,
    sql(query, ...params) {
      const db = new DatabaseSync(dbPath);
      try {
        db.prepare(query).run(...(params as never[]));
      } finally {
        db.close();
      }
    },
    cleanup: () => rm(root, { recursive: true, force: true })
  };
}

/** Register + verify, returning the session token and account id. */
async function verifiedAccount(
  accounts: Accounts,
  email: string,
  password = "correct horse battery"
): Promise<{ token: string; id: string }> {
  assert.equal(await accounts.registerAttempt(email, password), "created");
  const started = accounts.startVerification(email);
  assert.ok(started.ok);
  const verified = accounts.verifyCode(email, started.code);
  assert.ok(verified.ok);
  return { token: verified.session.token, id: verified.session.account.id };
}

test("accounts: input validation, duplicate/case, verification expiry and reuse", async () => {
  assert.equal(accountInputProblem("a@b.co", "12345678"), null);
  assert.match(accountInputProblem("nope", "12345678") ?? "", /valid email/);
  assert.match(accountInputProblem("a@b", "12345678") ?? "", /valid email/);
  assert.match(accountInputProblem("a b@c.d", "12345678") ?? "", /valid email/);
  assert.match(accountInputProblem("a@b.co", "short") ?? "", /at least 8/);

  const fx = await accountsFixture();
  try {
    const { accounts } = fx;
    const created = await accounts.register("User@Example.com", "correct horse battery");
    assert.ok(created);
    assert.equal(await accounts.register("user@example.com", "correct horse battery"), null);
    assert.equal(await accounts.register("USER@EXAMPLE.COM", "correct horse battery"), null);
    assert.equal(accounts.count(), 1);

    // Verification: unknown, cooldown, wrong code, expiry, reuse.
    assert.deepEqual(accounts.startVerification("ghost@example.com"), {
      ok: false,
      reason: "unknown"
    });
    assert.deepEqual(accounts.verifyCode("ghost@example.com", "123456"), {
      ok: false,
      reason: "unknown"
    });
    // NOTE: the code hash binds the exact email string passed here,
    // while verifyCode binds the stored row email; a case mismatch
    // (register "User@...", start with "user@...") makes the code
    // unverifiable. Flagged in the handoff; use the stored case.
    const started = accounts.startVerification("User@Example.com");
    assert.ok(started.ok);
    assert.match(started.code, /^\d{6}$/);
    assert.deepEqual(accounts.startVerification("user@example.com"), {
      ok: false,
      reason: "cooldown"
    });
    const wrong = started.code === "000000" ? "000001" : "000000";
    assert.deepEqual(accounts.verifyCode("user@example.com", wrong), {
      ok: false,
      reason: "invalid"
    });
    // Login before verification reports unverified, not invalid.
    assert.deepEqual(await accounts.login("user@example.com", "correct horse battery"), {
      ok: false,
      reason: "unverified"
    });
    // Expired code is invalid even when correct.
    fx.sql(
      "UPDATE accounts SET verify_expires_at = ? WHERE email = ?",
      new Date(Date.now() - 1000).toISOString(),
      "User@Example.com"
    );
    assert.deepEqual(accounts.verifyCode("user@example.com", started.code), {
      ok: false,
      reason: "invalid"
    });
    // Fresh code after cooldown window (backdate the send stamp).
    fx.sql(
      "UPDATE accounts SET verify_sent_at = ? WHERE email = ?",
      new Date(Date.now() - 61_000).toISOString(),
      "User@Example.com"
    );
    const restarted = accounts.startVerification("User@Example.com");
    assert.ok(restarted.ok);
    const verified = accounts.verifyCode("user@example.com", restarted.code);
    assert.ok(verified.ok);
    // The same code cannot be replayed; verification is one-shot.
    assert.deepEqual(accounts.verifyCode("user@example.com", restarted.code), {
      ok: false,
      reason: "invalid"
    });
    assert.deepEqual(accounts.startVerification("user@example.com"), {
      ok: false,
      reason: "verified"
    });
    // Pre-verification password was invalidated by design.
    assert.deepEqual(await accounts.login("user@example.com", "correct horse battery"), {
      ok: false,
      reason: "invalid"
    });
    assert.deepEqual(await accounts.login("ghost@example.com", "whatever123"), {
      ok: false,
      reason: "invalid"
    });
  } finally {
    await fx.cleanup();
  }
});

test("accounts: session expiry/revocation, logout edges, session list scoping", async () => {
  const fx = await accountsFixture();
  try {
    const { accounts } = fx;
    const a = await verifiedAccount(accounts, "a@example.com");
    const b = await verifiedAccount(accounts, "b@example.com");
    assert.equal(accounts.authenticate(a.token)?.id, a.id);
    assert.equal(accounts.authenticate(""), null);
    assert.equal(accounts.authenticate("f".repeat(64)), null);
    accounts.logout("");
    accounts.logout("f".repeat(64));

    // Expired and revoked sessions do not authenticate; a session for
    // an unverified account does not either.
    const sha = (value: string) => createHash("sha256").update(value).digest("hex");
    const insertSession = (token: string, accountId: string, expiresAt: string, revokedAt: string | null) =>
      fx.sql(
        "INSERT INTO sessions (token_hash, account_id, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?)",
        sha(token),
        accountId,
        new Date().toISOString(),
        expiresAt,
        revokedAt
      );
    insertSession("expired-token", a.id, new Date(Date.now() - 1000).toISOString(), null);
    assert.equal(accounts.authenticate("expired-token"), null);
    insertSession(
      "revoked-token",
      a.id,
      new Date(Date.now() + 60_000).toISOString(),
      new Date().toISOString()
    );
    assert.equal(accounts.authenticate("revoked-token"), null);
    const unverified = (await accounts.register("pending@example.com", "correct horse battery"))!;
    insertSession("pending-token", unverified.id, new Date(Date.now() + 60_000).toISOString(), null);
    assert.equal(accounts.authenticate("pending-token"), null);

    // Session list: expired/revoked hidden, current flagged, ids are
    // hash prefixes that cannot be used as tokens.
    const sessions = accounts.listSessions(a.id, a.token);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]?.current, true);
    assert.equal(accounts.authenticate(sessions[0]!.id), null);
    assert.deepEqual(accounts.listSessions("missing", ""), []);

    // Revoking by short id is scoped to the owning account.
    assert.equal(accounts.revokeSession(b.id, sessions[0]!.id), false);
    assert.equal(accounts.revokeSession(a.id, "000000000000"), false);
    assert.ok(accounts.authenticate(a.token));
    assert.equal(accounts.revokeSession(a.id, sessions[0]!.id), true);
    assert.equal(accounts.authenticate(a.token), null);
    assert.equal(accounts.revokeSession(a.id, sessions[0]!.id), false, "already revoked");

    // Logout is idempotent; revoke-all can spare the current session.
    const reset = accounts.startPasswordReset("a@example.com");
    assert.ok(reset);
    assert.ok(await accounts.resetPassword("a@example.com", reset, "brand new password"));
    const login1 = await accounts.login("a@example.com", "brand new password");
    const login2 = await accounts.login("a@example.com", "brand new password");
    assert.ok(login1.ok && login2.ok);
    accounts.revokeAllSessions(a.id, login1.session.token);
    assert.ok(accounts.authenticate(login1.session.token));
    assert.equal(accounts.authenticate(login2.session.token), null);
    accounts.logout(login1.session.token);
    accounts.logout(login1.session.token);
    assert.equal(accounts.authenticate(login1.session.token), null);
  } finally {
    await fx.cleanup();
  }
});

test("accounts: password reset expiry/reuse/cooldown and change-password edges", async () => {
  const fx = await accountsFixture();
  try {
    const { accounts } = fx;
    const a = await verifiedAccount(accounts, "reset@example.com");

    assert.equal(accounts.startPasswordReset("ghost@example.com"), null);
    assert.equal(await accounts.resetPassword("ghost@example.com", "123456", "new password 1"), false);
    const code = accounts.startPasswordReset("reset@example.com");
    assert.ok(code);
    assert.equal(accounts.startPasswordReset("reset@example.com"), null, "cooldown");
    const wrong = code === "000000" ? "000001" : "000000";
    assert.equal(await accounts.resetPassword("reset@example.com", wrong, "new password 1"), false);
    // Expired reset code fails even when correct.
    fx.sql(
      "UPDATE accounts SET reset_expires_at = ? WHERE id = ?",
      new Date(Date.now() - 1000).toISOString(),
      a.id
    );
    assert.equal(await accounts.resetPassword("reset@example.com", code, "new password 1"), false);
    // Backdate the send stamp to clear the cooldown, then succeed.
    fx.sql(
      "UPDATE accounts SET reset_sent_at = ? WHERE id = ?",
      new Date(Date.now() - 61_000).toISOString(),
      a.id
    );
    const fresh = accounts.startPasswordReset("reset@example.com");
    assert.ok(fresh);
    assert.ok(await accounts.resetPassword("reset@example.com", fresh, "new password 1"));
    // Reuse of the consumed code fails; old sessions are revoked.
    assert.equal(await accounts.resetPassword("reset@example.com", fresh, "another password"), false);
    assert.equal(accounts.authenticate(a.token), null);
    assert.ok((await accounts.login("reset@example.com", "new password 1")).ok);

    // Change password: wrong current, unknown account, google-only.
    assert.equal(await accounts.changePassword(a.id, "wrong password", "x".repeat(9), ""), false);
    assert.equal(await accounts.changePassword("missing", "whatever", "x".repeat(9), ""), false);
    assert.equal(await accounts.checkPassword("missing", "whatever"), false);
    const google = accounts.signInWithGoogle("google@example.com", "sub-1");
    assert.ok(google);
    assert.equal(
      await accounts.changePassword(google.account.id, "anything", "new password 2", google.token),
      false
    );
    assert.equal(await accounts.checkPassword(google.account.id, "anything"), false);
    assert.deepEqual(await accounts.login("google@example.com", "anything"), {
      ok: false,
      reason: "invalid"
    });
  } finally {
    await fx.cleanup();
  }
});

test("accounts: google identity binding, details, sharing, deletion, migration", async () => {
  const fx = await accountsFixture();
  try {
    const { accounts } = fx;
    // Same sub with a changed email resolves to the same account.
    const first = accounts.signInWithGoogle("First@Example.com", "sub-9");
    assert.ok(first);
    assert.equal(first.account.email, "first@example.com");
    const renamed = accounts.signInWithGoogle("renamed@example.com", "sub-9");
    assert.equal(renamed?.account.id, first.account.id);
    assert.equal(renamed?.account.email, "first@example.com");
    // A different sub for a bound email is refused.
    assert.equal(accounts.signInWithGoogle("first@example.com", "sub-other"), null);
    // Empty sub is treated as unbound.
    const unbound = accounts.signInWithGoogle("first@example.com", "");
    assert.equal(unbound?.account.id, first.account.id);

    // checkGoogleIdentity matrix.
    const id = first.account.id;
    assert.equal(accounts.checkGoogleIdentity(id, "first@example.com", "sub-9"), true);
    assert.equal(accounts.checkGoogleIdentity(id, "FIRST@example.com", "sub-9"), true);
    assert.equal(accounts.checkGoogleIdentity(id, "first@example.com", "sub-x"), false);
    assert.equal(accounts.checkGoogleIdentity(id, "first@example.com", ""), false);
    assert.equal(accounts.checkGoogleIdentity(id, "other@example.com", "sub-9"), false);
    assert.equal(accounts.checkGoogleIdentity("missing", "first@example.com", "sub-9"), false);
    const plain = await verifiedAccount(accounts, "plain@example.com");
    assert.equal(accounts.checkGoogleIdentity(plain.id, "plain@example.com", "any-sub"), true);

    // Details + sharing defaults and toggles.
    assert.equal(accounts.details("missing"), null);
    const details = accounts.details(id)!;
    assert.equal(details.hasPassword, false);
    assert.equal(details.googleLinked, true);
    assert.equal(details.sharing, false);
    assert.equal(details.sharingNoticeRequired, false);
    assert.equal(accounts.sharingEnabled(id), false);
    accounts.setSharing(id, true);
    assert.equal(accounts.sharingEnabled(id), true);
    assert.equal(accounts.sharingNoticeRequired(id), false, "choosing counts as seen");
    accounts.markSharingNoticeSeen(id);
    accounts.setSharing("missing", true);
    assert.equal(accounts.sharingEnabled("missing"), false);

    // Deletion removes sessions too and reports honestly.
    assert.equal(accounts.deleteAccount("missing"), false);
    assert.equal(accounts.deleteAccount(id), true);
    assert.equal(accounts.authenticate(first.token), null);
    assert.equal(accounts.details(id), null);
    assert.equal(accounts.deleteAccount(id), false);
  } finally {
    await fx.cleanup();
  }

  // Legacy database: pre-verification schema migrates in place;
  // existing accounts are trusted (verified), sharing starts off,
  // and a sharing-on row without a notice column needs the notice.
  const root = await mkdtemp(join(tmpdir(), "blud-cov-legacy-"));
  try {
    const legacyPath = join(root, "accounts.db");
    const legacy = new DatabaseSync(legacyPath);
    legacy.exec(
      "CREATE TABLE accounts (id TEXT PRIMARY KEY, email TEXT UNIQUE COLLATE NOCASE NOT NULL, " +
        "password_hash TEXT NOT NULL, created_at TEXT NOT NULL, sharing INTEGER NOT NULL DEFAULT 1)"
    );
    legacy
      .prepare("INSERT INTO accounts (id, email, password_hash, created_at, sharing) VALUES (?, ?, ?, ?, ?)")
      .run("legacy-on", "on@example.com", "!none", new Date().toISOString(), 1);
    legacy
      .prepare("INSERT INTO accounts (id, email, password_hash, created_at, sharing) VALUES (?, ?, ?, ?, ?)")
      .run("legacy-off", "off@example.com", "!none", new Date().toISOString(), 0);
    legacy.close();

    const migrated = new Accounts(legacyPath);
    assert.equal(migrated.count(), 2);
    assert.equal(migrated.details("legacy-on")?.sharing, true);
    assert.equal(migrated.sharingNoticeRequired("legacy-on"), true);
    assert.equal(migrated.sharingNoticeRequired("legacy-off"), false);
    // Migrated accounts are verified: google sign-in keeps the row.
    const session = migrated.signInWithGoogle("on@example.com", "sub-legacy");
    assert.equal(session?.account.id, "legacy-on");
    // Reopening a migrated database is a no-op.
    const reopened = new Accounts(legacyPath);
    assert.equal(reopened.count(), 2);
    assert.equal(reopened.sharingNoticeRequired("legacy-on"), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/* ------------------------------ backup ----------------------------- */

const BACKUP_KEY = Buffer.alloc(32, 7);
const BACKUP_ENV = {
  BLUD_BACKUP_GITHUB_REPO: "owner/example-backups",
  BLUD_BACKUP_GITHUB_TOKEN: "github_pat_test",
  BLUD_BACKUP_KEY: BACKUP_KEY.toString("base64")
};

function makeDbFile(path: string, value: string): void {
  const db = new DatabaseSync(path);
  db.exec("create table t (v text)");
  db.prepare("insert into t values (?)").run(value);
  db.close();
}

async function sqliteBytes(dir: string, name = "blud.db", value = "state"): Promise<Buffer> {
  const path = join(dir, name);
  makeDbFile(path, value);
  return readFile(path);
}

/** Hand-craft a bundle with an arbitrary manifest (corruption cases). */
function craftBundle(manifest: unknown, payloads: Buffer[] = []): Buffer {
  const manifestJson = Buffer.from(
    typeof manifest === "string" ? manifest : JSON.stringify(manifest),
    "utf8"
  );
  const length = Buffer.alloc(4);
  length.writeUInt32BE(manifestJson.length);
  return Buffer.concat([Buffer.from("BLUDDB1\n", "latin1"), length, manifestJson, ...payloads]);
}

test("backup config: path/repo validation and numeric clamping", () => {
  const bad: [Record<string, string>, RegExp][] = [
    [{ BLUD_BACKUP_PATH: "/abs/snap.enc" }, /repo-relative/],
    [{ BLUD_BACKUP_PATH: "a/../snap.enc" }, /repo-relative/],
    [{ BLUD_BACKUP_GITHUB_REPO: "a/b/c" }, /owner\/repo/],
    [{ BLUD_BACKUP_GITHUB_REPO: "a b/c" }, /owner\/repo/],
    [{ BLUD_BACKUP_GITHUB_REPO: "/repo" }, /owner\/repo/],
    [{ BLUD_BACKUP_KEY: Buffer.alloc(16).toString("base64") }, /32 bytes/]
  ];
  for (const [override, pattern] of bad) {
    const config = parseBackupConfig({ ...BACKUP_ENV, ...override });
    assert.equal(config.enabled, false, JSON.stringify(override));
    assert.match(config.disabledReason ?? "", pattern);
  }
  const nested = parseBackupConfig({ ...BACKUP_ENV, BLUD_BACKUP_PATH: "snapshots/daily.enc" });
  assert.equal(nested.enabled, true);
  assert.equal(nested.path, "snapshots/daily.enc");

  // Garbage numbers fall back; min-interval never exceeds interval;
  // files cap allows an explicit 0 (disabled) but not negatives.
  const clamped = parseBackupConfig({
    ...BACKUP_ENV,
    BLUD_BACKUP_INTERVAL_MS: "1000",
    BLUD_BACKUP_MIN_INTERVAL_MS: "999999",
    BLUD_BACKUP_FILES_MAX_BYTES: "0",
    BLUD_BACKUP_FILE_MAX_BYTES: "-3"
  });
  assert.equal(clamped.intervalMs, 1000);
  assert.equal(clamped.minIntervalMs, 1000);
  assert.equal(clamped.filesMaxBytes, 0);
  assert.equal(clamped.fileMaxBytes, 16 * 1024 * 1024);
  const garbage = parseBackupConfig({
    ...BACKUP_ENV,
    BLUD_BACKUP_INTERVAL_MS: "soon",
    BLUD_BACKUP_FILES_MAX_BYTES: "-1"
  });
  assert.equal(garbage.intervalMs, 1_800_000);
  assert.equal(garbage.filesMaxBytes, 48 * 1024 * 1024);
});

test("backup crypto/bundle: corruption variants are all rejected", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-cov-backup-"));
  try {
    const dbBytes = await sqliteBytes(dir);
    const blob = encryptSnapshot(Buffer.from("payload"), BACKUP_KEY);
    // Bad version byte, truncated blob, tampered header (AAD).
    const badVersion = Buffer.from(blob);
    badVersion[8] = 99;
    assert.throws(() => decryptSnapshot(badVersion, BACKUP_KEY), /version 99/);
    assert.throws(() => decryptSnapshot(blob.subarray(0, 20), BACKUP_KEY), /bad magic/);
    const badHeader = Buffer.from(blob);
    badHeader[10] ^= 0xff;
    assert.throws(() => decryptSnapshot(badHeader, BACKUP_KEY));

    const good = packBundle([{ name: "blud.db", data: dbBytes }], "t", [
      { path: "notes/a.txt", data: Buffer.from("hello"), mtimeMs: 123 }
    ]);
    assert.equal(unpackBundle(good).workspaceFiles.get("notes/a.txt")?.mtimeMs, 123);
    // Flipped payload byte -> checksum mismatch (db and workspace).
    const flippedDb = Buffer.from(good);
    flippedDb[flippedDb.length - 10] ^= 0xff;
    assert.throws(() => unpackBundle(flippedDb), /checksum mismatch/);
    const flippedWs = Buffer.from(good);
    flippedWs[flippedWs.length - 1] ^= 0xff;
    assert.throws(() => unpackBundle(flippedWs), /checksum mismatch for notes\/a\.txt/);
    // Truncation at each layer.
    assert.throws(() => unpackBundle(good.subarray(0, 8)), /bad magic/);
    assert.throws(() => unpackBundle(good.subarray(0, good.length - 3)), /truncated/);
    assert.throws(() => unpackBundle(Buffer.from("XXXXXXX\n....")), /bad magic/);
    // Manifest-level corruption.
    assert.throws(() => unpackBundle(craftBundle("{not json")), SyntaxError);
    assert.throws(() => unpackBundle(craftBundle({ files: "nope" })), /malformed/);
    assert.throws(
      () =>
        unpackBundle(
          craftBundle({
            files: Array.from({ length: 65 }, (_, i) => ({
              name: "db" + i + ".db",
              size: 0,
              sha256: "x"
            }))
          })
        ),
      /malformed/
    );
    assert.throws(
      () =>
        unpackBundle(
          craftBundle({
            files: [{ name: "notes.txt", size: 0, sha256: createHash("sha256").update("").digest("hex") }]
          })
        ),
      /unexpected member/
    );
    assert.throws(
      () =>
        unpackBundle(
          craftBundle({
            files: [],
            workspaceFiles: "nope"
          })
        ),
      /workspace manifest is malformed/
    );
    assert.throws(
      () =>
        unpackBundle(
          craftBundle({
            files: [],
            workspaceFiles: [
              { path: "a.txt", size: 1, sha256: createHash("sha256").update("x").digest("hex") },
              { path: "a.txt", size: 1, sha256: createHash("sha256").update("x").digest("hex") }
            ]
          }, [Buffer.from("xx")])
        ),
      /duplicate workspace path/
    );

    // Workspace path safety table.
    for (const safe of ["a.txt", "accounts/x/uploads/photo.png", "a/b-c_d.e"]) {
      assert.equal(isSafeWorkspacePath(safe), true, safe);
    }
    for (const unsafe of [
      "",
      "/abs.txt",
      "C:/abs.txt",
      "a//b.txt",
      "a/./b.txt",
      "a/../b.txt",
      "node_modules/x.js",
      "a/.git/config",
      "data/blud.db",
      ".tmp/x",
      "a\0b",
      "x".repeat(256),
      Array.from({ length: 20 }, () => "y".repeat(60)).join("/")
    ]) {
      assert.equal(isSafeWorkspacePath(unsafe), false, unsafe.slice(0, 30));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

interface FakeGithubState {
  blob?: Buffer;
  sha?: string;
  puts: number;
  gets: number;
  urls: string[];
}

/** Programmable GitHub Contents stand-in; handler can override replies. */
function fakeGithub2(
  handler?: (state: FakeGithubState, method: string, raw: boolean) => Response | undefined
): { state: FakeGithubState; fetchFn: typeof fetch } {
  const state: FakeGithubState = { puts: 0, gets: 0, urls: [] };
  let version = 0;
  const fetchFn = (async (url: string, init: any = {}) => {
    const method = init.method ?? "GET";
    const raw = String(init.headers?.accept ?? "").includes("raw");
    state.urls.push(method + " " + String(url));
    const override = handler?.(state, method, raw);
    if (override) return override;
    if (method === "PUT") {
      state.puts += 1;
      const body = JSON.parse(init.body);
      state.blob = Buffer.from(body.content, "base64");
      state.sha = "sha-" + ++version;
      return Response.json({ content: { sha: state.sha } });
    }
    state.gets += 1;
    if (!state.blob) return new Response("not found", { status: 404 });
    if (raw) return new Response(new Uint8Array(state.blob), { status: 200 });
    return Response.json({ sha: state.sha });
  }) as typeof fetch;
  return { state, fetchFn };
}

function backupFor(
  dir: string,
  fetchFn: typeof fetch,
  options: {
    env?: Record<string, string>;
    now?: () => number;
    workspaceDir?: string;
    logs?: string[];
    files?: { name: string; path: string }[];
  } = {}
): GithubBackup {
  return new GithubBackup({
    config: parseBackupConfig({ ...BACKUP_ENV, ...(options.env ?? {}) }),
    files: options.files ?? [{ name: "blud.db", path: join(dir, "blud.db") }],
    log: (message) => options.logs?.push(message),
    fetchFn,
    env: {},
    ...(options.now ? { now: options.now } : {}),
    ...(options.workspaceDir ? { workspaceDir: options.workspaceDir } : {})
  });
}

test("backup snapshot: failure records error, retry after throttle, 409 retry-once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-cov-backup-"));
  try {
    makeDbFile(join(dir, "blud.db"), "state");
    let clock = 1_000_000;
    let failPuts = true;
    const github = fakeGithub2((_state, method) => {
      if (method === "PUT" && failPuts) return new Response("boom", { status: 500 });
      return undefined;
    });
    const logs: string[] = [];
    const backup = backupFor(dir, github.fetchFn, { now: () => clock, logs });

    assert.match(backup.status().detail, /first snapshot pending/);
    assert.equal(await backup.snapshotNow(), false);
    assert.equal(backup.status().ok, false);
    assert.match(backup.status().lastError ?? "", /PUT answered 500/);
    assert.ok(logs.some((line) => line.includes("snapshot failed")));
    // No success yet, so the min-interval throttle is measured from
    // process start, not from the failure: an immediate unforced
    // retry is allowed once the interval since boot has passed, and
    // success clears the error.
    failPuts = false;
    clock += 301_000;
    assert.equal(await backup.snapshotNow(), true);
    assert.equal(backup.status().ok, true);
    assert.equal(backup.status().lastError, undefined);
    assert.ok(backup.status().lastBackupAt);
    // Now throttled from the success.
    assert.equal(await backup.snapshotNow(), false);
    clock += 301_000;
    assert.equal(await backup.snapshotNow(), true);

    // 409 on PUT (sha moved under us): re-read sha, retry exactly once.
    let conflicts = 1;
    const conflictGithub = fakeGithub2((state, method) => {
      if (method === "PUT" && conflicts > 0) {
        conflicts -= 1;
        state.puts += 1;
        return new Response("conflict", { status: 409 });
      }
      return undefined;
    });
    const conflictBackup = backupFor(dir, conflictGithub.fetchFn, { now: () => clock });
    assert.equal(await conflictBackup.snapshotNow(true), true);
    assert.equal(conflictGithub.state.puts, 2);
    // Persistent 409: one retry, then failure is recorded.
    const alwaysConflict = fakeGithub2((state, method) => {
      if (method === "PUT") {
        state.puts += 1;
        return new Response("conflict", { status: 422 });
      }
      return undefined;
    });
    const doomed = backupFor(dir, alwaysConflict.fetchFn, { now: () => clock });
    assert.equal(await doomed.snapshotNow(true), false);
    assert.equal(alwaysConflict.state.puts, 2, "exactly one retry");
    assert.match(doomed.status().lastError ?? "", /PUT answered 422/);

    // Metadata GET failure also fails the snapshot cleanly.
    const getFails = fakeGithub2((_state, method) =>
      method === "GET" ? new Response("no", { status: 403 }) : undefined
    );
    const getBackup = backupFor(dir, getFails.fetchFn, { now: () => clock });
    assert.equal(await getBackup.snapshotNow(true), false);
    assert.match(getBackup.status().lastError ?? "", /GET answered 403/);
    assert.equal(getFails.state.puts, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("backup snapshot: coalescing, missing/corrupt DBs, start/stop, path encoding", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-cov-backup-"));
  try {
    makeDbFile(join(dir, "blud.db"), "state");

    // Concurrent snapshotNow calls share one upload.
    let releasePut: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    let putCount = 0;
    const gatedFetch = (async (_url: string, init: any = {}) => {
      if ((init.method ?? "GET") === "PUT") {
        putCount += 1;
        await gate;
        return Response.json({ content: { sha: "sha-1" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    const coalescing = backupFor(dir, gatedFetch);
    const first = coalescing.snapshotNow(true);
    const second = coalescing.snapshotNow(true);
    // Let the first call reach the PUT before releasing it.
    assert.ok(await until(async () => putCount === 1));
    releasePut!();
    assert.equal(await first, true);
    assert.equal(await second, true);
    assert.equal(putCount, 1);

    // No database files at all: no upload, no error.
    const emptyDir = await mkdtemp(join(tmpdir(), "blud-cov-backup-empty-"));
    try {
      const github = fakeGithub2();
      const empty = backupFor(emptyDir, github.fetchFn);
      assert.equal(await empty.snapshotNow(true), false);
      assert.equal(github.state.puts, 0);
      assert.equal(empty.status().lastError, undefined);
    } finally {
      await rm(emptyDir, { recursive: true, force: true });
    }

    // A corrupt (non-SQLite) database file fails the snapshot but
    // never throws.
    await writeFile(join(dir, "blud.db"), "this is not sqlite at all, honestly");
    const github = fakeGithub2();
    const corrupt = backupFor(dir, github.fetchFn);
    assert.equal(await corrupt.snapshotNow(true), false);
    assert.ok(corrupt.status().lastError);
    assert.equal(github.state.puts, 0);
    makeDbFile(join(dir, "blud2.db"), "state");

    // start() is idempotent and stop() clears timers; disabled
    // backup never starts. Custom path is URL-encoded per segment.
    const logs: string[] = [];
    const starter = backupFor(dir, github.fetchFn, {
      env: { BLUD_BACKUP_PATH: "snap shots/daily.enc" },
      logs,
      files: [{ name: "blud.db", path: join(dir, "blud2.db") }]
    });
    starter.start();
    starter.start();
    assert.equal(logs.filter((line) => line.includes("backup: enabled")).length, 1);
    starter.stop();
    starter.stop();
    assert.equal(await starter.snapshotNow(true), true);
    assert.ok(
      github.state.urls.some((url) => url.includes("/contents/snap%20shots/daily.enc")),
      github.state.urls.join("\n")
    );

    const disabledLogs: string[] = [];
    const disabled = new GithubBackup({
      config: parseBackupConfig({}),
      files: [{ name: "blud.db", path: join(dir, "blud2.db") }],
      log: (message) => disabledLogs.push(message),
      fetchFn: github.fetchFn,
      env: {}
    });
    disabled.start();
    assert.deepEqual(disabledLogs, []);
    assert.match(disabled.status().detail, /disabled \(not configured\)/);
    await disabled.restoreIfEmpty();
    await disabled.restoreIfEmpty();
    assert.equal(disabledLogs.length, 1, "disabled reason logged once");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("backup restore: corruption blocks, missing-member rules, workspace-only failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-cov-restore-"));
  try {
    const dbBytes = await sqliteBytes(dir, "seed.db", "seeded");

    // Garbage remote blob: blocked, error recorded, nothing written.
    {
      const github = fakeGithub2();
      github.state.blob = Buffer.from("total garbage, not a snapshot");
      github.state.sha = "sha-x";
      const backup = backupFor(dir, github.fetchFn);
      await backup.restoreIfEmpty();
      assert.equal(backup.status().blocked, true);
      assert.match(backup.status().detail, /blocked/);
      assert.equal(await stat(join(dir, "blud.db")).catch(() => undefined), undefined);
    }
    // Metadata GET 500 and raw GET 500 both block (snapshot may exist).
    // Each scenario is a fresh boot: clear the persisted
    // restore-blocked marker the previous scenario wrote.
    for (const failRaw of [false, true]) {
      await rm(join(dir, ".blud-restore-blocked.json"), { force: true });
      const github = fakeGithub2((_state, method, raw) => {
        if (method === "GET" && raw === failRaw) return new Response("no", { status: 500 });
        return undefined;
      });
      github.state.blob = encryptSnapshot(
        packBundle([{ name: "blud.db", data: dbBytes }], "t"),
        BACKUP_KEY
      );
      github.state.sha = "sha-x";
      const backup = backupFor(dir, github.fetchFn);
      await backup.restoreIfEmpty();
      assert.equal(backup.status().blocked, true, "failRaw=" + failRaw);
    }
    // Snapshot that should contain blud.db but does not: blocked.
    {
      await rm(join(dir, ".blud-restore-blocked.json"), { force: true });
      const github = fakeGithub2();
      github.state.blob = encryptSnapshot(packBundle([], "t", [], []), BACKUP_KEY);
      github.state.sha = "sha-x";
      const backup = backupFor(dir, github.fetchFn);
      await backup.restoreIfEmpty();
      assert.equal(backup.status().blocked, true);
      assert.match(backup.status().lastError ?? "", /missing blud\.db/);
    }
    // absentFiles explains the gap: clean fresh start, not blocked.
    {
      await rm(join(dir, ".blud-restore-blocked.json"), { force: true });
      const github = fakeGithub2();
      github.state.blob = encryptSnapshot(packBundle([], "t", [], ["blud.db"]), BACKUP_KEY);
      github.state.sha = "sha-x";
      const backup = backupFor(dir, github.fetchFn);
      await backup.restoreIfEmpty();
      assert.equal(backup.status().blocked, false);
      assert.ok(backup.status().lastRestoreAt);
    }
    // Legacy bundle (no absentFiles field): missing DB is tolerated.
    {
      await rm(join(dir, ".blud-restore-blocked.json"), { force: true });
      const github = fakeGithub2();
      const manifest = {
        createdAt: "t",
        files: [
          {
            name: "accounts.db",
            size: dbBytes.length,
            sha256: createHash("sha256").update(dbBytes).digest("hex")
          }
        ]
      };
      github.state.blob = encryptSnapshot(craftBundle(manifest, [dbBytes]), BACKUP_KEY);
      github.state.sha = "sha-x";
      const backup = backupFor(dir, github.fetchFn, {
        files: [
          { name: "blud.db", path: join(dir, "blud.db") },
          { name: "accounts.db", path: join(dir, "accounts.db") }
        ]
      });
      await backup.restoreIfEmpty();
      assert.equal(backup.status().blocked, false);
      assert.deepEqual(await readFile(join(dir, "accounts.db")), dbBytes);
      await rm(join(dir, "accounts.db"), { force: true });
    }
    // Databases present + workspace configured + corrupt remote:
    // workspace restore fails but snapshots are NOT blocked.
    {
      makeDbFile(join(dir, "blud.db"), "local");
      const workspaceDir = join(dir, "workspace");
      await mkdir(workspaceDir, { recursive: true });
      const github = fakeGithub2();
      github.state.blob = Buffer.from("garbage");
      github.state.sha = "sha-x";
      const logs: string[] = [];
      const backup = backupFor(dir, github.fetchFn, { workspaceDir, logs });
      await backup.restoreIfEmpty();
      assert.equal(backup.status().blocked, false);
      assert.ok(logs.some((line) => line.includes("snapshots not blocked")));
      assert.equal(await backup.snapshotNow(true), true, "snapshots still flow");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("backup restore: workspace cap, symlink parents, mtime, existing files kept", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-cov-restore-ws-"));
  try {
    const dbBytes = await sqliteBytes(dir, "seed.db");
    const workspaceDir = join(dir, "workspace");
    await mkdir(join(workspaceDir, "keep"), { recursive: true });
    await writeFile(join(workspaceDir, "keep", "existing.txt"), "local version");
    // Planted symlink parent must not redirect a restore outside.
    const outside = join(dir, "outside");
    await mkdir(outside, { recursive: true });
    await symlink(outside, join(workspaceDir, "linked"));

    const mtime = Date.UTC(2026, 0, 2, 3, 4, 5);
    const bundle = packBundle([{ name: "blud.db", data: dbBytes }], "t", [
      { path: "keep/existing.txt", data: Buffer.from("remote version") },
      { path: "linked/evil.txt", data: Buffer.from("evil") },
      { path: "fresh/note.txt", data: Buffer.from("fresh note"), mtimeMs: mtime },
      { path: "fresh/big.txt", data: Buffer.from("x".repeat(64)) }
    ]);
    const github = fakeGithub2();
    github.state.blob = encryptSnapshot(bundle, BACKUP_KEY);
    github.state.sha = "sha-x";
    // Cap admits the small files; big.txt (64B) exceeds what remains.
    const backup = backupFor(dir, github.fetchFn, {
      workspaceDir,
      env: { BLUD_BACKUP_FILES_MAX_BYTES: "40" }
    });
    await backup.restoreIfEmpty();
    assert.equal(backup.status().blocked, false);
    assert.equal(
      await readFile(join(workspaceDir, "keep", "existing.txt"), "utf8"),
      "local version",
      "existing workspace files are never overwritten"
    );
    assert.equal(
      await stat(join(outside, "evil.txt")).catch(() => undefined),
      undefined,
      "symlink parent not followed"
    );
    assert.equal(await readFile(join(workspaceDir, "fresh", "note.txt"), "utf8"), "fresh note");
    const noteStat = await stat(join(workspaceDir, "fresh", "note.txt"));
    assert.ok(Math.abs(noteStat.mtimeMs - mtime) < 2000, "mtime preserved");
    assert.equal(
      await stat(join(workspaceDir, "fresh", "big.txt")).catch(() => undefined),
      undefined,
      "over-cap file skipped"
    );
    assert.equal(backup.status().workspaceFiles, 4);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* ---------------------------- user-data ---------------------------- */

test("user-data uploads: classification and magic-byte verification", () => {
  const kind = (name: string, mime: string) => classifyUpload(name, mime)?.kind ?? null;
  assert.equal(kind("a.png", "image/png"), "image");
  assert.equal(kind("a.jpg", "IMAGE/JPEG; charset=binary"), "image");
  assert.equal(kind("a.webp", "image/webp"), "image");
  assert.equal(kind("a.gif", "image/gif"), "image");
  assert.equal(kind("a.svg", "image/svg+xml"), null, "svg is not an accepted image");
  assert.equal(kind("a.pdf", "application/pdf"), "pdf");
  assert.equal(kind("a.pdf", "application/octet-stream"), "pdf", "extension decides");
  assert.equal(kind("a.txt", "text/plain; charset=utf-8"), "text");
  assert.equal(kind("a.md", ""), "text");
  assert.equal(kind("a.json", "application/json"), "text");
  assert.equal(kind("data.bin", "application/json"), "text");
  assert.equal(kind("a.js", "application/javascript"), "text");
  assert.equal(kind("a.ts", "application/typescript"), "text");
  assert.equal(kind("a.sh", "application/x-sh"), "text");
  assert.equal(kind("a.bin", ""), null);
  assert.equal(kind("a.zip", "application/zip"), null);
  assert.equal(kind("a.exe", "application/octet-stream"), null);
  assert.equal(classifyUpload("a.png", "image/png")?.limit, 4 * 1024 * 1024);
  assert.equal(classifyUpload("a.txt", "text/plain")?.mime, "text/plain");
  assert.equal(classifyUpload("a.md", "")?.mime, "text/plain");

  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
  assert.equal(verifyUploadBytes("image", "image/png", png), true);
  assert.equal(verifyUploadBytes("image", "image/png", Buffer.from("not png!")), false);
  assert.equal(verifyUploadBytes("image", "image/png", Buffer.alloc(0)), false);
  assert.equal(verifyUploadBytes("image", "image/jpeg", Buffer.from([0xff, 0xd8, 0xff])), true);
  assert.equal(verifyUploadBytes("image", "image/jpeg", Buffer.from([0xff, 0xd9])), false);
  assert.equal(verifyUploadBytes("image", "image/gif", Buffer.from("GIF89a")), true);
  assert.equal(verifyUploadBytes("image", "image/gif", Buffer.from("GIF7")), false);
  assert.equal(
    verifyUploadBytes("image", "image/webp", Buffer.from("RIFF\x04\x00\x00\x00WEBP", "latin1")),
    true
  );
  assert.equal(
    verifyUploadBytes("image", "image/webp", Buffer.from("RIFF\x04\x00\x00\x00WAVE", "latin1")),
    false
  );
  assert.equal(verifyUploadBytes("image", "image/tiff", png), false);
  assert.equal(verifyUploadBytes("pdf", "application/pdf", Buffer.from("%PDF-1.7")), true);
  assert.equal(verifyUploadBytes("pdf", "application/pdf", Buffer.from("%PS-Adobe")), false);
  assert.equal(verifyUploadBytes("text", "text/plain", Buffer.from("héllo\n")), true);
  assert.equal(verifyUploadBytes("text", "text/plain", Buffer.alloc(0)), true);
  assert.equal(verifyUploadBytes("text", "text/plain", Buffer.from([0x41, 0x00])), false);
  assert.equal(verifyUploadBytes("text", "text/plain", Buffer.from([0xff, 0x41])), false);
});

test("user-data uploads: filename sanitization", () => {
  assert.equal(sanitizeUploadName("photo.png", ".png"), "photo.png");
  assert.equal(sanitizeUploadName("../../etc/passwd", ".txt"), "passwd");
  assert.equal(sanitizeUploadName("a/b/c.txt", ".txt"), "c.txt");
  assert.equal(sanitizeUploadName("..hidden.txt", ".txt"), "hidden.txt");
  assert.equal(sanitizeUploadName("...", ".txt"), "upload.txt");
  assert.equal(sanitizeUploadName("", ".md"), "upload.md");
  assert.equal(sanitizeUploadName("my file (1).txt", ".txt"), "my file (1).txt");
  assert.equal(sanitizeUploadName('a:b*c?d"e<f>g|h.txt', ".txt"), "a_b_c_d_e_f_g_h.txt");
  assert.equal(sanitizeUploadName("back\\slash.txt", ".txt"), "back_slash.txt");
  assert.equal(sanitizeUploadName("ctrl\u0001\u001f.txt", ".txt"), "ctrl__.txt");
  assert.equal(sanitizeUploadName("x".repeat(300) + ".txt", ".txt").length, 200);
});

function pdfWithStream(stream: string, compress = false): Buffer {
  const data = compress ? deflateSync(Buffer.from(stream, "latin1")) : Buffer.from(stream, "latin1");
  return Buffer.concat([
    Buffer.from(
      "%PDF-1.4\n2 0 obj<</Length " + data.length + (compress ? "/Filter/FlateDecode" : "") + ">>stream\n",
      "latin1"
    ),
    data,
    Buffer.from("\nendstream endobj\n%%EOF", "latin1")
  ]);
}

test("user-data pdf: text extraction operators, escapes, compression, junk", () => {
  assert.equal(extractPdfText(pdfWithStream("BT (hello world) Tj ET")), "hello world");
  assert.equal(extractPdfText(pdfWithStream("BT (hello world) Tj ET", true)), "hello world");
  // TJ array fragments around kerning numbers all survive.
  assert.equal(extractPdfText(pdfWithStream("BT [(hel) 10 (lo)] TJ ET")), "hel lo");
  assert.equal(extractPdfText(pdfWithStream("BT (one) Tj T* (two) Tj ET")), "one \n two");
  assert.equal(extractPdfText(pdfWithStream("BT (one) ' (two) \" ET")), "one two");
  // Escapes: parens, newline, octal.
  assert.equal(extractPdfText(pdfWithStream("BT (a\\(b\\)c) Tj ET")), "a(b)c");
  assert.equal(extractPdfText(pdfWithStream("BT (line1\\nline2) Tj ET")), "line1\nline2");
  assert.equal(extractPdfText(pdfWithStream("BT (\\101\\102) Tj ET")), "AB");
  // Strings that are never shown are not extracted.
  assert.equal(extractPdfText(pdfWithStream("/Title (secret) /Author (me)")), "");
  // No stream / unterminated stream / empty input.
  assert.equal(extractPdfText(Buffer.from("%PDF-1.4 no streams here")), "");
  assert.equal(extractPdfText(Buffer.from("stream\nBT (x) Tj")), "");
  assert.equal(extractPdfText(Buffer.alloc(0)), "");
  // Multiple streams concatenate.
  const two = Buffer.concat([
    pdfWithStream("BT (first) Tj ET"),
    pdfWithStream("BT (second) Tj ET")
  ]);
  assert.equal(extractPdfText(two), "first second");
});

test("user-data export markdown: roles, title fallback, omissions", () => {
  const md = sessionExportMarkdown({
    id: "s1",
    title: "  My Chat  ",
    createdAt: "2026-01-01",
    updatedAt: "2026-01-02",
    messages: [
      { role: "system", content: "secret scaffolding" },
      { role: "user", content: "hi there" },
      { role: "assistant", content: "hello!" },
      { role: "assistant", content: "   " },
      { role: "tool", content: "raw result", name: "exec" },
      { role: "tool", content: "raw2" }
    ]
  });
  assert.match(md, /^# My Chat\n/);
  assert.match(md, /created 2026-01-01 · updated 2026-01-02/);
  assert.match(md, /## You\n\nhi there/);
  assert.match(md, /## blud\n\nhello!/);
  assert.match(md, /_Tool result \(exec\) omitted from export\._/);
  assert.match(md, /_Tool result omitted from export\._/);
  assert.ok(!md.includes("secret scaffolding"));
  assert.ok(!md.includes("raw result"));

  const untitled = sessionExportMarkdown({
    id: "s2",
    createdAt: "c",
    updatedAt: "u",
    messages: []
  });
  assert.match(untitled, /^# blud conversation\n/);
});

test("user-data artifacts: aggregation, skips, symlinks, ordering", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-cov-artifacts-"));
  try {
    assert.deepEqual(await scanArtifacts(root), []);
    assert.deepEqual(await scanArtifacts(join(root, "missing")), []);

    await mkdir(join(root, "documents"), { recursive: true });
    await mkdir(join(root, "apps", "myapp", "src"), { recursive: true });
    await mkdir(join(root, "apps", "emptyapp"), { recursive: true });
    await mkdir(join(root, "apps", "node_modules"), { recursive: true });
    await mkdir(join(root, "charts"), { recursive: true });
    await writeFile(join(root, "documents", "report.md"), "report-body");
    await writeFile(join(root, "documents", ".hidden"), "hidden");
    await writeFile(join(root, "apps", "myapp", "index.html"), "<h1>x</h1>");
    await writeFile(join(root, "apps", "myapp", "src", "app.js"), "console.log(1)");
    await writeFile(join(root, "apps", "node_modules", "dep.js"), "dep");
    await writeFile(join(root, "charts", "sales.svg"), "<svg/>");
    await symlink(join(root, "documents", "report.md"), join(root, "documents", "link.md"));
    await symlink(join(root, "apps", "myapp"), join(root, "apps", "linkapp"));
    // Deterministic ordering: chart newest, then report, then app.
    const old = new Date("2026-01-01T00:00:00Z");
    const mid = new Date("2026-01-02T00:00:00Z");
    const fresh = new Date("2026-01-03T00:00:00Z");
    await utimes(join(root, "apps", "myapp", "index.html"), old, old);
    await utimes(join(root, "apps", "myapp", "src", "app.js"), old, old);
    await utimes(join(root, "apps", "emptyapp"), new Date("2025-01-01T00:00:00Z"), new Date("2025-01-01T00:00:00Z"));
    await utimes(join(root, "documents", "report.md"), mid, mid);
    await utimes(join(root, "charts", "sales.svg"), fresh, fresh);

    const entries = await scanArtifacts(root);
    const paths = entries.map((entry) => entry.path);
    assert.deepEqual(paths, ["charts/sales.svg", "documents/report.md", "apps/myapp", "apps/emptyapp"]);
    const app = entries.find((entry) => entry.path === "apps/myapp")!;
    assert.equal(app.kind, "app");
    assert.equal(app.size, "<h1>x</h1>".length + "console.log(1)".length);
    assert.equal(app.updatedAt, old.toISOString());
    const empty = entries.find((entry) => entry.path === "apps/emptyapp")!;
    assert.equal(empty.size, 0);
    assert.equal(entries[0]?.kind, "chart");
    assert.equal(entries[1]?.kind, "document");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/* ------------------------------ server ----------------------------- */

interface ServerHarness {
  base: string;
  root: string;
  store: FileStore;
  agent: Agent;
  sent: { email: string; code: string }[];
  resetSent: { email: string; code: string }[];
  logs: string[];
  close(): Promise<void>;
}

async function serverHarness(
  extraEnv: Record<string, string> = {},
  deps: { backupStatus?: () => { ok: boolean; detail: string } } = {}
): Promise<ServerHarness> {
  const root = await mkdtemp(join(tmpdir(), "blud-cov-server-"));
  const store = new FileStore(join(root, "store"));
  await store.init();
  const config = {
    ...loadConfig({
      BLUD_API_KEY: "operator-key",
      BLUD_DATA_DIR: root,
      BLUD_WORKSPACE_DIR: join(root, "workspace"),
      BLUD_MODEL_PROVIDER: "echo",
      ...extraEnv
    }),
    dataDir: root,
    workspaceDir: join(root, "workspace")
  };
  const tools = new ToolRegistry();
  const skills = new SkillRegistry([]);
  const agent = new Agent({ config, store, tools, provider: new EchoModel(), skills });
  const sent: { email: string; code: string }[] = [];
  const resetSent: { email: string; code: string }[] = [];
  const logs: string[] = [];
  const consoleDir = join(root, "console");
  await mkdir(consoleDir, { recursive: true });
  await writeFile(join(consoleDir, "index.html"), "<h1>console</h1>");
  await writeFile(join(consoleDir, "app.js"), "console.log('app')");
  const server = createRuntimeServer({
    config,
    store,
    agent,
    tools,
    skills,
    channels: new ChannelRegistry(store),
    adapters: buildAdapters({}),
    scheduler: new Scheduler(),
    consoleDir,
    log: (message) => logs.push(message),
    sendVerificationCode: async (email, code) => {
      sent.push({ email, code });
    },
    sendPasswordResetCode: async (email, code) => {
      resetSent.push({ email, code });
    },
    ...(deps.backupStatus ? { backupStatus: deps.backupStatus } : {})
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    base: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
    root,
    store,
    agent,
    sent,
    resetSent,
    logs,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await store.close();
      await rm(root, { recursive: true, force: true });
    }
  };
}

const bearer = (token: string) => ({ authorization: "Bearer " + token });
const jsonHeaders = (token: string) => ({ ...bearer(token), "content-type": "application/json" });

async function signUp(h: ServerHarness, email: string): Promise<{ token: string; id: string }> {
  const register = await fetch(h.base + "/v1/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: "correct horse battery" })
  });
  assert.equal(register.status, 202);
  await register.text();
  const code = h.sent.at(-1)?.code ?? "";
  const verify = await fetch(h.base + "/v1/auth/verify", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, code })
  });
  assert.equal(verify.status, 200);
  const body = (await verify.json()) as { token: string; account: { id: string } };
  return { token: body.token, id: body.account.id };
}

test("server errors: unknown routes, wrong methods, operator-only gates, static", async () => {
  const h = await serverHarness();
  try {
    const account = await signUp(h, "routes@example.com");
    const status = async (
      method: string,
      path: string,
      headers: Record<string, string> = {}
    ): Promise<number> => {
      const response = await fetch(h.base + path, { method, headers });
      await response.text();
      return response.status;
    };

    // Unknown routes: anonymous is stopped at the gate, principals 404.
    assert.equal(await status("GET", "/v1/nope"), 401);
    assert.equal(await status("GET", "/v1/nope", bearer("operator-key")), 404);
    assert.equal(await status("GET", "/v1/nope", bearer(account.token)), 404);
    assert.equal(await status("GET", "/nope.js"), 404);
    assert.equal(await status("POST", "/nope"), 404);
    assert.equal(await status("GET", "/v1"), 404);

    // Wrong method on a known path is a 404 (no 405 surface), and
    // anonymous callers still get 401 rather than route hints.
    assert.equal(await status("GET", "/v1/auth/login"), 401);
    assert.equal(await status("GET", "/v1/auth/login", bearer("operator-key")), 404);
    assert.equal(await status("DELETE", "/v1/auth/register", bearer("operator-key")), 404);
    assert.equal(await status("PUT", "/v1/jobs", bearer("operator-key")), 404);
    assert.equal(await status("POST", "/v1/skills", bearer("operator-key")), 404);
    assert.equal(await status("DELETE", "/v1/workspace/tree", bearer(account.token)), 404);
    assert.equal(await status("GET", "/v1/workspace/terminal", bearer(account.token)), 404);
    assert.equal(await status("PATCH", "/v1/workspace/env", bearer(account.token)), 404);
    assert.equal(await status("GET", "/v1/workspace/bogus", bearer(account.token)), 404);
    assert.equal(await status("OPTIONS", "/v1/jobs", bearer("operator-key")), 404);

    // Operator-only surface: accounts get 403, anonymous 401.
    for (const [method, path] of [
      ["GET", "/v1/metrics"],
      ["GET", "/v1/data/export"],
      ["DELETE", "/v1/data"],
      ["POST", "/v1/channels/telegram"]
    ] as const) {
      assert.equal(await status(method, path), 401, path);
      assert.equal(await status(method, path, bearer(account.token)), 403, path);
    }
    // Channel metadata is public but names-only for anonymous.
    const anonChannels = (await (await fetch(h.base + "/v1/channels")).json()) as Json;
    assert.ok(Array.isArray(anonChannels.channels));
    assert.ok(
      anonChannels.channels.every(
        (channel: Json) => Object.keys(channel).sort().join() === "id,label"
      )
    );

    // Static console: index, asset content type, symlink escape 404.
    const index = await fetch(h.base + "/");
    assert.equal(index.status, 200);
    assert.match(await index.text(), /console/);
    const asset = await fetch(h.base + "/app.js");
    assert.match(asset.headers.get("content-type") ?? "", /javascript/);
    await asset.text();
    await writeFile(join(h.root, "secret.txt"), "secret");
    await symlink(join(h.root, "secret.txt"), join(h.root, "console", "leak.txt"));
    assert.equal(await status("GET", "/leak.txt"), 404);
    assert.equal(await status("HEAD", "/healthz"), 200);

    // Bad bearer shapes never authenticate.
    assert.equal(await status("GET", "/v1/auth/me", { authorization: "operator-key" }), 401);
    assert.equal(await status("GET", "/v1/auth/me", bearer("operator-key ")), 401);
    assert.equal(await status("GET", "/v1/auth/me", bearer("OPERATOR-KEY")), 401);
  } finally {
    await h.close();
  }
});

test("server errors: malformed JSON and validation on auth routes", async () => {
  const h = await serverHarness();
  try {
    const post = async (path: string, rawBody: string): Promise<{ status: number; body: Json }> => {
      const response = await fetch(h.base + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: rawBody
      });
      const text = await response.text();
      let body: Json = {};
      try {
        body = JSON.parse(text) as Json;
      } catch {
        body = {};
      }
      return { status: response.status, body };
    };

    // Every auth route answers malformed JSON with a clean 400.
    for (const path of [
      "/v1/auth/register",
      "/v1/auth/verify",
      "/v1/auth/resend",
      "/v1/auth/password-reset/request",
      "/v1/auth/password-reset/confirm",
      "/v1/auth/login",
      "/v1/auth/google"
    ]) {
      const result = await post(path, "{not json");
      assert.equal(result.status, 400, path);
      assert.match(result.body.error, /invalid JSON/);
    }
    // Oversized auth body is also a 400, not a hang or 500.
    const oversized = await post(
      "/v1/auth/register",
      JSON.stringify({ email: "a@b.co", password: "x".repeat(1_100_000) })
    );
    assert.equal(oversized.status, 400);
    // Non-object JSON bodies validate as missing fields.
    assert.equal((await post("/v1/auth/register", "[1,2]")).status, 400);
    assert.equal((await post("/v1/auth/login", '"str"')).status, 401);
    // A literal `null` JSON body validates as missing fields.
    const nullBody = await post("/v1/auth/login", "null");
    assert.equal(nullBody.status, 401);

    // Field validation matrix.
    const cases: [string, unknown, number][] = [
      ["/v1/auth/register", { email: "nope", password: "12345678" }, 400],
      ["/v1/auth/register", { email: "a@b.co", password: "short" }, 400],
      ["/v1/auth/register", {}, 400],
      ["/v1/auth/verify", { email: "nope", code: "123456" }, 400],
      ["/v1/auth/verify", { email: "a@b.co", code: "12345" }, 400],
      ["/v1/auth/verify", { email: "a@b.co", code: "abcdef" }, 400],
      ["/v1/auth/verify", { email: "ghost@example.com", code: "123456" }, 400],
      ["/v1/auth/resend", { email: "nope" }, 400],
      ["/v1/auth/resend", { email: "ghost@example.com" }, 200],
      ["/v1/auth/password-reset/request", { email: "nope" }, 400],
      ["/v1/auth/password-reset/request", { email: "ghost@example.com" }, 200],
      ["/v1/auth/password-reset/confirm", { email: "a@b.co", code: "12345", password: "12345678" }, 400],
      ["/v1/auth/password-reset/confirm", { email: "a@b.co", code: "123456", password: "short" }, 400],
      ["/v1/auth/password-reset/confirm", { email: "ghost@example.com", code: "123456", password: "12345678" }, 400],
      ["/v1/auth/login", { email: "ghost@example.com", password: "whatever1" }, 401],
      ["/v1/auth/login", {}, 401],
      ["/v1/auth/google", {}, 400],
      ["/v1/auth/google", { accessToken: "not-a-jwt" }, 401],
      ["/v1/auth/google", { accessToken: 42 }, 400]
    ];
    for (const [path, body, expected] of cases) {
      const result = await post(path, JSON.stringify(body));
      assert.equal(result.status, expected, path + " " + JSON.stringify(body));
    }
    // No reset/verification mail was sent for ghost accounts.
    assert.equal(h.resetSent.length, 0);
  } finally {
    await h.close();
  }
});

test("server jobs: validation, limits, ownership, malformed JSON", async () => {
  const h = await serverHarness();
  try {
    const account = await signUp(h, "jobs@example.com");
    const other = await signUp(h, "jobs2@example.com");
    const createJob = async (token: string, body: unknown) => {
      const response = await fetch(h.base + "/v1/jobs", {
        method: "POST",
        headers: jsonHeaders(token),
        body: typeof body === "string" ? body : JSON.stringify(body)
      });
      const text = await response.text();
      let parsed: Json = {};
      try {
        parsed = JSON.parse(text) as Json;
      } catch {
        parsed = {};
      }
      return { status: response.status, body: parsed };
    };

    assert.equal((await createJob(account.token, {})).status, 400);
    assert.equal((await createJob(account.token, { expression: "0 8 * * *" })).status, 400);
    assert.equal((await createJob(account.token, { prompt: "hi" })).status, 400);
    assert.equal(
      (await createJob(account.token, { expression: "0 8 * * *", prompt: "x".repeat(8001) })).status,
      400
    );
    assert.equal(
      (
        await createJob(account.token, {
          expression: "0 8 * * *",
          prompt: "hi",
          name: "n".repeat(201)
        })
      ).status,
      400
    );
    assert.equal(
      (await createJob(account.token, { expression: "0 8 * * *", prompt: "hi", name: 42 })).status,
      400
    );
    const badCron = await createJob(account.token, { expression: "not cron", prompt: "hi" });
    assert.equal(badCron.status, 400);
    assert.match(badCron.body.error, /invalid cron expression/);
    // Malformed JSON is a 400 everywhere, not a 500.
    const malformed = await createJob(account.token, "{nope");
    assert.equal(malformed.status, 400);
    assert.deepEqual(malformed.body, { error: "invalid JSON body" });

    // Create (far-future expression: never fires during the test),
    // list scoping, delete scoping.
    const created = await createJob(account.token, {
      expression: "0 0 29 2 *",
      prompt: "leap day digest",
      name: "leap"
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const jobId = created.body.job.id as string;
    assert.equal(created.body.job.accountId, account.id);
    const mine = (await (
      await fetch(h.base + "/v1/jobs", { headers: bearer(account.token) })
    ).json()) as Json;
    assert.deepEqual(mine.jobs.map((job: Json) => job.id), [jobId]);
    assert.ok(mine.scheduled.some((entry: Json) => entry.id === jobId));
    const theirs = (await (
      await fetch(h.base + "/v1/jobs", { headers: bearer(other.token) })
    ).json()) as Json;
    assert.deepEqual(theirs.jobs, []);
    const deleteAs = async (token: string, id: string) => {
      const response = await fetch(h.base + "/v1/jobs/" + id, {
        method: "DELETE",
        headers: bearer(token)
      });
      await response.text();
      return response.status;
    };
    assert.equal(await deleteAs(other.token, jobId), 404);
    assert.equal(await deleteAs(account.token, "job_missing"), 404);
    assert.equal(await deleteAs(account.token, jobId), 200);
    assert.equal(await deleteAs(account.token, jobId), 404);

    // Per-owner job cap: seed 200 operator jobs, the 201st is 413.
    for (let i = 0; i < 200; i += 1) {
      await h.store.put(JOBS, {
        id: "job_seed_" + i,
        name: "seed",
        expression: "0 0 29 2 *",
        prompt: "p",
        enabled: true,
        createdAt: new Date().toISOString()
      } satisfies JobRecord);
    }
    assert.equal(
      (await createJob("operator-key", { expression: "0 0 29 2 *", prompt: "one more" })).status,
      413
    );
    // The cap is per owner: the account can still create.
    assert.equal(
      (await createJob(account.token, { expression: "0 0 29 2 *", prompt: "mine" })).status,
      201
    );
  } finally {
    await h.close();
  }
});

test("server health: deep checks with backup status failure modes", async () => {
  const okHarness = await serverHarness({}, { backupStatus: () => ({ ok: true, detail: "fine" }) });
  try {
    const shallow = (await (await fetch(okHarness.base + "/healthz")).json()) as Json;
    assert.equal(shallow.ok, true);
    assert.equal(shallow.checks, undefined);
    // Deep health is operator-gated.
    assert.equal((await fetch(okHarness.base + "/healthz?deep=1")).status, 403);
    const deep = await fetch(okHarness.base + "/healthz?deep=1", {
      headers: bearer("operator-key")
    });
    assert.equal(deep.status, 200);
    const deepBody = (await deep.json()) as Json;
    assert.equal(deepBody.checks.store.ok, true);
    assert.equal(deepBody.checks.model.ok, true);
    assert.equal(deepBody.checks.backup.ok, true);
    assert.equal(deepBody.checks.backup.detail, "fine");
  } finally {
    await okHarness.close();
  }

  const badHarness = await serverHarness(
    {},
    {
      backupStatus: () => {
        throw new Error("status exploded");
      }
    }
  );
  try {
    assert.equal((await fetch(badHarness.base + "/healthz?deep=1")).status, 403);
    const deep = await fetch(badHarness.base + "/healthz?deep=1", {
      headers: bearer("operator-key")
    });
    assert.equal(deep.status, 503);
    const body = (await deep.json()) as Json;
    assert.equal(body.ok, false);
    assert.equal(body.checks.backup.ok, false);
    // Shallow health stays up regardless.
    assert.equal((await fetch(badHarness.base + "/healthz")).status, 200);
  } finally {
    await badHarness.close();
  }
});

/* ------------------------------ cron ------------------------------- */

test("cron runner: missing/disabled jobs, operator scope, delivery, failure", async () => {
  const store = new MemStore();
  const logs: string[] = [];
  const runs: { sessionId: string; prompt: string; options: Json }[] = [];
  const sessions: Json[] = [];
  let behavior: "ok" | "empty" | "throw" = "ok";
  const fakeAgent = {
    async createSession(channel: string, externalId: string, skills: string[], accountId?: string) {
      const session = { id: "sess_" + sessions.length, channel, externalId, skills, accountId };
      sessions.push(session);
      return session;
    },
    async run(sessionId: string, prompt: string, emit: (event: Json) => void, options: Json) {
      runs.push({ sessionId, prompt, options: options ?? {} });
      if (behavior === "throw") throw new Error("model exploded");
      if (behavior === "ok") {
        emit({ type: "message", message: { role: "assistant", content: "draft" } });
        emit({ type: "message", message: { role: "assistant", content: "final answer" } });
      }
      return [];
    }
  };
  const counters = createMetricsCounters();
  const delivered: { name: string; text: string }[] = [];
  const deps = {
    store: store as unknown as Store,
    agent: fakeAgent as never,
    log: (message: string) => logs.push(message),
    counters,
    connectionTokenForAccount: (accountId: string) => async (provider: string) =>
      accountId + ":" + provider,
    deliverResult: async (job: JobRecord, text: string) => {
      delivered.push({ name: job.name, text });
    }
  };
  const job = (overrides: Partial<JobRecord>): JobRecord => ({
    id: "job_x",
    name: "digest",
    expression: "0 8 * * *",
    prompt: "summarize",
    enabled: true,
    createdAt: new Date().toISOString(),
    ...overrides
  });

  // Missing and disabled jobs are silent no-ops.
  await runCronJob(deps, "job_missing");
  await store.put(JOBS, job({ id: "job_off", enabled: false }));
  await runCronJob(deps, "job_off");
  assert.equal(runs.length, 0);
  assert.equal(counters.turns, 0);

  // Operator job: no account token resolver, last assistant message
  // wins for delivery, lastRunAt stamped, turn counted.
  await store.put(JOBS, job({ id: "job_op" }));
  await runCronJob(deps, "job_op");
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.options.connectionToken, undefined);
  assert.equal(sessions[0]?.accountId, undefined);
  assert.deepEqual(delivered, [{ name: "digest", text: "final answer" }]);
  assert.ok((await store.get(JOBS, "job_op"))?.lastRunAt);
  assert.equal(counters.turns, 1);
  assert.ok(logs.some((line) => line.includes("cron firing digest")));

  // Account job: token resolver is bound to the owner.
  await store.put(JOBS, job({ id: "job_acct", accountId: "acct9" }));
  await runCronJob(deps, "job_acct");
  assert.equal(sessions[1]?.accountId, "acct9");
  const resolver = runs[1]?.options.connectionToken as (provider: string) => Promise<string>;
  assert.equal(await resolver("github"), "acct9:github");

  // Empty result: delivery is skipped, job still stamped.
  behavior = "empty";
  delivered.length = 0;
  await store.put(JOBS, job({ id: "job_empty", accountId: "acct9" }));
  await runCronJob(deps, "job_empty");
  assert.deepEqual(delivered, []);
  assert.ok((await store.get(JOBS, "job_empty"))?.lastRunAt);

  // Agent failure propagates to the scheduler caller, counts as a
  // turn error, stamps lastRunAt/lastError (so a failing job is
  // visible and still counts against the daily cap), and delivers a
  // failure notice.
  behavior = "throw";
  delivered.length = 0;
  await store.put(JOBS, job({ id: "job_boom" }));
  await assert.rejects(runCronJob(deps, "job_boom"), /model exploded/);
  assert.equal(counters.turnErrors, 1);
  const boom = await store.get(JOBS, "job_boom");
  assert.ok(boom?.lastRunAt);
  assert.match(boom?.lastError ?? "", /Something went wrong/);
  // Raw failure detail stays in the operator log, never in the
  // user-visible lastError or failure notice.
  assert.ok(!(boom?.lastError ?? "").includes("model exploded"));
  assert.ok(logs.some((line) => line.includes("model exploded")));
  assert.equal(delivered.length, 1);
  const notice = delivered[delivered.length - 1] as { name: string; text: string } | undefined;
  assert.match(notice?.text ?? "", /failed: Something went wrong/);
  assert.ok(!(notice?.text ?? "").includes("model exploded"));
});
