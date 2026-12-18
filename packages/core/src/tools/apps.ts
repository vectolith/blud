import { lstat, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { PathGuardError, resolveWithinReal } from "@blud/computer/fs.js";
import { dirname, join, relative, resolve, sep } from "node:path";
import { deflateRawSync } from "node:zlib";

import { stringArg, ToolError, type ToolContext, type ToolRegistry } from "../tools.js";

/**
 * Full-stack app builder: scaffold a complete, runnable web app in the
 * caller's workspace (apps/<slug>/) — framework-free frontend, zero-
 * dependency Node backend API, SQLite persistence (node:sqlite, with a
 * JSON-file fallback on runtimes without it), token-auth-ready writes,
 * tests, Dockerfile and a Render blueprint for free deployment. The
 * agent then iterates on the files with the fs/exec tools and delivers
 * a zip through the authenticated download endpoint.
 *
 * Everything lands under ctx.workspaceDir, already scoped per account,
 * so one account's apps are never visible to another (or the operator).
 */

const APP_KEYWORDS = [
  "app", "website", "web app", "full stack", "full-stack", "build me",
  "create an app", "scaffold", "crud", "dashboard", "landing page", "api"
];

interface Field {
  name: string;
  type: "string" | "text" | "number" | "boolean";
}

function slugify(value: string): string {
  const slug = value
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLocaleLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50)
    .replace(/-+$/g, "");
  return slug || "app";
}

function titleCase(slug: string): string {
  return slug.split("-").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

function fieldsArg(args: Record<string, unknown>): Field[] {
  if (args.fields === undefined) {
    return [
      { name: "title", type: "string" },
      { name: "notes", type: "text" },
      { name: "done", type: "boolean" }
    ];
  }
  if (!Array.isArray(args.fields) || args.fields.length === 0 || args.fields.length > 20) {
    throw new ToolError("argument fields must be an array of 1-20 {name, type} objects");
  }
  const seen = new Set<string>();
  return args.fields.map((raw, i) => {
    const f = raw as { name?: unknown; type?: unknown };
    const name = typeof f?.name === "string" ? f.name.trim() : "";
    const type = typeof f?.type === "string" ? f.type : "string";
    if (!/^[a-z][a-z0-9_]*$/.test(name) || ["id", "created_at", "updated_at", "constructor", "prototype"].includes(name)) {
      throw new ToolError("argument fields[" + i + "].name must be lowercase snake_case (not id)");
    }
    if (seen.has(name)) throw new ToolError("duplicate field name: " + name);
    seen.add(name);
    if (type !== "string" && type !== "text" && type !== "number" && type !== "boolean") {
      throw new ToolError("argument fields[" + i + "].type must be string, text, number or boolean");
    }
    return { name, type };
  });
}

function appDir(ctx: ToolContext, slug: string): string {
  const root = resolve(ctx.workspaceDir);
  const dir = resolve(join(root, "apps", slug));
  if (!dir.startsWith(root + sep)) throw new ToolError("invalid app name");
  return dir;
}

/**
 * Symlink-aware confinement: appDir() alone is lexical, so a planted
 * symlink at apps/ or apps/<slug>/ (or a subdir) would let scaffold
 * writes and zip reads escape the account workspace. Resolve the
 * real path of the deepest existing ancestor and require it inside
 * the real workspace root.
 */
async function confinedAppDir(ctx: ToolContext, slug: string): Promise<string> {
  appDir(ctx, slug); // slug validation (throws on traversal); path itself is resolved below
  try {
    await mkdir(ctx.workspaceDir, { recursive: true });
    return await resolveWithinReal(ctx.workspaceDir, join("apps", slug), { maskAccounts: !ctx.accountId });
  } catch (error) {
    if (error instanceof PathGuardError) throw new ToolError(error.message);
    throw error;
  }
}

async function assertNoSymlinkComponents(ctx: ToolContext, slug: string, rel: string): Promise<void> {
  // Every existing component of apps/<slug>/<rel> must be a real
  // directory/file inside the workspace, never a symlink.
  const parts = ["apps", slug, ...rel.split("/")];
  let current = resolve(ctx.workspaceDir);
  for (const part of parts) {
    current = join(current, part);
    const info = await lstat(current).catch(() => undefined);
    if (!info) return; // deeper components do not exist yet
    if (info.isSymbolicLink()) {
      throw new ToolError("refusing to follow symlinked path component: " + parts.join("/"));
    }
  }
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false);
}

/* ------------------------------------------------------------------ */
/* Templates. __PLACEHOLDER__ tokens are substituted; generated code   */
/* uses string concatenation so no escaping games are needed here.     */
/* ------------------------------------------------------------------ */

function serverSource(resource: string, fields: Field[]): string {
  return `// Zero-dependency full-stack server: static frontend + REST API.
// Persistence: SQLite via node:sqlite when the runtime provides it
// (Node 22.5+/24+), otherwise an atomic JSON file with the same shape.
import { createServer } from "node:http";
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID, timingSafeEqual } from "node:crypto";

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, "public");
const dataDir = process.env.DATA_DIR || join(here, "data");
mkdirSync(dataDir, { recursive: true });
const RESOURCE = ${JSON.stringify(resource)};
const FIELDS = ${JSON.stringify(fields)};

/* ---- store ---- */
let store;
try {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(dataDir, "app.db"));
  // Small page cache, no mmap: generated apps share blud's 512 MB.
  db.exec("PRAGMA journal_mode=WAL; PRAGMA cache_size=-512; PRAGMA mmap_size=0; PRAGMA temp_store=FILE; PRAGMA wal_autocheckpoint=256");
  db.exec("CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)");
  store = {
    all: () => db.prepare("SELECT data FROM records ORDER BY created_at").all().map((r) => JSON.parse(r.data)),
    get: (id) => { const r = db.prepare("SELECT data FROM records WHERE id = ?").get(id); return r ? JSON.parse(r.data) : undefined; },
    put: (rec) => db.prepare("INSERT INTO records (id, data, created_at, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at")
      .run(rec.id, JSON.stringify(rec), rec.createdAt, rec.updatedAt),
    del: (id) => db.prepare("DELETE FROM records WHERE id = ?").run(id).changes > 0
  };
  console.log("store: sqlite");
} catch {
  const file = join(dataDir, "data.json");
  const load = () => existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
  const save = (rows) => { writeFileSync(file + ".tmp", JSON.stringify(rows, null, 2)); renameSync(file + ".tmp", file); };
  store = {
    all: load,
    get: (id) => load().find((r) => r.id === id),
    put: (rec) => { const rows = load(); const i = rows.findIndex((r) => r.id === rec.id); if (i >= 0) rows[i] = rec; else rows.push(rec); save(rows); },
    del: (id) => { const rows = load(); const next = rows.filter((r) => r.id !== id); save(next); return next.length !== rows.length; }
  };
  console.log("store: json file (node:sqlite unavailable)");
}

/* ---- helpers ---- */
const MIME = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon" };
function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json", "x-content-type-options": "nosniff" });
  res.end(JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolveBody, reject) => {
    let size = 0; const chunks = [];
    req.on("data", (c) => { size += c.length; if (size > 1_000_000) reject(new Error("body too large")); else chunks.push(c); });
    req.on("end", () => { try { resolveBody(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}); } catch { reject(new Error("invalid JSON")); } });
    req.on("error", reject);
  });
}
// Auth-ready: set API_TOKEN to require a bearer token on writes.
// Swap this for real user auth (sessions/OAuth) when the app grows.
function writeAllowed(req) {
  const token = process.env.API_TOKEN || "";
  if (!token) return true;
  const given = (req.headers.authorization || "").replace(/^Bearer\\s+/i, "");
  const a = Buffer.from(given), b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}
function validate(input) {
  const out = {};
  for (const f of FIELDS) {
    const v = input ? input[f.name] : undefined;
    if (v === undefined || v === null || v === "") { out[f.name] = f.type === "boolean" ? false : f.type === "number" ? null : ""; continue; }
    if (f.type === "number") { const n = Number(v); if (!Number.isFinite(n)) return { error: f.name + " must be a number" }; out[f.name] = n; }
    else if (f.type === "boolean") out[f.name] = v === true || v === "true";
    else out[f.name] = String(v).slice(0, f.type === "text" ? 10000 : 500);
  }
  const first = FIELDS[0];
  if (first && first.type !== "boolean" && !String(out[first.name] ?? "").trim()) {
    return { error: first.name + " is required" };
  }
  return { value: out };
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  const path = url.pathname;
  try {
    if (path === "/api/health") return json(res, 200, { ok: true });
    const api = new RegExp("^/api/" + RESOURCE + "(?:/([^/]+))?$").exec(path);
    if (api) {
      const id = api[1] ? decodeURIComponent(api[1]) : undefined;
      if (req.method === "GET" && !id) return json(res, 200, { items: store.all() });
      if (req.method === "GET" && id) {
        const rec = store.get(id);
        return rec ? json(res, 200, rec) : json(res, 404, { error: "not found" });
      }
      if (!writeAllowed(req)) return json(res, 401, { error: "unauthorized" });
      if (req.method === "POST" && !id) {
        const { value, error } = validate(await readBody(req));
        if (error) return json(res, 400, { error });
        const now = new Date().toISOString();
        const rec = { id: randomUUID(), ...value, createdAt: now, updatedAt: now };
        store.put(rec);
        return json(res, 201, rec);
      }
      if ((req.method === "PUT" || req.method === "PATCH") && id) {
        const existing = store.get(id);
        if (!existing) return json(res, 404, { error: "not found" });
        const { value, error } = validate({ ...existing, ...(await readBody(req)) });
        if (error) return json(res, 400, { error });
        const rec = { ...existing, ...value, id, updatedAt: new Date().toISOString() };
        store.put(rec);
        return json(res, 200, rec);
      }
      if (req.method === "DELETE" && id) {
        return store.del(id) ? json(res, 200, { ok: true }) : json(res, 404, { error: "not found" });
      }
      return json(res, 405, { error: "method not allowed" });
    }
    if (path.startsWith("/api/")) return json(res, 404, { error: "not found" });
    // Static frontend (SPA fallback to index.html).
    const rel = path === "/" ? "index.html" : path.replace(/^\\/+/, "");
    const target = resolve(join(publicDir, rel));
    const file = target.startsWith(publicDir + sep) && existsSync(target) ? target : join(publicDir, "index.html");
    res.writeHead(200, { "content-type": MIME[extname(file)] || "application/octet-stream", "x-content-type-options": "nosniff" });
    res.end(readFileSync(file));
  } catch (err) {
    json(res, 400, { error: err instanceof Error ? err.message : "bad request" });
  }
});
const port = Number(process.env.PORT || 3000);
server.listen(port, () => console.log("listening on " + server.address().port));
`;
}

function frontendHtml(title: string, description: string): string {
  const esc = (v: string) =>
    v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<link rel="stylesheet" href="/styles.css">
</head>
<body>
<main>
  <h1>${esc(title)}</h1>
  <p class="lede">${esc(description)}</p>
  <form id="createForm"></form>
  <p id="msg" role="status"></p>
  <ul id="list"></ul>
</main>
<script src="/app.js"></script>
</body>
</html>
`;
}

function frontendJs(resource: string, fields: Field[]): string {
  return `const RESOURCE = ${JSON.stringify(resource)};
const FIELDS = ${JSON.stringify(fields)};
const form = document.getElementById("createForm");
const list = document.getElementById("list");
const msg = document.getElementById("msg");

for (const f of FIELDS) {
  const label = document.createElement("label");
  label.textContent = f.name.replace(/_/g, " ");
  let input;
  if (f.type === "text") input = document.createElement("textarea");
  else { input = document.createElement("input"); input.type = f.type === "number" ? "number" : f.type === "boolean" ? "checkbox" : "text"; }
  input.name = f.name;
  label.appendChild(input);
  form.appendChild(label);
}
const submit = document.createElement("button");
submit.type = "submit"; submit.textContent = "Add";
form.appendChild(submit);

async function api(path, options) {
  const res = await fetch(path, { headers: { "content-type": "application/json" }, ...options });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || ("http " + res.status));
  return body;
}
async function refresh() {
  const { items } = await api("/api/" + RESOURCE);
  list.replaceChildren();
  for (const item of items) {
    const li = document.createElement("li");
    const text = document.createElement("span");
    text.textContent = FIELDS.map((f) => item[f.name]).filter((v) => v !== "" && v !== null && v !== false).join(" · ");
    const del = document.createElement("button");
    del.type = "button"; del.textContent = "Delete";
    del.onclick = async () => { await api("/api/" + RESOURCE + "/" + item.id, { method: "DELETE" }); refresh(); };
    li.append(text, del);
    list.appendChild(li);
  }
  if (!items.length) { const li = document.createElement("li"); li.textContent = "Nothing here yet — add the first one above."; list.appendChild(li); }
}
form.onsubmit = async (e) => {
  e.preventDefault();
  const data = {};
  for (const f of FIELDS) {
    const el = form.elements[f.name];
    data[f.name] = f.type === "boolean" ? el.checked : el.value;
  }
  try {
    await api("/api/" + RESOURCE, { method: "POST", body: JSON.stringify(data) });
    form.reset(); msg.textContent = "";
    refresh();
  } catch (err) { msg.textContent = err.message; }
};
refresh().catch((err) => { msg.textContent = err.message; });
`;
}

const FRONTEND_CSS = `:root { color-scheme: light dark; font-family: system-ui, sans-serif; }
body { margin: 0; padding: 24px 16px; }
main { max-width: 640px; margin: 0 auto; }
.lede { opacity: .75; }
form { display: grid; gap: 12px; margin: 20px 0; }
label { display: grid; gap: 4px; text-transform: capitalize; font-size: 14px; }
input, textarea, button { font: inherit; padding: 10px 12px; border-radius: 10px; border: 1px solid #8886; }
button { cursor: pointer; }
ul { list-style: none; padding: 0; display: grid; gap: 8px; }
li { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 10px 12px; border: 1px solid #8884; border-radius: 10px; }
#msg { color: #d33; min-height: 1em; }
`;

function testSource(resource: string, fields: Field[]): string {
  const sample: Record<string, unknown> = {};
  for (const f of fields) {
    sample[f.name] = f.type === "number" ? 42 : f.type === "boolean" ? true : "sample " + f.name;
  }
  return `// Smoke test: boots the server on an ephemeral port with a temp data
// dir, then exercises the page and the CRUD API end to end.
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const dataDir = mkdtempSync(join(tmpdir(), "app-test-"));
const child = spawn(process.execPath, ["server.mjs"], {
  env: { ...process.env, PORT: "0", DATA_DIR: dataDir },
  stdio: ["ignore", "pipe", "inherit"]
});
const port = await new Promise((resolvePort, reject) => {
  let buf = "";
  child.stdout.on("data", (c) => {
    buf += c;
    const m = /listening on (\\d+)/.exec(buf);
    if (m) resolvePort(Number(m[1]));
  });
  child.on("exit", () => reject(new Error("server exited early: " + buf)));
  setTimeout(() => reject(new Error("server did not start")), 10000);
});
const base = "http://127.0.0.1:" + port;
try {
  const page = await fetch(base + "/");
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<html/i);
  const health = await fetch(base + "/api/health");
  assert.equal((await health.json()).ok, true);
  const created = await fetch(base + "/api/${resource}", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(${JSON.stringify(sample)})
  });
  assert.equal(created.status, 201);
  const rec = await created.json();
  assert.ok(rec.id);
  const list = await (await fetch(base + "/api/${resource}")).json();
  assert.equal(list.items.length, 1);
  const removed = await fetch(base + "/api/${resource}/" + rec.id, { method: "DELETE" });
  assert.equal(removed.status, 200);
  console.log("smoke test ok");
} finally {
  child.kill();
}
`;
}

function scaffoldFiles(
  slug: string,
  title: string,
  description: string,
  resource: string,
  fields: Field[]
): Record<string, string> {
  return {
    "package.json":
      JSON.stringify(
        {
          name: slug,
          version: "0.1.0",
          private: true,
          type: "module",
          engines: { node: ">=22" },
          scripts: { start: "node server.mjs", test: "node test.mjs" }
        },
        null,
        2
      ) + "\n",
    "server.mjs": serverSource(resource, fields),
    "public/index.html": frontendHtml(title, description),
    "public/styles.css": FRONTEND_CSS,
    "public/app.js": frontendJs(resource, fields),
    "test.mjs": testSource(resource, fields),
    ".env.example": "# Port to listen on (hosts like Render set this for you)\nPORT=3000\n# Optional: require this bearer token for API writes\nAPI_TOKEN=\n# Where the database lives (default ./data)\nDATA_DIR=\n",
    ".gitignore": "node_modules/\ndata/\n.env\n",
    Dockerfile:
      "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nENV NODE_ENV=production\nCMD [\"node\", \"server.mjs\"]\n",
    "render.yaml": [
      "services:",
      "  - type: web",
      "    name: " + slug,
      "    runtime: docker",
      "    plan: free",
      "    healthCheckPath: /api/health",
      "    envVars:",
      "      - key: API_TOKEN",
      "        generateValue: true",
      ""
    ].join("\n"),
    "README.md": [
      "# " + title,
      "",
      description,
      "",
      "A full-stack web app scaffolded by blud: framework-free frontend,",
      "zero-dependency Node backend, SQLite persistence (JSON-file fallback",
      "on runtimes without `node:sqlite`). No build step, no dependencies.",
      "",
      "## Run",
      "",
      "```sh",
      "node server.mjs        # http://localhost:3000",
      "node test.mjs          # smoke test: page + CRUD API",
      "```",
      "",
      "## API",
      "",
      "- `GET /api/health` — liveness",
      "- `GET /api/" + resource + "` — list",
      "- `POST /api/" + resource + "` — create (" +
        fields.map((f) => f.name + ": " + f.type).join(", ") + ")",
      "- `GET|PUT|PATCH|DELETE /api/" + resource + "/:id`",
      "",
      "Set `API_TOKEN` to require `Authorization: Bearer <token>` on writes.",
      "That is a starting point, not user auth — add sessions/OAuth before",
      "real users.",
      "",
      "## Deploy free (Render)",
      "",
      "Push this folder to a GitHub repo, then Render → New → Blueprint →",
      "pick the repo. `render.yaml` + `Dockerfile` do the rest on the free",
      "plan. Note: free instances sleep when idle and their disk is",
      "ephemeral, so the database resets on redeploy/restart — attach a",
      "persistent disk or an external database before relying on the data.",
      ""
    ].join("\n")
  };
}

/* ------------------------------------------------------------------ */
/* Zero-dependency zip writer (deflate via node:zlib).                 */
/* ------------------------------------------------------------------ */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = -1;
  for (const byte of buf) crc = (crc >>> 8) ^ (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0);
  return (crc ^ -1) >>> 0;
}

export function zipFiles(entries: { name: string; data: Buffer }[]): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const compressed = deflateRawSync(entry.data);
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    chunks.push(local, name, compressed);

    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0x0800, 8);
    dir.writeUInt16LE(8, 10);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(compressed.length, 20);
    dir.writeUInt32LE(entry.data.length, 24);
    dir.writeUInt16LE(name.length, 28);
    dir.writeUInt32LE(offset, 42);
    central.push(dir, name);
    offset += local.length + name.length + compressed.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, end]);
}

const MAX_APP_FILES = 2000;
const MAX_APP_ZIP_BYTES = 32 * 1024 * 1024;

async function listAppFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      // Never zip secrets, VCS internals, runtime data or deps: the
      // zip is a deliverable the user may share/deploy.
      if (
        entry.name === "data" || entry.name === "node_modules" || entry.name === ".git" ||
        entry.name === ".env" || entry.name.startsWith(".env.") && !/\.(example|sample|template)$/.test(entry.name)
      ) continue;
      if (entry.isSymbolicLink()) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) {
        out.push(relative(dir, full).split(sep).join("/"));
        if (out.length > MAX_APP_FILES) {
          throw new ToolError("app has more than " + MAX_APP_FILES + " files; refusing to zip");
        }
      }
    }
  };
  await walk(dir);
  return out.sort();
}

export function registerAppTools(registry: ToolRegistry): void {
  registry.register({
    name: "app_create",
    description:
      "Scaffold a complete full-stack web app in the workspace (apps/<name>/): frontend, zero-dependency Node API with CRUD, SQLite persistence, tests, Dockerfile and Render free-deploy blueprint. Returns the file list and a zip downloadPath. Then iterate on the files with fs/exec tools and re-zip with app_files.",
    group: "apps",
    keywords: APP_KEYWORDS,
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "App name, e.g. 'habit tracker'." },
        description: { type: "string", description: "One-line description shown on the page and README." },
        resource: {
          type: "string",
          description: "API resource name, plural lowercase, e.g. 'habits' (default 'items')."
        },
        fields: {
          type: "array",
          description: "Record fields: [{name: 'title', type: 'string'|'text'|'number'|'boolean'}]. Default title/notes/done.",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              type: { type: "string", enum: ["string", "text", "number", "boolean"] }
            },
            required: ["name"]
          }
        },
        overwrite: { type: "boolean", description: "Replace an existing app of the same name (default false)." }
      },
      required: ["name"]
    },
    async run(args, ctx) {
      const name = stringArg(args, "name").trim();
      if (!name || name.length > 80) throw new ToolError("argument name must be 1-80 characters");
      const slug = slugify(name);
      const title = titleCase(slug);
      const description =
        stringArg(args, "description", title + " — built with blud.").trim().slice(0, 300) ||
        title + " — built with blud.";
      const resourceRaw = stringArg(args, "resource", "items").trim().toLocaleLowerCase();
      if (!/^[a-z][a-z0-9-]*$/.test(resourceRaw) || resourceRaw === "health") {
        throw new ToolError("argument resource must be lowercase letters, digits and dashes (not 'health', which is reserved)");
      }
      if (args.overwrite !== undefined && typeof args.overwrite !== "boolean") {
        throw new ToolError("argument overwrite must be a boolean");
      }
      const fields = fieldsArg(args);
      const dir = await confinedAppDir(ctx, slug);
      if ((await exists(dir)) && args.overwrite !== true) {
        throw new ToolError("app already exists: apps/" + slug + " (pass overwrite: true to replace it)");
      }
      const files = scaffoldFiles(slug, title, description, resourceRaw, fields);
      for (const [rel, content] of Object.entries(files)) {
        await assertNoSymlinkComponents(ctx, slug, rel);
        const target = join(dir, rel);
        await mkdir(dirname(target), { recursive: true });
        await assertNoSymlinkComponents(ctx, slug, rel);
        await writeFile(target, content, "utf8");
      }
      const zip = await writeAppZip(ctx, slug);
      return {
        name: slug,
        title,
        path: "apps/" + slug,
        resource: resourceRaw,
        fields,
        files: Object.keys(files).sort(),
        ...zip,
        run: "cd apps/" + slug + " && node server.mjs",
        test: "cd apps/" + slug + " && node test.mjs",
        note: "Scaffold only — customize the files with fs_write/exec, run the smoke test, then app_files to re-zip for delivery."
      };
    }
  });

  registry.register({
    name: "app_files",
    description:
      "List a scaffolded app's files and (re)build its zip for download. Use after editing app files to deliver the updated app.",
    group: "apps",
    keywords: APP_KEYWORDS,
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "App name or slug, as given to app_create." }
      },
      required: ["name"]
    },
    async run(args, ctx) {
      const slug = slugify(stringArg(args, "name"));
      const dir = await confinedAppDir(ctx, slug);
      if (!(await exists(dir))) throw new ToolError("no such app: apps/" + slug);
      const files = await listAppFiles(dir);
      const zip = await writeAppZip(ctx, slug);
      return { name: slug, path: "apps/" + slug, files, ...zip };
    }
  });
}

async function writeAppZip(
  ctx: ToolContext,
  slug: string
): Promise<{ zipPath: string; zipBytes: number; downloadPath: string }> {
  const dir = await confinedAppDir(ctx, slug);
  const files = await listAppFiles(dir);
  let totalBytes = 0;
  const entries: { name: string; data: Buffer }[] = [];
  for (const rel of files) {
    const info = await lstat(join(dir, rel));
    if (info.isSymbolicLink() || !info.isFile()) continue;
    totalBytes += info.size;
    if (totalBytes > MAX_APP_ZIP_BYTES) {
      throw new ToolError("app files exceed " + MAX_APP_ZIP_BYTES + " bytes; refusing to zip");
    }
    entries.push({ name: slug + "/" + rel, data: await readFile(join(dir, rel)) });
  }
  const zip = zipFiles(entries);
  const zipPath = "apps/" + slug + ".zip";
  await assertNoSymlinkComponents(ctx, slug + ".zip", ".");
  await mkdir(dirname(join(ctx.workspaceDir, zipPath)), { recursive: true });
  const zipInfo = await lstat(join(ctx.workspaceDir, zipPath)).catch(() => undefined);
  if (zipInfo?.isSymbolicLink()) throw new ToolError("refusing to write through symlinked zip path");
  await writeFile(join(ctx.workspaceDir, zipPath), zip);
  return {
    zipPath,
    zipBytes: zip.length,
    downloadPath: "/v1/files/download?path=" + encodeURIComponent(zipPath)
  };
}
