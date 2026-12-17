import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { Agent, EchoModel, FileStore, ToolRegistry, loadConfig } from "@blud/core";
import { SkillRegistry } from "@blud/skills";
import { ChannelRegistry } from "@blud/runtime/channel-registry.js";
import { createRuntimeServer } from "@blud/runtime/server.js";
import { Scheduler } from "@blud/core/scheduler.js";
import { buildAdapters } from "@blud/transports/adapters.js";

interface Harness {
  base: string;
  root: string;
  workspace: string;
  agent: Agent;
  sent: { email: string; code: string }[];
  close(): Promise<void>;
}

async function harness(): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "blud-workspace-api-"));
  const store = new FileStore(join(root, "store"));
  await store.init();
  const workspace = join(root, "workspace");
  const config = {
    ...loadConfig({
      BLUD_API_KEY: "operator-key",
      BLUD_DATA_DIR: root,
      BLUD_WORKSPACE_DIR: workspace,
      // Host RSS must not gate these tests (the guard itself is
      // covered in memory-bounds.test.ts); a loaded CI/dev box
      // otherwise flakes dev-server starts with 503s.
      BLUD_MEMORY_SOFT_LIMIT_MB: "0"
    }),
    dataDir: root,
    workspaceDir: workspace
  };
  const tools = new ToolRegistry();
  const skills = new SkillRegistry([]);
  const agent = new Agent({ config, store, tools, provider: new EchoModel(), skills });
  const sent: { email: string; code: string }[] = [];
  const server = createRuntimeServer({
    config,
    store,
    agent,
    tools,
    skills,
    channels: new ChannelRegistry(store),
    adapters: buildAdapters({}),
    scheduler: new Scheduler(),
    consoleDir: join(root, "console"),
    log: () => undefined,
    sendVerificationCode: async (email, code) => {
      sent.push({ email, code });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    base: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
    root,
    workspace,
    agent,
    sent,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await store.close();
      await rm(root, { recursive: true, force: true });
    }
  };
}

async function signUp(h: Harness, email: string): Promise<{ token: string; id: string }> {
  const register = await fetch(h.base + "/v1/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: "correct horse battery" })
  });
  assert.equal(register.status, 202);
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

const bearer = (token: string) => ({ authorization: "Bearer " + token });
const jsonHeaders = (token: string) => ({ ...bearer(token), "content-type": "application/json" });

async function putFile(h: Harness, token: string, path: string, content: string): Promise<Response> {
  return fetch(h.base + "/v1/workspace/file", {
    method: "PUT",
    headers: jsonHeaders(token),
    body: JSON.stringify({ path, content })
  });
}

async function terminal(
  h: Harness,
  token: string,
  body: Record<string, unknown>
): Promise<{ status: number; events: Record<string, unknown>[] }> {
  const response = await fetch(h.base + "/v1/workspace/terminal", {
    method: "POST",
    headers: jsonHeaders(token),
    body: JSON.stringify(body)
  });
  const text = await response.text();
  const events = text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  return { status: response.status, events };
}

const stdoutOf = (events: Record<string, unknown>[]): string =>
  events.filter((event) => event.type === "stdout").map((event) => String(event.data)).join("");

test("workspace files: CRUD, tree, search, traversal, symlink and cross-account guards", async () => {
  const h = await harness();
  try {
    const a = await signUp(h, "a@example.com");
    const b = await signUp(h, "b@example.com");

    // Anonymous never reaches the workspace API.
    for (const path of ["/v1/workspace/tree", "/v1/workspace/file?path=x", "/v1/workspace/env", "/v1/workspace/preview/"]) {
      assert.equal((await fetch(h.base + path)).status, 401, path);
    }
    assert.equal(
      (await fetch(h.base + "/v1/workspace/terminal", { method: "POST", body: "{}" })).status,
      401
    );

    // Create nested file, read it back, see it in the tree.
    assert.equal((await putFile(h, a.token, "src/index.ts", "export const answer = 42;\n")).status, 201);
    assert.equal((await putFile(h, a.token, "src/index.ts", "export const answer = 43;\n")).status, 200);
    await putFile(h, a.token, "README.md", "# hello needle\n");
    const got = (await (
      await fetch(h.base + "/v1/workspace/file?path=src/index.ts", { headers: bearer(a.token) })
    ).json()) as { content: string; size: number };
    assert.match(got.content, /43/);

    const tree = (await (
      await fetch(h.base + "/v1/workspace/tree?depth=2", { headers: bearer(a.token) })
    ).json()) as { entries: { path: string; type: string }[] };
    assert.ok(tree.entries.some((entry) => entry.path === "src" && entry.type === "dir"));
    assert.ok(tree.entries.some((entry) => entry.path === "src/index.ts" && entry.type === "file"));

    // Cross-account: b sees an empty workspace, a's file is a 404.
    const bTree = (await (
      await fetch(h.base + "/v1/workspace/tree", { headers: bearer(b.token) })
    ).json()) as { entries: unknown[] };
    assert.deepEqual(bTree.entries, []);
    assert.equal(
      (await fetch(h.base + "/v1/workspace/file?path=src/index.ts", { headers: bearer(b.token) })).status,
      404
    );

    // Traversal and absolute paths are refused.
    for (const evil of ["../secret", "src/../../secret", "/etc/passwd", "accounts/" + a.id + "/src/index.ts"]) {
      const response = await fetch(
        h.base + "/v1/workspace/file?path=" + encodeURIComponent(evil),
        { headers: bearer(a.token) }
      );
      assert.equal(response.status, 404, evil);
    }
    assert.equal((await putFile(h, a.token, "../escape.txt", "x")).status, 404);

    // A symlink planted in a's workspace pointing at b's file is not a route out.
    await putFile(h, b.token, "secret.txt", "b-secret");
    const aRoot = h.agent.workspaceDirFor(a.id);
    const bRoot = h.agent.workspaceDirFor(b.id);
    await symlink(join(bRoot, "secret.txt"), join(aRoot, "link.txt"));
    assert.equal(
      (await fetch(h.base + "/v1/workspace/file?path=link.txt", { headers: bearer(a.token) })).status,
      404
    );

    // Operator scope: own root only, accounts/ neither listed nor readable.
    const opTree = (await (
      await fetch(h.base + "/v1/workspace/tree", { headers: bearer("operator-key") })
    ).json()) as { entries: { name: string }[] };
    assert.ok(!opTree.entries.some((entry) => entry.name === "accounts"));
    assert.equal(
      (
        await fetch(
          h.base + "/v1/workspace/file?path=" + encodeURIComponent("accounts/" + a.id + "/README.md"),
          { headers: bearer("operator-key") }
        )
      ).status,
      404
    );

    // mkdir / rename / delete semantics.
    const mkdirRes = await fetch(h.base + "/v1/workspace/mkdir", {
      method: "POST",
      headers: jsonHeaders(a.token),
      body: JSON.stringify({ path: "docs/drafts" })
    });
    assert.equal(mkdirRes.status, 201);
    const renameRes = await fetch(h.base + "/v1/workspace/rename", {
      method: "POST",
      headers: jsonHeaders(a.token),
      body: JSON.stringify({ from: "README.md", to: "docs/README.md" })
    });
    assert.equal(renameRes.status, 200);
    // Non-empty dir delete needs recursive=1.
    assert.equal(
      (await fetch(h.base + "/v1/workspace/file?path=docs", { method: "DELETE", headers: bearer(a.token) })).status,
      409
    );
    assert.equal(
      (
        await fetch(h.base + "/v1/workspace/file?path=docs&recursive=1", {
          method: "DELETE",
          headers: bearer(a.token)
        })
      ).status,
      200
    );
    // Workspace root itself can never be deleted.
    assert.equal(
      (await fetch(h.base + "/v1/workspace/file?path=", { method: "DELETE", headers: bearer(a.token) })).status,
      400
    );

    // Binary roundtrip via base64; utf8 read of binary is a 415.
    const binary = Buffer.from([0x89, 0x50, 0x00, 0xff, 0x01]);
    const putBinary = await fetch(h.base + "/v1/workspace/file", {
      method: "PUT",
      headers: jsonHeaders(a.token),
      body: JSON.stringify({ path: "img.bin", content: binary.toString("base64"), encoding: "base64" })
    });
    assert.equal(putBinary.status, 201);
    assert.equal(
      (await fetch(h.base + "/v1/workspace/file?path=img.bin", { headers: bearer(a.token) })).status,
      415
    );
    const gotBinary = (await (
      await fetch(h.base + "/v1/workspace/file?path=img.bin&encoding=base64", { headers: bearer(a.token) })
    ).json()) as { content: string; binary: boolean };
    assert.deepEqual(Buffer.from(gotBinary.content, "base64"), binary);
    assert.equal(gotBinary.binary, true);

    // Search: plain, regex, scoped, capped shape.
    await putFile(h, a.token, "src/util.ts", "const needle = 1;\n// Needle again\n");
    const search = (await (
      await fetch(h.base + "/v1/workspace/search", {
        method: "POST",
        headers: jsonHeaders(a.token),
        body: JSON.stringify({ query: "needle" })
      })
    ).json()) as { matches: { path: string; line: number; text: string }[]; truncated: boolean };
    assert.ok(search.matches.some((match) => match.path === "src/util.ts" && match.line === 1));
    assert.ok(search.matches.some((match) => match.line === 2));
    const regexSearch = (await (
      await fetch(h.base + "/v1/workspace/search", {
        method: "POST",
        headers: jsonHeaders(a.token),
        body: JSON.stringify({ query: "answer = \\d+", regex: true, path: "src" })
      })
    ).json()) as { matches: { path: string }[] };
    assert.deepEqual(regexSearch.matches.map((match) => match.path), ["src/index.ts"]);
    assert.equal(
      (
        await fetch(h.base + "/v1/workspace/search", {
          method: "POST",
          headers: jsonHeaders(a.token),
          body: JSON.stringify({ query: "([", regex: true })
        })
      ).status,
      400
    );
    // b's search does not see a's files.
    const bSearch = (await (
      await fetch(h.base + "/v1/workspace/search", {
        method: "POST",
        headers: jsonHeaders(b.token),
        body: JSON.stringify({ query: "needle" })
      })
    ).json()) as { matches: unknown[] };
    assert.deepEqual(bSearch.matches, []);
  } finally {
    await h.close();
  }
});

test("workspace env vars: stored, never returned, injected into terminal, scoped", async () => {
  const h = await harness();
  try {
    const a = await signUp(h, "a@example.com");
    const b = await signUp(h, "b@example.com");

    const put = await fetch(h.base + "/v1/workspace/env", {
      method: "PUT",
      headers: jsonHeaders(a.token),
      body: JSON.stringify({ name: "MY_TOKEN", value: "s3cret-value" })
    });
    assert.equal(put.status, 201);
    assert.ok(!(await put.text()).includes("s3cret-value"));

    const list = (await (
      await fetch(h.base + "/v1/workspace/env", { headers: bearer(a.token) })
    ).json()) as { vars: { name: string; set: boolean; encrypted: boolean }[]; storage: string };
    assert.deepEqual(list.vars.map((entry) => entry.name), ["MY_TOKEN"]);
    assert.equal(list.vars[0]?.set, true);
    assert.equal(list.vars[0]?.encrypted, true);
    assert.ok(!JSON.stringify(list).includes("s3cret-value"));

    const bList = (await (
      await fetch(h.base + "/v1/workspace/env", { headers: bearer(b.token) })
    ).json()) as { vars: unknown[] };
    assert.deepEqual(bList.vars, []);

    // Reserved names are refused.
    for (const name of ["PATH", "HOME", "BLUD_API_KEY", "not a name"]) {
      const response = await fetch(h.base + "/v1/workspace/env", {
        method: "PUT",
        headers: jsonHeaders(a.token),
        body: JSON.stringify({ name, value: "x" })
      });
      assert.equal(response.status, 400, name);
    }

    // Injected into the terminal child; runtime env is not.
    const { events } = await terminal(h, a.token, {
      command: "printf '%s|%s' \"$MY_TOKEN\" \"${BLUD_API_KEY:-absent}\""
    });
    assert.equal(stdoutOf(events), "s3cret-value|absent");

    const removed = await fetch(h.base + "/v1/workspace/env?name=MY_TOKEN", {
      method: "DELETE",
      headers: bearer(a.token)
    });
    assert.equal(removed.status, 200);
    const after = await terminal(h, a.token, { command: "printf '%s' \"${MY_TOKEN:-gone}\"" });
    assert.equal(stdoutOf(after.events), "gone");
  } finally {
    await h.close();
  }
});

test("workspace terminal: NDJSON streaming, cwd, timeout, abort kills the command", async () => {
  const h = await harness();
  try {
    const a = await signUp(h, "a@example.com");
    await putFile(h, a.token, "sub/file.txt", "in-sub");

    const { status, events } = await terminal(h, a.token, {
      command: "echo one; cat file.txt; echo two >&2",
      cwd: "sub"
    });
    assert.equal(status, 200);
    assert.equal(events[0]?.type, "meta");
    assert.equal(events[0]?.cwd, "sub");
    // Network is withheld only inside a working jail; without one
    // (e.g. CI runners where bubblewrap is unavailable/restricted)
    // meta honestly reports network:true instead of claiming isolation.
    assert.equal(events[0]?.network, events[0]?.jailed ? false : true);
    assert.match(stdoutOf(events), /one\nin-sub/);
    assert.ok(events.some((event) => event.type === "stderr" && String(event.data).includes("two")));
    const exit = events.at(-1);
    assert.equal(exit?.type, "exit");
    assert.equal(exit?.code, 0);
    assert.equal(exit?.cwd, "sub");

    // Non-zero exit codes pass through.
    const failed = await terminal(h, a.token, { command: "exit 7" });
    assert.equal(failed.events.at(-1)?.code, 7);

    // Timeout kills and reports.
    const started = Date.now();
    const timed = await terminal(h, a.token, { command: "sleep 10", timeoutMs: 300 });
    assert.ok(Date.now() - started < 5000);
    assert.equal(timed.events.at(-1)?.timedOut, true);

    // Client abort (stop) kills the process group: the marker file
    // the command would write after sleeping never appears.
    const controller = new AbortController();
    const response = await fetch(h.base + "/v1/workspace/terminal", {
      method: "POST",
      headers: jsonHeaders(a.token),
      body: JSON.stringify({ command: "sleep 1.5; echo done > done.txt" }),
      signal: controller.signal
    });
    const reader = response.body?.getReader();
    await reader?.read(); // meta chunk: command is running
    controller.abort();
    await reader?.cancel().catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 2200));
    const done = await readFile(join(h.agent.workspaceDirFor(a.id), "done.txt"), "utf8").catch(
      () => undefined
    );
    assert.equal(done, undefined);
  } finally {
    await h.close();
  }
});

test("workspace devserver: script detection, preview proxy, logs, stop", async () => {
  const h = await harness();
  try {
    const a = await signUp(h, "a@example.com");
    const b = await signUp(h, "b@example.com");
    await putFile(
      h,
      a.token,
      "app/package.json",
      JSON.stringify({ name: "app", scripts: { dev: "node server.js", build: "true" } })
    );
    await putFile(
      h,
      a.token,
      "app/server.js",
      [
        "const http = require('node:http');",
        "const port = Number(process.env.PORT);",
        "http.createServer((req, res) => {",
        "  res.writeHead(200, { 'content-type': 'text/html' });",
        "  res.end('<h1>preview-ok ' + req.url + ' auth=' + (req.headers.authorization ?? 'none') + '</h1>');",
        "}).listen(port, '127.0.0.1', () => console.log('listening on ' + port));"
      ].join("\n")
    );

    // Preview before start is a 502, and anonymous is a 401.
    assert.equal(
      (await fetch(h.base + "/v1/workspace/preview/", { headers: bearer(a.token) })).status,
      502
    );

    const started = (await (
      await fetch(h.base + "/v1/workspace/devserver", {
        method: "POST",
        headers: jsonHeaders(a.token),
        body: JSON.stringify({ action: "start", cwd: "app" })
      })
    ).json()) as { running: boolean; port: number; command: string; scripts: Record<string, string> };
    assert.equal(started.running, true);
    assert.ok(started.port > 1024);
    assert.equal(started.command, "npm run dev");
    assert.equal(started.scripts.build, "true");

    // Poll the preview until the dev server answers. npm + node
    // cold-start under host memory pressure can take well over
    // 10s; wait up to 30s, but fail fast (with logs) if the child
    // exited instead of burning the whole deadline on 502s.
    let preview: Response | undefined;
    const deadline = Date.now() + 30_000;
    for (;;) {
      preview = await fetch(h.base + "/v1/workspace/preview/hello?x=1", { headers: bearer(a.token) });
      if (preview.status === 200) break;
      await preview.text().catch(() => undefined);
      const status = (await (
        await fetch(h.base + "/v1/workspace/devserver", {
          method: "POST",
          headers: jsonHeaders(a.token),
          body: JSON.stringify({ action: "status" })
        })
      ).json()) as { running: boolean; status?: string };
      if (!status.running || Date.now() > deadline) {
        const logs = (await (
          await fetch(h.base + "/v1/workspace/devserver/logs", { headers: bearer(a.token) })
        ).json()) as { logs: { text: string }[] };
        assert.fail(
          "dev server never answered preview (status " + (status.status ?? "?") +
            ", preview " + preview.status + "); logs: " +
            logs.logs.map((line) => line.text).join(" | ")
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    assert.equal(preview?.status, 200);
    const html = await preview?.text();
    assert.match(html ?? "", /preview-ok \/hello\?x=1/);
    // blud credentials are stripped before forwarding; response is sandboxed.
    assert.match(html ?? "", /auth=none/);
    assert.match(preview?.headers.get("content-security-policy") ?? "", /sandbox/);

    // Another account has no dev server: its preview is a 502, not a's app.
    assert.equal(
      (await fetch(h.base + "/v1/workspace/preview/", { headers: bearer(b.token) })).status,
      502
    );
    // Nor can it claim a's port with a non-listening command and have
    // the preview proxy dial a's app on that shared port.
    const claim = await fetch(h.base + "/v1/workspace/devserver", {
      method: "POST",
      headers: jsonHeaders(b.token),
      body: JSON.stringify({ action: "start", command: "sleep 30", port: started.port })
    });
    assert.equal(claim.status, 409);

    // Iframe path: bearer-minted signed preview cookie authorizes the
    // preview proxy (and only that path) without a bearer header.
    const mint = await fetch(h.base + "/v1/workspace/preview-token", {
      method: "POST",
      headers: bearer(a.token)
    });
    assert.equal(mint.status, 200);
    const cookie = (mint.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    assert.match(cookie, /^blud_preview=/);
    const viaCookie = await fetch(h.base + "/v1/workspace/preview/hello", {
      headers: { cookie }
    });
    assert.equal(viaCookie.status, 200);
    assert.match(await viaCookie.text(), /preview-ok/);
    // The cookie is worthless outside the preview path, and a forged
    // cookie is rejected.
    assert.equal(
      (await fetch(h.base + "/v1/workspace/tree", { headers: { cookie } })).status,
      401
    );
    assert.equal(
      (await fetch(h.base + "/v1/workspace/preview/", {
        headers: { cookie: "blud_preview=forged.sig" }
      })).status,
      401
    );

    // Revoking all sessions also revokes minted preview cookies.
    const mintB = await fetch(h.base + "/v1/workspace/preview-token", {
      method: "POST",
      headers: bearer(b.token)
    });
    const cookieB = (mintB.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    assert.equal(
      (await fetch(h.base + "/v1/workspace/preview/", { headers: { cookie: cookieB } })).status,
      502
    );
    await fetch(h.base + "/v1/account/sessions/revoke-all", {
      method: "POST",
      headers: jsonHeaders(b.token),
      body: JSON.stringify({})
    });
    assert.equal(
      (await fetch(h.base + "/v1/workspace/preview/", { headers: { cookie: cookieB } })).status,
      401
    );

    const logs = (await (
      await fetch(h.base + "/v1/workspace/devserver/logs", { headers: bearer(a.token) })
    ).json()) as { running: boolean; logs: { text: string }[] };
    assert.equal(logs.running, true);
    assert.ok(logs.logs.some((line) => line.text.includes("listening on")));

    const status = (await (
      await fetch(h.base + "/v1/workspace/devserver", {
        method: "POST",
        headers: jsonHeaders(a.token),
        body: JSON.stringify({ action: "status" })
      })
    ).json()) as { running: boolean; port: number };
    assert.equal(status.running, true);
    assert.equal(status.port, started.port);

    const stopped = (await (
      await fetch(h.base + "/v1/workspace/devserver", {
        method: "POST",
        headers: jsonHeaders(a.token),
        body: JSON.stringify({ action: "stop" })
      })
    ).json()) as { running: boolean };
    assert.equal(stopped.running, false);
    assert.equal(
      (await fetch(h.base + "/v1/workspace/preview/", { headers: bearer(a.token) })).status,
      502
    );
  } finally {
    await h.close();
  }
});

test("workspace git: init/status/commit/log/diff, push confirm gate, clone validation", async () => {
  const h = await harness();
  try {
    const a = await signUp(h, "dev@example.com");
    const git = async (body: Record<string, unknown>): Promise<{ status: number; body: any }> => {
      const response = await fetch(h.base + "/v1/workspace/git", {
        method: "POST",
        headers: jsonHeaders(a.token),
        body: JSON.stringify(body)
      });
      return { status: response.status, body: await response.json() };
    };

    await fetch(h.base + "/v1/workspace/mkdir", {
      method: "POST",
      headers: jsonHeaders(a.token),
      body: JSON.stringify({ path: "repo" })
    });
    // Status outside a repo is a clean 400.
    const notRepo = await git({ action: "status", path: "repo" });
    assert.equal(notRepo.status, 400);
    assert.match(notRepo.body.error, /not a git repository/);

    const init = await git({ action: "init", path: "repo" });
    assert.equal(init.status, 200, JSON.stringify(init.body));
    await putFile(h, a.token, "repo/main.txt", "hello\n");

    const status = await git({ action: "status", path: "repo" });
    assert.equal(status.status, 200);
    assert.equal(status.body.branch, "main");
    assert.equal(status.body.clean, false);
    assert.ok(
      status.body.entries.some(
        (entry: { path: string; worktree: string }) => entry.path === "main.txt" && entry.worktree === "?"
      )
    );

    const commit = await git({ action: "commit", path: "repo", message: "initial commit" });
    assert.equal(commit.status, 200, JSON.stringify(commit.body));
    assert.match(commit.body.hash, /^[0-9a-f]{40}$/);
    assert.equal(commit.body.authorEmail, "dev@example.com");

    const log = await git({ action: "log", path: "repo" });
    assert.equal(log.body.commits.length, 1);
    assert.equal(log.body.commits[0].subject, "initial commit");

    // Nothing to commit is a 409.
    assert.equal((await git({ action: "commit", path: "repo", message: "again" })).status, 409);

    await putFile(h, a.token, "repo/main.txt", "hello world\n");
    const diff = await git({ action: "diff", path: "repo" });
    assert.match(diff.body.diff, /\+hello world/);
    assert.equal(diff.body.truncated, false);

    // Push requires explicit confirmation, then a real remote.
    assert.equal((await git({ action: "push", path: "repo" })).status, 400);
    const pushNoRemote = await git({ action: "push", path: "repo", confirm: true, token: "tok-secret" });
    assert.equal(pushNoRemote.status, 400);
    assert.ok(!JSON.stringify(pushNoRemote.body).includes("tok-secret"));

    // Clone: https public only, no embedded credentials, no private hosts.
    for (const url of [
      "http://github.com/x/y.git",
      "https://user:pass@github.com/x/y.git",
      "https://localhost/x/y.git",
      "https://127.0.0.1/x/y.git",
      "https://192.168.1.10/x/y.git",
      "https://169.254.169.254/x/y.git",
      "https://[::1]/x/y.git",
      "https://[fd00::1]/x/y.git",
      "git@github.com:x/y.git"
    ]) {
      const result = await git({ action: "clone", url });
      assert.equal(result.status, 400, url);
    }
  } finally {
    await h.close();
  }
});
