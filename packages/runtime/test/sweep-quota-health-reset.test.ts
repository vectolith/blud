import assert from "node:assert/strict";
import { createHash, scryptSync } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { Agent, EchoModel, FileStore, ToolRegistry, loadConfig, registerMemoryTools } from "@blud/core";
import { SkillRegistry } from "@blud/skills";
import { Accounts, PRE_FIX_PASSWORD_CUTOFF } from "@blud/runtime/accounts.js";
import { ChannelRegistry } from "@blud/runtime/channel-registry.js";
import {
  ImageProxyError,
  createRuntimeServer,
  fetchProxiedImage,
  workspaceQuotaProblem,
  wrapToolsWithWorkspaceQuota,
  type ProxiedImage
} from "@blud/runtime/server.js";
import { Scheduler } from "@blud/core/scheduler.js";

const operator = { authorization: "Bearer operator-key" };

function passwordHash(password: string): string {
  const salt = "0123456789abcdef0123456789abcdef";
  return salt + ":" + scryptSync(password, salt, 64).toString("hex");
}

/** A pre-migration accounts.db: current schema minus must_reset_password. */
function seedLegacyAccounts(path: string): { oldSessionToken: string } {
  const db = new DatabaseSync(path);
  db.exec(
    "CREATE TABLE accounts (id TEXT PRIMARY KEY, email TEXT UNIQUE COLLATE NOCASE NOT NULL, " +
      "password_hash TEXT NOT NULL, created_at TEXT NOT NULL, email_verified INTEGER NOT NULL DEFAULT 0, " +
      "verify_code_hash TEXT, verify_expires_at TEXT, verify_sent_at TEXT, " +
      "sharing INTEGER NOT NULL DEFAULT 0, sharing_notice_seen INTEGER NOT NULL DEFAULT 1, google_sub TEXT, " +
      "reset_code_hash TEXT, reset_expires_at TEXT, reset_sent_at TEXT, " +
      "verify_attempts INTEGER NOT NULL DEFAULT 0, reset_attempts INTEGER NOT NULL DEFAULT 0);" +
      "CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL, " +
      "created_at TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT)"
  );
  const insert = db.prepare(
    "INSERT INTO accounts (id, email, password_hash, created_at, email_verified, google_sub) VALUES (?, ?, ?, ?, ?, ?)"
  );
  const before = "2026-12-17T10:00:00.000Z"; // before the 4dff9db fix
  const after = "2026-12-18T10:00:00.000Z";
  assert.ok(before < PRE_FIX_PASSWORD_CUTOFF && after > PRE_FIX_PASSWORD_CUTOFF);
  insert.run("old", "old@example.com", passwordHash("pre-registered-pw"), before, 1, null);
  insert.run("goog", "goog@example.com", "!none", before, 1, "google-sub-1");
  insert.run("fresh", "fresh@example.com", passwordHash("owner-chosen-pw"), after, 1, null);
  insert.run("unver", "unver@example.com", passwordHash("pre-registered-pw"), before, 0, null);
  const oldSessionToken = "old-session-token";
  db.prepare(
    "INSERT INTO sessions (token_hash, account_id, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, NULL)"
  ).run(
    createHash("sha256").update(oldSessionToken).digest("hex"),
    "old",
    before,
    "2027-01-17T10:00:00.000Z"
  );
  db.close();
  return { oldSessionToken };
}

test("forced reset: pre-fix verified password accounts are flagged, others untouched", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-reset-"));
  try {
    const path = join(root, "accounts.db");
    const { oldSessionToken } = seedLegacyAccounts(path);
    const accounts = new Accounts(path);

    assert.equal(accounts.details("old")?.mustResetPassword, true);
    assert.equal(accounts.details("goog")?.mustResetPassword, false, "Google-only unaffected");
    assert.equal(accounts.details("fresh")?.mustResetPassword, false, "post-fix account unaffected");
    assert.equal(accounts.details("unver")?.mustResetPassword, false, "unverified: verify wipes password");

    // Session minted with the possibly pre-registered password is revoked.
    assert.equal(accounts.authenticate(oldSessionToken), null);
    // Wrong password is still just invalid; correct password gets reset-required, no session.
    assert.deepEqual(await accounts.login("old@example.com", "wrong-password"), {
      ok: false,
      reason: "invalid"
    });
    assert.deepEqual(await accounts.login("old@example.com", "pre-registered-pw"), {
      ok: false,
      reason: "reset-required"
    });
    // Google-only and post-fix logins still work.
    assert.ok(accounts.signInWithGoogle("goog@example.com", "google-sub-1"));
    assert.equal((await accounts.login("fresh@example.com", "owner-chosen-pw")).ok, true);

    // Emailed-code reset clears the flag and the new password logs in.
    const code = accounts.startPasswordReset("old@example.com");
    assert.ok(code);
    assert.equal(await accounts.resetPassword("old@example.com", code, "brand-new-password"), true);
    assert.equal(accounts.details("old")?.mustResetPassword, false);
    const relogin = await accounts.login("old@example.com", "brand-new-password");
    assert.equal(relogin.ok, true);

    // Reopening (snapshot restore of a migrated DB) does not re-flag
    // or revoke the post-reset session: backfill is one-time.
    const reopened = new Accounts(path);
    assert.equal(reopened.details("old")?.mustResetPassword, false);
    if (relogin.ok) assert.ok(reopened.authenticate(relogin.session.token));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function harness(
  env: Record<string, string> = {},
  options: {
    imageProxyFetch?: (url: string) => Promise<ProxiedImage>;
    seed?: (root: string) => void;
  } = {}
) {
  const root = await mkdtemp(join(tmpdir(), "blud-sweep-"));
  options.seed?.(root);
  const store = new FileStore(join(root, "store"));
  await store.init();
  const config = {
    ...loadConfig({
      BLUD_API_KEY: "operator-key",
      BLUD_DATA_DIR: root,
      BLUD_WORKSPACE_DIR: join(root, "workspace"),
      BLUD_MODEL_PROVIDER: "echo",
      ...env
    }),
    dataDir: root,
    workspaceDir: join(root, "workspace")
  };
  const tools = new ToolRegistry();
  registerMemoryTools(tools);
  const skills = new SkillRegistry([]);
  const agent = new Agent({ config, store, tools, provider: new EchoModel(), skills });
  const sent: { email: string; code: string }[] = [];
  const resetSent: { email: string; code: string }[] = [];
  const server = createRuntimeServer({
    config,
    store,
    agent,
    tools,
    skills,
    channels: new ChannelRegistry(store),
    adapters: new Map(),
    scheduler: new Scheduler(),
    consoleDir: join(root, "console"),
    log: () => undefined,
    sendVerificationCode: async (email, code) => {
      sent.push({ email, code });
    },
    sendPasswordResetCode: async (email, code) => {
      resetSent.push({ email, code });
    },
    ...(options.imageProxyFetch ? { imageProxyFetch: options.imageProxyFetch } : {})
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  return {
    base,
    root,
    sent,
    resetSent,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await store.close();
      await rm(root, { recursive: true, force: true });
    }
  };
}

async function registerAndVerify(
  h: Awaited<ReturnType<typeof harness>>,
  email: string
): Promise<{ token: string; accountId: string; cookie: string }> {
  const register = await fetch(h.base + "/v1/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: "correct horse battery" })
  });
  assert.equal(register.status, 202);
  const verify = await fetch(h.base + "/v1/auth/verify", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, code: h.sent.at(-1)?.code ?? "" })
  });
  assert.equal(verify.status, 200);
  const body = (await verify.json()) as { token: string; account: { id: string } };
  const cookie = (verify.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  return { token: body.token, accountId: body.account.id, cookie };
}

test("login route: reset-required code, then emailed-code reset restores sign-in", async () => {
  const h = await harness({}, { seed: (root) => void seedLegacyAccounts(join(root, "accounts.db")) });
  try {
    const login = await fetch(h.base + "/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "old@example.com", password: "pre-registered-pw" })
    });
    assert.equal(login.status, 403);
    assert.equal(((await login.json()) as { code?: string }).code, "password_reset_required");

    const request = await fetch(h.base + "/v1/auth/password-reset/request", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "old@example.com" })
    });
    assert.equal(request.status, 200);
    const confirm = await fetch(h.base + "/v1/auth/password-reset/confirm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "old@example.com",
        code: h.resetSent.at(-1)?.code ?? "",
        password: "owner-new-password"
      })
    });
    assert.equal(confirm.status, 200);
    const relogin = await fetch(h.base + "/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "old@example.com", password: "owner-new-password" })
    });
    assert.equal(relogin.status, 200);
  } finally {
    await h.close();
  }
});

test("deep health: operator only; shallow stays public and stripped", async () => {
  const h = await harness();
  try {
    const shallow = (await (await fetch(h.base + "/healthz")).json()) as Record<string, unknown>;
    assert.equal(shallow.ok, true);
    assert.equal(shallow.checks, undefined);
    assert.equal(shallow.model, undefined);
    assert.equal((await fetch(h.base + "/healthz?deep=1")).status, 403);

    const { token } = await registerAndVerify(h, "health@example.com");
    assert.equal(
      (await fetch(h.base + "/healthz?deep=1", { headers: { authorization: "Bearer " + token } }))
        .status,
      403,
      "a signed-in account is not the operator"
    );
    const deep = await fetch(h.base + "/healthz?deep=1", { headers: operator });
    assert.equal(deep.status, 200);
    const body = (await deep.json()) as { checks: { store: { ok: boolean } } };
    assert.equal(body.checks.store.ok, true);
  } finally {
    await h.close();
  }
});

test("workspace quota: uploads, terminal, git and devserver refuse at quota; cleanup stays open", async () => {
  const h = await harness({ BLUD_WORKSPACE_QUOTA_BYTES: "2000" });
  try {
    const { token, accountId } = await registerAndVerify(h, "quota@example.com");
    const auth = { authorization: "Bearer " + token, "content-type": "application/json" };
    const upload = (name: string, bytes: number) =>
      fetch(h.base + "/v1/uploads", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          name,
          mime: "text/plain",
          dataBase64: Buffer.from("x".repeat(bytes)).toString("base64")
        })
      });

    // One upload larger than the whole quota is refused honestly.
    const tooBig = await upload("big.txt", 3000);
    assert.equal(tooBig.status, 413);
    assert.match(((await tooBig.json()) as { error: string }).error, /workspace disk quota/);
    // A fitting upload works.
    assert.equal((await upload("small.txt", 500)).status, 201);

    // Fill the account workspace past quota out-of-band (as exec or a
    // clone could), then every code-running route refuses pre-flight.
    const accountWorkspace = join(h.root, "workspace", "accounts", accountId);
    await mkdir(accountWorkspace, { recursive: true });
    await writeFile(join(accountWorkspace, "filler.bin"), Buffer.alloc(5000));
    for (const path of ["/v1/workspace/terminal", "/v1/workspace/git", "/v1/workspace/devserver"]) {
      const res = await fetch(h.base + path, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ command: "echo hi", action: "clone" })
      });
      assert.equal(res.status, 413, path);
      assert.match(((await res.json()) as { error: string }).error, /workspace disk quota/);
    }
    assert.equal((await upload("more.txt", 10)).status, 413);

    // Cleanup path stays open: deleting the filler works, then
    // terminal is admitted again (may still fail for jail reasons,
    // but not with the quota refusal).
    const del = await fetch(h.base + "/v1/workspace/file?path=filler.bin", {
      method: "DELETE",
      headers: auth
    });
    assert.equal(del.status, 200);
    const terminal = await fetch(h.base + "/v1/workspace/terminal", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ command: "echo hi" })
    });
    assert.notEqual(terminal.status, 413);
  } finally {
    await h.close();
  }
});

test("tool quota wrapper: write tools gated, read tools never, payload estimate counts", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-toolquota-"));
  try {
    const tools = new ToolRegistry();
    tools.register({
      name: "fs_write",
      description: "write",
      parameters: { type: "object", properties: {} },
      run: async () => ({ wrote: true })
    });
    tools.register({
      name: "fs_read",
      description: "read",
      parameters: { type: "object", properties: {} },
      run: async () => ({ read: true })
    });
    wrapToolsWithWorkspaceQuota(tools, { BLUD_WORKSPACE_QUOTA_BYTES: "100" });
    const ctx = { workspaceDir: root, accountId: "acct" } as never;

    // Payload alone crossing the quota is refused before writing.
    await assert.rejects(
      tools.call("fs_write", { path: "a.txt", content: "x".repeat(500) }, ctx),
      /workspace disk quota/
    );
    assert.deepEqual(await tools.call("fs_write", { path: "a.txt", content: "hi" }, ctx), {
      wrote: true
    });

    // At/over quota from existing files: writes refuse, reads pass.
    await writeFile(join(root, "filler.bin"), Buffer.alloc(500));
    await assert.rejects(tools.call("fs_write", { path: "b.txt", content: "hi" }, ctx), /quota/);
    assert.deepEqual(await tools.call("fs_read", { path: "filler.bin" }, ctx), { read: true });

    // node_modules/.git are not counted (same rule as workspace.ts).
    const nm = join(root, "node_modules");
    await mkdir(nm, { recursive: true });
    await writeFile(join(nm, "big.bin"), Buffer.alloc(100000));
    assert.match(
      (await workspaceQuotaProblem({ BLUD_WORKSPACE_QUOTA_BYTES: "100" }, root, 0)) ?? "",
      /500 of 100/
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("image proxy: authenticated, serves via seam, SSRF targets refused without network", async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const h = await harness(
    {},
    {
      imageProxyFetch: async (url) => {
        if (url.includes("missing")) throw new ImageProxyError(502, "image host answered 404");
        return { contentType: "image/png", body: png };
      }
    }
  );
  try {
    const target = "/v1/image-proxy?url=" + encodeURIComponent("https://cdn.example.com/pic.png");
    assert.equal((await fetch(h.base + target)).status, 401, "anonymous cannot proxy");

    const { cookie } = await registerAndVerify(h, "img@example.com");
    const res = await fetch(h.base + target, { headers: { cookie } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/png");
    assert.match(res.headers.get("content-security-policy") ?? "", /sandbox/);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), png);

    const missing = await fetch(
      h.base + "/v1/image-proxy?url=" + encodeURIComponent("https://cdn.example.com/missing.png"),
      { headers: operator }
    );
    assert.equal(missing.status, 502);
  } finally {
    await h.close();
  }

  // Real fetcher validation: all refused before any network I/O.
  for (const bad of [
    "http://example.com/pic.png",
    "https://127.0.0.1/pic.png",
    "https://10.0.0.5/pic.png",
    "https://[::1]/pic.png",
    "https://localhost/pic.png",
    "https://user:pass@example.com/pic.png",
    "https://example.com:8443/pic.png",
    "not a url"
  ]) {
    await assert.rejects(
      fetchProxiedImage(bad),
      (error: unknown) => error instanceof ImageProxyError && error.status === 400,
      bad
    );
  }
});
