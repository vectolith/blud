/**
 * Turnstile (env-gated sign-up check) + owner moderation
 * (accounts/reports list, suspend/unsuspend, report actioning).
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { Agent, EchoModel, FileStore, ToolRegistry, loadConfig } from "@blud/core";
import { Scheduler } from "@blud/core/scheduler.js";
import { SkillRegistry } from "@blud/skills";
import { Accounts } from "@blud/runtime/accounts.js";
import { ChannelRegistry } from "@blud/runtime/channel-registry.js";
import { createRuntimeServer, type JobRecord } from "@blud/runtime/server.js";

async function harness(
  env: Record<string, string> = {},
  turnstileFetch?: Parameters<typeof createRuntimeServer>[0]["turnstileFetch"]
) {
  const root = await mkdtemp(join(tmpdir(), "blud-moderation-"));
  const consoleDir = join(root, "console");
  await mkdir(consoleDir, { recursive: true });
  await writeFile(join(consoleDir, "index.html"), "<h1>blud</h1>");
  // The real mobile widget page, so serving/CSP assertions test the
  // shipped file rather than a fixture copy.
  await writeFile(
    join(consoleDir, "turnstile.html"),
    await readFile(join(process.cwd(), "console", "turnstile.html"), "utf8")
  );
  const store = new FileStore(join(root, "store"));
  await store.init();
  const config = {
    ...loadConfig({
      BLUD_API_KEY: "operator-test-key",
      BLUD_DATA_DIR: root,
      BLUD_WORKSPACE_DIR: join(root, "workspace"),
      BLUD_MODEL_PROVIDER: "echo",
      ...env
    }),
    dataDir: root,
    workspaceDir: join(root, "workspace")
  };
  const tools = new ToolRegistry();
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
    consoleDir,
    log: () => undefined,
    sendVerificationCode: async (email, code) => { sent.push({ email, code }); },
    sendPasswordResetCode: async (email, code) => { resetSent.push({ email, code }); },
    ...(turnstileFetch ? { turnstileFetch } : {})
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const post = (path: string, body: unknown, token?: string) =>
    fetch(base + path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: "Bearer " + token } : {})
      },
      body: JSON.stringify(body)
    });
  return {
    base,
    store,
    sent,
    post,
    async register(email: string): Promise<{ token: string; id: string }> {
      const register = await post("/v1/auth/register", { email, password: "correct horse battery" });
      assert.equal(register.status, 202, await register.clone().text());
      const verify = await post("/v1/auth/verify", { email, code: sent.at(-1)?.code ?? "" });
      assert.equal(verify.status, 200, await verify.clone().text());
      const body = (await verify.json()) as { token: string; account: { id: string } };
      return { token: body.token, id: body.account.id };
    },
    async setPassword(email: string): Promise<void> {
      await post("/v1/auth/password-reset/request", { email });
      const confirm = await post("/v1/auth/password-reset/confirm", {
        email,
        code: resetSent.at(-1)?.code ?? "",
        password: "correct horse battery"
      });
      assert.equal(confirm.status, 200, await confirm.clone().text());
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await store.close();
      await rm(root, { recursive: true, force: true });
    }
  };
}

test("turnstile off by default and with one key: config honest, register unchecked, CSP unchanged", async () => {
  for (const env of [{} as Record<string, string>, { BLUD_TURNSTILE_SITE_KEY: "site-only" }, { BLUD_TURNSTILE_SECRET: "secret-only" }]) {
    const h = await harness(env);
    try {
      const configRes = await fetch(h.base + "/v1/auth/config");
      assert.equal(configRes.status, 200);
      assert.deepEqual(await configRes.json(), { turnstile: { enabled: false, siteKey: null } });
      const register = await h.post("/v1/auth/register", {
        email: "plain@example.com",
        password: "correct horse battery"
      });
      assert.equal(register.status, 202);
      assert.equal(h.sent.length, 1);
      const home = await fetch(h.base + "/");
      assert.ok(!(home.headers.get("content-security-policy") ?? "").includes("challenges.cloudflare.com"));
      // Mobile widget page: served, honest off state, no secret.
      const widget = await fetch(h.base + "/turnstile.html");
      assert.equal(widget.status, 200);
      const widgetText = await widget.text();
      assert.ok(widgetText.includes("blud-turnstile"));
      assert.ok(widgetText.includes("/v1/auth/config"));
      assert.ok(!widgetText.includes("secret-only"));
    } finally {
      await h.close();
    }
  }
});

test("turnstile on: config exposes site key only, register requires a siteverify-passed token", async () => {
  const calls: { url: string; body: string }[] = [];
  const h = await harness(
    { BLUD_TURNSTILE_SITE_KEY: "site-key-123", BLUD_TURNSTILE_SECRET: "secret-xyz" },
    async (url, init) => {
      calls.push({ url, body: init.body });
      const token = new URLSearchParams(init.body).get("response");
      return {
        ok: true,
        json: async () => ({ success: token === "good-token", action: "register" })
      };
    }
  );
  try {
    const configRes = await fetch(h.base + "/v1/auth/config");
    const configText = await configRes.text();
    assert.deepEqual(JSON.parse(configText), {
      turnstile: { enabled: true, siteKey: "site-key-123" }
    });
    assert.ok(!configText.includes("secret-xyz"), "secret never reaches the client");

    const home = await fetch(h.base + "/");
    assert.ok((home.headers.get("content-security-policy") ?? "").includes("https://challenges.cloudflare.com"));
    const widget = await fetch(h.base + "/turnstile.html");
    assert.equal(widget.status, 200);
    assert.ok((widget.headers.get("content-security-policy") ?? "").includes("https://challenges.cloudflare.com"));
    assert.ok(!(await widget.text()).includes("secret-xyz"), "widget page never carries the secret");

    const noToken = await h.post("/v1/auth/register", {
      email: "bot@example.com",
      password: "correct horse battery"
    });
    assert.equal(noToken.status, 400);
    assert.equal(((await noToken.json()) as { code?: string }).code, "turnstile_failed");
    assert.equal(h.sent.length, 0, "no account/code without a token");

    const badToken = await h.post("/v1/auth/register", {
      email: "bot@example.com",
      password: "correct horse battery",
      turnstileToken: "bad-token"
    });
    assert.equal(badToken.status, 400);
    assert.equal(h.sent.length, 0);

    const good = await h.post("/v1/auth/register", {
      email: "human@example.com",
      password: "correct horse battery",
      turnstileToken: "good-token"
    });
    assert.equal(good.status, 202, await good.clone().text());
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0]?.email, "human@example.com");

    // Server-side siteverify with the secret, per Cloudflare's API.
    assert.ok(calls.length >= 2);
    assert.equal(calls[0]?.url, "https://challenges.cloudflare.com/turnstile/v0/siteverify");
    const form = new URLSearchParams(calls.at(-1)?.body ?? "");
    assert.equal(form.get("secret"), "secret-xyz");
    assert.equal(form.get("response"), "good-token");
  } finally {
    await h.close();
  }
});

test("turnstile verifier unreachable fails closed", async () => {
  const h = await harness(
    { BLUD_TURNSTILE_SITE_KEY: "site", BLUD_TURNSTILE_SECRET: "secret" },
    async () => { throw new Error("network down"); }
  );
  try {
    const res = await h.post("/v1/auth/register", {
      email: "human@example.com",
      password: "correct horse battery",
      turnstileToken: "any-token"
    });
    assert.equal(res.status, 400);
    assert.equal(h.sent.length, 0);
  } finally {
    await h.close();
  }
});

test("owner moderation: list accounts/reports, suspend blocks sign-in+sessions+jobs, unsuspend restores, reports actioned", async () => {
  const h = await harness();
  try {
    const owner = await h.register("owner@example.com"); // earliest verified = owner
    const tenant = await h.register("tenant@example.com");
    await h.setPassword("tenant@example.com");
    const tenantLogin = await h.post("/v1/auth/login", {
      email: "tenant@example.com",
      password: "correct horse battery"
    });
    assert.equal(tenantLogin.status, 200);
    const tenantToken = ((await tenantLogin.json()) as { token: string }).token;

    // Owner-only: anonymous 401, non-owner 403, operator key is not the owner.
    assert.equal((await fetch(h.base + "/v1/owner/accounts")).status, 401);
    assert.equal(
      (await fetch(h.base + "/v1/owner/accounts", {
        headers: { authorization: "Bearer " + tenantToken }
      })).status,
      403
    );
    assert.equal(
      (await fetch(h.base + "/v1/owner/accounts", {
        headers: { authorization: "Bearer operator-test-key" }
      })).status,
      401
    );

    const list = await fetch(h.base + "/v1/owner/accounts", {
      headers: { authorization: "Bearer " + owner.token }
    });
    assert.equal(list.status, 200);
    const listed = (await list.json()) as {
      accounts: { id: string; email: string; isOwner: boolean; suspended: boolean }[];
      total: number;
    };
    assert.equal(listed.total, 2);
    assert.equal(listed.accounts.find((a) => a.email === "owner@example.com")?.isOwner, true);
    assert.equal(listed.accounts.find((a) => a.email === "tenant@example.com")?.suspended, false);

    // Tenant files two reports; owner sees and actions them.
    const report1 = await h.post("/v1/report", { reason: "bad output", detail: "it said a thing" }, tenantToken);
    assert.equal(report1.status, 202);
    const report1Id = ((await report1.json()) as { id: string }).id;
    const report2 = await h.post("/v1/report", { reason: "spam" }, tenantToken);
    const report2Id = ((await report2.json()) as { id: string }).id;

    const reportsRes = await fetch(h.base + "/v1/owner/reports", {
      headers: { authorization: "Bearer " + owner.token }
    });
    const reports = ((await reportsRes.json()) as {
      reports: { id: string; status: string; reporterEmail: string | null }[];
    }).reports;
    assert.equal(reports.length, 2);
    assert.ok(reports.every((r) => r.status === "open" && r.reporterEmail === "tenant@example.com"));

    const dismissed = await h.post("/v1/owner/reports/" + report1Id, { status: "dismissed" }, owner.token);
    assert.equal(dismissed.status, 200);
    assert.equal(((await dismissed.json()) as { report: { status: string } }).report.status, "dismissed");
    const actioned = await h.post("/v1/owner/reports/" + report2Id, { status: "actioned" }, owner.token);
    assert.equal(actioned.status, 200);
    assert.equal((await h.post("/v1/owner/reports/" + report2Id, { status: "bogus" }, owner.token)).status, 400);
    assert.equal((await h.post("/v1/owner/reports/nope", { status: "dismissed" }, owner.token)).status, 404);
    const openOnly = await fetch(h.base + "/v1/owner/reports?status=open", {
      headers: { authorization: "Bearer " + owner.token }
    });
    assert.equal(((await openOnly.json()) as { reports: unknown[] }).reports.length, 0);

    // Tenant has a scheduled job; suspension disables it.
    const jobRes = await h.post("/v1/jobs", {
      name: "tenant job",
      expression: "0 9 * * *",
      prompt: "say hi"
    }, tenantToken);
    assert.equal(jobRes.status, 201, await jobRes.clone().text());
    const jobId = ((await jobRes.json()) as { job: { id: string } }).job.id;

    // Self-suspend and unknown accounts are refused.
    assert.equal((await h.post("/v1/owner/accounts/" + owner.id + "/suspend", {}, owner.token)).status, 400);
    assert.equal((await h.post("/v1/owner/accounts/nope/suspend", {}, owner.token)).status, 404);
    assert.equal((await h.post("/v1/owner/accounts/" + tenant.id + "/suspend", {}, tenantToken)).status, 403);

    const suspended = await h.post("/v1/owner/accounts/" + tenant.id + "/suspend", {}, owner.token);
    assert.equal(suspended.status, 200, await suspended.clone().text());
    assert.equal(
      ((await suspended.json()) as { account: { suspended: boolean } }).account.suspended,
      true
    );

    // Existing session revoked, fresh login refused as suspended.
    assert.equal(
      (await fetch(h.base + "/v1/auth/me", {
        headers: { authorization: "Bearer " + tenantToken }
      })).status,
      401
    );
    const blockedLogin = await h.post("/v1/auth/login", {
      email: "tenant@example.com",
      password: "correct horse battery"
    });
    assert.equal(blockedLogin.status, 403);
    assert.equal(((await blockedLogin.json()) as { code?: string }).code, "account_suspended");
    const storedJob = await h.store.get<JobRecord>("jobs", jobId);
    assert.equal(storedJob?.enabled, false);
    assert.equal(storedJob?.suspendedDisabled, true);

    // Unsuspend: login works again, old token stays revoked, job re-enabled.
    const unsuspended = await h.post("/v1/owner/accounts/" + tenant.id + "/unsuspend", {}, owner.token);
    assert.equal(unsuspended.status, 200);
    assert.equal(
      (await fetch(h.base + "/v1/auth/me", {
        headers: { authorization: "Bearer " + tenantToken }
      })).status,
      401
    );
    const relogin = await h.post("/v1/auth/login", {
      email: "tenant@example.com",
      password: "correct horse battery"
    });
    assert.equal(relogin.status, 200);
    const restoredJob = await h.store.get<JobRecord>("jobs", jobId);
    assert.equal(restoredJob?.enabled, true);
    assert.equal(restoredJob?.suspendedDisabled, undefined);
  } finally {
    await h.close();
  }
});

test("accounts unit: suspended Google identity gets no session; list/setSuspended round-trip", async () => {
  const root = await mkdtemp(join(tmpdir(), "blud-suspend-unit-"));
  try {
    const accounts = new Accounts(join(root, "accounts.db"));
    const first = accounts.signInWithGoogle("first@example.com", "sub-first");
    const second = accounts.signInWithGoogle("second@example.com", "sub-second");
    assert.ok(first && second);
    const updated = accounts.setSuspended(second.account.id, true, {});
    assert.equal(updated?.suspended, true);
    assert.ok(updated?.suspendedAt);
    assert.equal(accounts.authenticate(second.token), null, "session revoked on suspend");
    assert.equal(accounts.signInWithGoogle("second@example.com", "sub-second"), null);
    assert.equal(accounts.isSuspendedIdentity("second@example.com", "sub-second"), true);
    assert.equal(accounts.isSuspended(second.account.id), true);
    assert.equal(accounts.details(second.account.id, {})?.suspended, true);
    const listed = accounts.listForOwner({}, 10, 0);
    assert.equal(listed.length, 2);
    assert.equal(listed.find((a) => a.id === first.account.id)?.isOwner, true);
    assert.equal(accounts.setSuspended("missing", true, {}), null);
    const restored = accounts.setSuspended(second.account.id, false, {});
    assert.equal(restored?.suspended, false);
    assert.equal(restored?.suspendedAt, null);
    assert.ok(accounts.signInWithGoogle("second@example.com", "sub-second"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
