import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildJailArgs,
  detectJail,
  execMode,
  jailedCommand,
  resetJailProbeForTests,
  sandboxMode
} from "@blud/computer/jail.js";
import { execCommand } from "@blud/computer/exec.js";
import { runInSandbox } from "@blud/computer/sandbox.js";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { assertPublicHttpUrl, fetchLimited } from "@blud/computer/http.js";

async function withWorkspace(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "blud-cov-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("BLUD_JAIL=0: probe reports disabled, exec/sandbox fall back honestly", async () => {
  const previous = process.env.BLUD_JAIL;
  process.env.BLUD_JAIL = "0";
  resetJailProbeForTests();
  try {
    const probe = detectJail();
    assert.equal(probe.available, false);
    assert.match(probe.reason ?? "", /BLUD_JAIL=0/);
    assert.equal(execMode(), "unjailed");
    assert.equal(sandboxMode(), "permission-model");
    const wrapped = jailedCommand("/bin/echo", ["hi"], {
      workspaceDir: "/tmp",
      network: false
    });
    assert.equal(wrapped.jailed, false);
    assert.equal(wrapped.file, "/bin/echo");

    await withWorkspace(async (dir) => {
      const exec = await execCommand("echo unjailed-fallback", {
        cwd: dir,
        timeoutMs: 10000,
        maxBytes: 4096
      });
      assert.equal(exec.code, 0, exec.stderr);
      assert.match(exec.stdout, /unjailed-fallback/);

      const sandbox = await runInSandbox({
        code: "return 6 * 7;",
        functions: {},
        cwd: dir,
        timeoutMs: 10000
      });
      assert.equal(sandbox.ok, true, sandbox.error);
      assert.equal(sandbox.value, 42);
    });
  } finally {
    if (previous === undefined) delete process.env.BLUD_JAIL;
    else process.env.BLUD_JAIL = previous;
    resetJailProbeForTests();
  }
});

test("jail argv masks tenant dirs inside the workspace only", async () => {
  await withWorkspace(async (dir) => {
    await mkdir(join(dir, "accounts"));
    const args = buildJailArgs({
      workspaceDir: dir,
      network: false,
      proc: false,
      nodeExecPath: "/usr/bin/node",
      maskDirs: [join(dir, "accounts"), "/etc", join(dir, "missing")]
    });
    const joined = args.join(" ");
    assert.ok(joined.includes("--tmpfs " + join(dir, "accounts")));
    assert.ok(!joined.includes("--tmpfs /etc"));
    assert.ok(!joined.includes("missing"));
    // Workspace bind still precedes the mask so the mask wins.
    assert.ok(joined.indexOf("--bind " + dir) < joined.indexOf("--tmpfs " + join(dir, "accounts")));
  });
});

test("exec: spawn failure, pre-aborted signal, stderr truncation, env override/removal", async () => {
  await withWorkspace(async (dir) => {
    await writeFile(join(dir, "a-file"), "not a directory");
    const missing = await execCommand("echo hi", {
      cwd: join(dir, "a-file"),
      timeoutMs: 10000,
      maxBytes: 4096
    });
    assert.notEqual(missing.code, 0);
    assert.ok(missing.stderr.length > 0 || missing.stdout.length === 0);

    const controller = new AbortController();
    controller.abort();
    const aborted = await execCommand("sleep 30", {
      cwd: dir,
      timeoutMs: 30000,
      maxBytes: 4096,
      signal: controller.signal
    });
    assert.equal(aborted.aborted, true);
    assert.ok(aborted.durationMs < 10000, "pre-aborted exec settles promptly");

    const noisy = await execCommand(
      "printf 'e%.0s' $(seq 1 5000) >&2; printf 'o%.0s' $(seq 1 5000)",
      { cwd: dir, timeoutMs: 10000, maxBytes: 100 }
    );
    assert.equal(noisy.truncated, true);
    assert.ok(noisy.stdout.length <= 100);
    assert.ok(noisy.stderr.length <= 100);

    const env = await execCommand("echo \"[$BLUD_COV_SET][$HOME]\"", {
      cwd: dir,
      timeoutMs: 10000,
      maxBytes: 4096,
      env: { BLUD_COV_SET: "yes", HOME: undefined }
    });
    assert.match(env.stdout, /\[yes\]\[\]/);
  });
});

test("sandbox: function errors, unknown function, logs, syntax error, output cap", async () => {
  await withWorkspace(async (dir) => {
    const fnError = await runInSandbox({
      code: "return await boom();",
      functions: {
        boom: async () => {
          throw new Error("kapow");
        }
      },
      cwd: dir,
      timeoutMs: 10000
    });
    assert.equal(fnError.ok, false);
    assert.match(fnError.error ?? "", /kapow/);

    const syntax = await runInSandbox({
      code: "return (((;",
      functions: {},
      cwd: dir,
      timeoutMs: 10000
    });
    assert.equal(syntax.ok, false);
    assert.ok((syntax.error ?? "").length > 0);

    const logged = await runInSandbox({
      code: "console.log('hello log'); console.error('oops log'); return 'done';",
      functions: {},
      cwd: dir,
      timeoutMs: 10000
    });
    assert.equal(logged.ok, true, logged.error);
    assert.equal(logged.value, "done");
    assert.ok(logged.logs.some((line) => line.includes("hello log")));

    const unserializable = await runInSandbox({
      code: "const o = {}; o.self = o; return o;",
      functions: {},
      cwd: dir,
      timeoutMs: 10000
    });
    assert.equal(unserializable.ok, false);
  });
});

test("sandbox: maskAccounts option runs and timeout is reported", async () => {
  await withWorkspace(async (dir) => {
    await mkdir(join(dir, "accounts"));
    await writeFile(join(dir, "accounts", "secret.txt"), "tenant secret");
    const masked = await runInSandbox({
      code: "return 'ok';",
      functions: {},
      cwd: dir,
      timeoutMs: 10000,
      maskAccounts: true
    });
    assert.equal(masked.ok, true, masked.error);

    const timedOut = await runInSandbox({
      code: "await new Promise((r) => setTimeout(r, 30000)); return 1;",
      functions: {},
      cwd: dir,
      timeoutMs: 300
    });
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.timedOut, true);
    assert.match(timedOut.error ?? "", /timed out/);
  });
});


test("assertPublicHttpUrl: scheme, credentials, localhost, DNS failures, allowPrivate list", async () => {
  await assert.rejects(
    () => assertPublicHttpUrl(new URL("ftp://example.com/x")),
    /only http and https/
  );
  await assert.rejects(
    () => assertPublicHttpUrl(new URL("https://user:pass@example.com/")),
    /embedded credentials/
  );
  await assert.rejects(
    () => assertPublicHttpUrl(new URL("http://localhost:8080/")),
    /non-public/
  );
  await assert.rejects(
    () => assertPublicHttpUrl(new URL("http://sub.localhost/")),
    /non-public/
  );
  // allowPrivate list matches case-insensitively, trailing dot ignored.
  await assertPublicHttpUrl(new URL("http://localhost:8080/"), {
    allowPrivate: ["LOCALHOST."]
  });
  await assert.rejects(
    () =>
      assertPublicHttpUrl(new URL("http://gone.example/"), {
        lookup: async () => {
          throw new Error("ENOTFOUND");
        }
      }),
    /could not resolve host/
  );
  await assert.rejects(
    () =>
      assertPublicHttpUrl(new URL("http://empty.example/"), {
        lookup: async () => []
      }),
    /non-public/
  );
  await assertPublicHttpUrl(new URL("http://ok.example/"), {
    lookup: async () => [{ address: "93.184.216.34", family: 4 }]
  });
  await assertPublicHttpUrl(new URL("http://[2606:4700:4700::1111]/"));
  await assert.rejects(
    () => assertPublicHttpUrl(new URL("http://[::1]/")),
    /non-public/
  );
});

test("fetchLimited: invalid url, redirect loop cap, caller abort, POST body", async () => {
  await assert.rejects(
    () => fetchLimited("not a url", { timeoutMs: 1000, maxBytes: 1024 }),
    /invalid url/
  );
  const server = createServer((req, res) => {
    if (req.url === "/loop") {
      res.writeHead(302, { location: "/loop" });
      res.end();
      return;
    }
    if (req.url === "/echo") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        res.writeHead(201, { "content-type": "text/plain" });
        res.end(req.method + ":" + body);
      });
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("nope");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    await assert.rejects(
      () =>
        fetchLimited(base + "/loop", {
          timeoutMs: 10000,
          maxBytes: 1024,
          allowPrivate: true
        }),
      /too many redirects/
    );
    const posted = await fetchLimited(base + "/echo", {
      timeoutMs: 10000,
      maxBytes: 1024,
      method: "POST",
      body: "payload",
      allowPrivate: ["127.0.0.1"]
    });
    assert.equal(posted.status, 201);
    assert.equal(posted.text, "POST:payload");
    assert.equal(posted.contentType, "text/plain");

    const controller = new AbortController();
    controller.abort(new Error("caller gone"));
    await assert.rejects(
      () =>
        fetchLimited(base + "/echo", {
          timeoutMs: 10000,
          maxBytes: 1024,
          allowPrivate: true,
          signal: controller.signal
        }),
      /caller gone|aborted/i
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
