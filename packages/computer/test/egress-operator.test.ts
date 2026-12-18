/**
 * Lane A exec hardening: operator-only unjailed execution under
 * BLUD_ALLOW_UNJAILED=1, the egress-filtering proxy, and child-env
 * secret scrubbing across exec/run_code.
 *
 * Env mutations are scoped to this test process and restored (with
 * the cached jail probe reset), like sweep-exec-jail.test.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { connect as netConnect, type AddressInfo, type Socket } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createEgressProxy } from "@blud/computer/egress.js";
import { execCommand } from "@blud/computer/exec.js";
import {
  detectJail,
  isForbiddenChildEnvName,
  isSecretEnvName,
  jailedCommand,
  operatorOnlyUnjailedRefusal,
  resetJailProbeForTests,
  UnjailedOperatorOnlyError
} from "@blud/computer/jail.js";
import { runInSandbox } from "@blud/computer/sandbox.js";

async function withEnv<T>(
  changes: Record<string, string | undefined>,
  run: () => Promise<T>
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(changes)) {
    previous.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  resetJailProbeForTests();
  try {
    return await run();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    resetJailProbeForTests();
  }
}

async function withWorkspace(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "blud-egress-operator-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const unjailedOptIn = <T>(run: () => Promise<T>): Promise<T> =>
  withEnv({ BLUD_JAIL: "0", BLUD_ALLOW_UNJAILED: "1", NODE_ENV: "production" }, run);

test("operator-only unjailed: accounts refused, operator runs (exec + run_code)", async () => {
  await unjailedOptIn(() =>
    withWorkspace(async (dir) => {
      // Refusal helper + spawn funnel agree.
      assert.match(operatorOnlyUnjailedRefusal(false) ?? "", /only available to this blud's owner/);
      assert.match(operatorOnlyUnjailedRefusal(undefined) ?? "", /owner/);
      assert.equal(operatorOnlyUnjailedRefusal(true), undefined);
      assert.throws(
        () => jailedCommand("/bin/echo", ["hi"], { workspaceDir: dir, network: false }),
        (error: unknown) =>
          error instanceof UnjailedOperatorOnlyError && error.statusCode === 403
      );

      const refusedExec = await execCommand("echo should-not-run", {
        cwd: dir, timeoutMs: 5000, maxBytes: 4096
      });
      assert.equal(refusedExec.code, null);
      assert.equal(refusedExec.stdout, "");
      assert.match(refusedExec.stderr, /only available to this blud's owner/);
      assert.match(refusedExec.stderr, /other accounts/);

      const operatorExec = await execCommand("echo operator-ok", {
        cwd: dir, timeoutMs: 5000, maxBytes: 4096, operator: true
      });
      assert.equal(operatorExec.code, 0, operatorExec.stderr);
      assert.match(operatorExec.stdout, /operator-ok/);

      const refusedSandbox = await runInSandbox({
        code: "return 1;", functions: {}, cwd: dir, timeoutMs: 5000
      });
      assert.equal(refusedSandbox.ok, false);
      assert.match(refusedSandbox.error ?? "", /only available to this blud's owner/);

      const operatorSandbox = await runInSandbox({
        code: "return 6 * 7;", functions: {}, cwd: dir, timeoutMs: 5000, operator: true
      });
      assert.equal(operatorSandbox.ok, true, operatorSandbox.error);
      assert.equal(operatorSandbox.value, 42);
    })
  );
});

test("dev fallback without BLUD_ALLOW_UNJAILED is ungated; jail available is ungated", async () => {
  await withEnv(
    { BLUD_JAIL: "0", BLUD_ALLOW_UNJAILED: undefined, NODE_ENV: "development" },
    () =>
      withWorkspace(async (dir) => {
        assert.equal(operatorOnlyUnjailedRefusal(false), undefined);
        const result = await execCommand("echo dev-ok", {
          cwd: dir, timeoutMs: 5000, maxBytes: 4096
        });
        assert.equal(result.code, 0, result.stderr);
        assert.match(result.stdout, /dev-ok/);
      })
  );
  // With a working jail, BLUD_ALLOW_UNJAILED=1 changes nothing for
  // accounts. (Hosts without bwrap cannot exercise this branch.)
  await withEnv({ BLUD_JAIL: undefined, BLUD_ALLOW_UNJAILED: "1" }, async () => {
    if (detectJail().available) {
      assert.equal(operatorOnlyUnjailedRefusal(false), undefined);
    }
  });
});

test("child env: parent secrets never inherited, secret/proxy extras stripped, proxy vars set", async () => {
  await unjailedOptIn(() =>
    withEnv(
      {
        BLUD_API_KEY: "operator-secret",
        BLUD_BACKUP_KEY: "backup-secret",
        BLUD_MODEL_API_KEY: "model-secret",
        BLUD_GITHUB_TOKEN: "github-secret",
        SMTP_PASSWORD: "smtp-secret",
        HTTP_PROXY: "http://parent-proxy.invalid:3128",
        NO_PROXY: "127.0.0.1,169.254.169.254"
      },
      () =>
        withWorkspace(async (dir) => {
          const result = await execCommand("env", {
            cwd: dir,
            timeoutMs: 5000,
            maxBytes: 65536,
            operator: true,
            env: {
              DELIBERATE: "yes",
              BLUD_API_KEY: "planted",
              SOME_TOKEN: "planted",
              HTTP_PROXY: "http://planted.invalid:3128",
              NO_PROXY: "169.254.169.254",
              NODE_OPTIONS: "--require=/tmp/evil.js",
              LD_PRELOAD: "/tmp/evil.so"
            }
          });
          assert.equal(result.code, 0, result.stderr);
          for (const leaked of [
            "operator-secret", "backup-secret", "model-secret",
            "github-secret", "smtp-secret", "planted", "evil",
            "parent-proxy.invalid", "planted.invalid"
          ]) {
            assert.ok(!result.stdout.includes(leaked), "leaked into child env: " + leaked);
          }
          assert.match(result.stdout, /^DELIBERATE=yes$/m);
          // Egress proxy vars: loopback proxy, NO_PROXY emptied.
          assert.match(result.stdout, /^HTTP_PROXY=http:\/\/127\.0\.0\.1:\d+$/m);
          assert.match(result.stdout, /^HTTPS_PROXY=http:\/\/127\.0\.0\.1:\d+$/m);
          assert.match(result.stdout, /^http_proxy=http:\/\/127\.0\.0\.1:\d+$/m);
          assert.match(result.stdout, /^https_proxy=http:\/\/127\.0\.0\.1:\d+$/m);
          assert.match(result.stdout, /^NO_PROXY=$/m);
          assert.match(result.stdout, /^no_proxy=$/m);
        })
    )
  );
});

test("secret env name classification", () => {
  for (const name of [
    "BLUD_API_KEY", "BLUD_BACKUP_KEY", "BLUD_WORKSPACE_ENV_KEY", "SMTP_PASSWORD",
    "OPENAI_API_KEY", "GITHUB_TOKEN", "SESSION_SECRET", "DB_PASSWORD", "TLS_PRIVATE_KEY"
  ]) {
    assert.equal(isSecretEnvName(name), true, name);
    assert.equal(isForbiddenChildEnvName(name), true, name);
  }
  for (const name of ["HTTP_PROXY", "no_proxy", "NODE_OPTIONS", "LD_PRELOAD"]) {
    assert.equal(isForbiddenChildEnvName(name), true, name);
  }
  for (const name of ["PATH", "HOME", "GIT_TERMINAL_PROMPT", "PYTHONPYCACHEPREFIX", "PORT"]) {
    assert.equal(isForbiddenChildEnvName(name), false, name);
  }
});

/** Raw HTTP request through the proxy; returns the full response text. */
function rawProxyRequest(port: number, requestText: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket: Socket = netConnect({ host: "127.0.0.1", port });
    let data = "";
    socket.setTimeout(5000, () => {
      socket.destroy();
      resolve(data);
    });
    socket.once("connect", () => socket.write(requestText));
    socket.on("data", (chunk: Buffer) => {
      data += chunk.toString("utf8");
      // CONNECT success has no body; stop once headers arrive.
      if (data.includes("200 Connection Established")) {
        socket.destroy();
        resolve(data);
      }
    });
    socket.once("error", reject);
    socket.once("close", () => resolve(data));
  });
}

test("egress proxy: blocks private/loopback/metadata, allows public (CONNECT + plain HTTP)", async () => {
  const upstream = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("upstream-ok");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = (upstream.address() as AddressInfo).port;
  try {
    // Default proxy: every non-public destination refused.
    const proxy = await createEgressProxy();
    try {
      const env = proxy.env();
      assert.equal(env.HTTP_PROXY, proxy.url);
      assert.equal(env.https_proxy, proxy.url);
      assert.equal(env.NO_PROXY, "");
      assert.equal(env.no_proxy, "");

      for (const authority of [
        "127.0.0.1:" + upstreamPort,
        "10.0.0.5:443",
        "172.16.0.5:443",
        "192.168.1.5:443",
        "169.254.169.254:80",
        "[::1]:443",
        "localhost:443",
        "metadata.google.internal:80"
      ]) {
        const response = await rawProxyRequest(
          proxy.port,
          "CONNECT " + authority + " HTTP/1.1\r\nHost: " + authority + "\r\n\r\n"
        );
        assert.match(response, /^HTTP\/1\.1 403 /, authority + " -> " + response.split("\r\n")[0]);
      }

      const plainBlocked = await rawProxyRequest(
        proxy.port,
        "GET http://127.0.0.1:" + upstreamPort + "/ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"
      );
      assert.match(plainBlocked, /^HTTP\/1\.1 403 /);
      assert.ok(!plainBlocked.includes("upstream-ok"));

      const originForm = await rawProxyRequest(
        proxy.port,
        "GET / HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n"
      );
      assert.match(originForm, /^HTTP\/1\.1 400 /);
    } finally {
      await proxy.close();
    }

    // Hostname that resolves to a private address is refused even
    // though the name looks public (rebinding shape).
    const rebinding = await createEgressProxy({
      lookup: async () => [{ address: "169.254.169.254", family: 4 }]
    });
    try {
      const response = await rawProxyRequest(
        rebinding.port,
        "CONNECT public.example.com:443 HTTP/1.1\r\nHost: public.example.com:443\r\n\r\n"
      );
      assert.match(response, /^HTTP\/1\.1 403 /);
    } finally {
      await rebinding.close();
    }

    // "Public" destination (test seam: named host may resolve to
    // the local upstream) passes for both CONNECT and plain HTTP.
    const allowing = await createEgressProxy({
      lookup: async () => [{ address: "127.0.0.1", family: 4 }],
      allowPrivate: ["public.example.com"]
    });
    try {
      const connectResponse = await rawProxyRequest(
        allowing.port,
        "CONNECT public.example.com:" + upstreamPort +
          " HTTP/1.1\r\nHost: public.example.com:" + upstreamPort + "\r\n\r\n"
      );
      assert.match(connectResponse, /^HTTP\/1\.1 200 Connection Established/);

      const plain = await rawProxyRequest(
        allowing.port,
        "GET http://public.example.com:" + upstreamPort +
          "/path?q=1 HTTP/1.1\r\nHost: public.example.com:" + upstreamPort +
          "\r\nConnection: close\r\n\r\n"
      );
      assert.match(plain, /^HTTP\/1\.1 200 /);
      assert.ok(plain.includes("upstream-ok"));
    } finally {
      await allowing.close();
    }
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test("egress proxy: client vanishing mid-CONNECT does not crash the proxy", async () => {
  const proxy = await createEgressProxy({
    // Public address that will not answer quickly; the client
    // destroys its socket while the proxy is still dialling.
    lookup: async () => [{ address: "93.184.216.34", family: 4 }]
  });
  try {
    await new Promise<void>((resolve) => {
      const socket = netConnect({ host: "127.0.0.1", port: proxy.port }, () => {
        socket.write("CONNECT public.example.com:443 HTTP/1.1\r\nHost: public.example.com:443\r\n\r\n");
        socket.destroy();
        resolve();
      });
      socket.on("error", () => resolve());
    });
    // Proxy still answers afterwards.
    const response = await rawProxyRequest(
      proxy.port,
      "CONNECT 169.254.169.254:80 HTTP/1.1\r\nHost: 169.254.169.254:80\r\n\r\n"
    );
    assert.match(response, /^HTTP\/1\.1 403 /);
  } finally {
    await proxy.close();
  }
});

test("exec child curl goes through the filtering proxy (metadata blocked)", async () => {
  await unjailedOptIn(() =>
    withWorkspace(async (dir) => {
      const result = await execCommand(
        "command -v curl >/dev/null || { echo no-curl; exit 0; }; " +
          "curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://169.254.169.254/latest/meta-data/ || true",
        { cwd: dir, timeoutMs: 15000, maxBytes: 4096, operator: true, network: true }
      );
      assert.equal(result.code, 0, result.stderr);
      if (result.stdout.trim() !== "no-curl") {
        assert.equal(result.stdout.trim(), "403", "curl via proxy: " + result.stdout + result.stderr);
      }
    })
  );
});
