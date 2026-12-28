/**
 * Coverage-to-100% for packages/computer: the error/edge branches the
 * behavioural suites do not reach — Windows-only exec paths (driven
 * through a mocked process.platform plus fake ComSpec/pwsh/taskkill
 * scripts), egress dial failures and connection caps, mid-body HTTP
 * aborts, jail probe/layout variants (fake bwrap on PATH, synthetic
 * system root), and a misbehaving sandbox runner (fake execPath).
 *
 * Every mutation (env, platform, execPath, PATH) is scoped and
 * restored; fake binaries are shell scripts in a temp workspace.
 */
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile
} from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse
} from "node:http";
import { connect as netConnect, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

import {
  createEgressProxy,
  egressProxyEnv,
  resetSharedEgressProxyForTests
} from "@blud/computer/egress.js";
import { execCommand } from "@blud/computer/exec.js";
import { writeTextFile } from "@blud/computer/fs.js";
import { assertPublicHttpUrl, fetchLimited } from "@blud/computer/http.js";
import {
  buildJailArgs,
  detectJail,
  resetJailProbeForTests,
  scrubbedPath,
  systemLayoutArgs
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
  const dir = await mkdtemp(join(tmpdir(), "blud-cov100-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Run with process.platform mocked (configurable on Node); always restored. */
async function withPlatform<T>(platform: string, run: () => Promise<T>): Promise<T> {
  const original = process.platform;
  Object.defineProperty(process, "platform", { value: platform });
  try {
    return await run();
  } finally {
    Object.defineProperty(process, "platform", { value: original });
  }
}

async function withExecPath<T>(execPath: string, run: () => Promise<T>): Promise<T> {
  const original = process.execPath;
  process.execPath = execPath;
  try {
    return await run();
  } finally {
    process.execPath = original;
  }
}

async function writeExecutable(path: string, content: string): Promise<string> {
  await writeFile(path, content);
  await chmod(path, 0o755);
  return path;
}

/** Raw request to the egress proxy; resolves with everything received. */
function rawProxyRequest(port: number, requestText: string): Promise<string> {
  return new Promise((resolve) => {
    const socket: Socket = netConnect({ host: "127.0.0.1", port });
    let data = "";
    socket.setTimeout(5000, () => {
      socket.destroy();
      resolve(data);
    });
    socket.once("connect", () => socket.write(requestText));
    socket.on("data", (chunk: Buffer) => {
      data += chunk.toString("utf8");
      if (data.includes("200 Connection Established")) {
        socket.destroy();
        resolve(data);
      }
    });
    // A reset after partial data is an expected outcome in some tests.
    socket.once("error", () => resolve(data));
    socket.once("close", () => resolve(data));
  });
}

async function withHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  run: (port: number) => Promise<void>
): Promise<void> {
  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    await run(port);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const toLocal = async () => [{ address: "127.0.0.1", family: 4 }];

// ---------------------------------------------------------------- egress

test("egress: resolver failure is a 502 for CONNECT and plain HTTP", async () => {
  const proxy = await createEgressProxy({
    lookup: async () => {
      throw new Error("dns boom");
    }
  });
  try {
    const connect = await rawProxyRequest(
      proxy.port,
      "CONNECT public.example:443 HTTP/1.1\r\nHost: public.example:443\r\n\r\n"
    );
    assert.match(connect, /^HTTP\/1\.1 502 /);
    assert.match(connect, /could not resolve destination: public\.example/);

    const plain = await rawProxyRequest(
      proxy.port,
      "GET http://public.example/ HTTP/1.1\r\nHost: public.example\r\nConnection: close\r\n\r\n"
    );
    assert.match(plain, /^HTTP\/1\.1 502 /);
    assert.match(plain, /could not resolve destination: public\.example/);
  } finally {
    await proxy.close();
  }
});

test("egress: dial falls through to the next validated address, rejects when all fail", async () => {
  await withHttpServer(
    (_req, res) => res.end("upstream-ok"),
    async (upstreamPort) => {
      // 127.0.0.2 has no listener (server bound 127.0.0.1 only), so the
      // first dial is refused and the second must be attempted.
      const fallback = await createEgressProxy({
        lookup: async () => [
          { address: "127.0.0.2", family: 4 },
          { address: "127.0.0.1", family: 4 }
        ],
        allowPrivate: ["public.example"]
      });
      try {
        const response = await rawProxyRequest(
          fallback.port,
          "CONNECT public.example:" + upstreamPort +
            " HTTP/1.1\r\nHost: public.example:" + upstreamPort + "\r\n\r\n"
        );
        assert.match(response, /^HTTP\/1\.1 200 Connection Established/);
      } finally {
        await fallback.close();
      }

      const dead = await createEgressProxy({
        lookup: async () => [{ address: "127.0.0.2", family: 4 }],
        allowPrivate: ["public.example"]
      });
      try {
        const response = await rawProxyRequest(
          dead.port,
          "CONNECT public.example:" + upstreamPort +
            " HTTP/1.1\r\nHost: public.example:" + upstreamPort + "\r\n\r\n"
        );
        assert.match(response, /^HTTP\/1\.1 502 /);
        assert.match(response, /ECONNREFUSED/);
      } finally {
        await dead.close();
      }
    }
  );
});

test("egress: connect timeout destroys the dial and answers 502", async () => {
  // A dial that never completes: injected via the connect seam because
  // real blackholed destinations are refused/intercepted by networks
  // long before the 15s timeout. Fake timers advance past it.
  class FakeSocket extends EventEmitter {
    destroyedWith: Error | undefined;
    destroy(error?: Error): this {
      this.destroyedWith = error;
      if (error) setImmediate(() => this.emit("error", error));
      return this;
    }
  }
  const fake = new FakeSocket();
  let dialOptions: { host: string; port: number; family: number } | undefined;
  let signalDialled!: () => void;
  const dialled = new Promise<void>((resolve) => {
    signalDialled = resolve;
  });
  const proxy = await createEgressProxy({
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    connect: (options) => {
      dialOptions = options;
      signalDialled();
      return fake as unknown as Socket;
    }
  });
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const responsePromise = rawProxyRequest(
      proxy.port,
      "CONNECT public.example:443 HTTP/1.1\r\nHost: public.example:443\r\n\r\n"
    );
    await dialled;
    assert.deepEqual(dialOptions, { host: "93.184.216.34", port: 443, family: 4 });
    mock.timers.tick(15_000);
    const response = await responsePromise;
    assert.match(response, /^HTTP\/1\.1 502 /);
    assert.match(response, /connect timed out/);
    assert.equal(fake.destroyedWith?.message, "connect timed out");
  } finally {
    mock.timers.reset();
    await proxy.close();
  }
});

test("egress: malformed CONNECT authority, https absolute-form, garbage bytes are 400", async () => {
  const proxy = await createEgressProxy();
  try {
    const badAuthority = await rawProxyRequest(
      proxy.port,
      "CONNECT nonsense HTTP/1.1\r\nHost: nonsense\r\n\r\n"
    );
    assert.match(badAuthority, /^HTTP\/1\.1 400 Bad Request/);

    const httpsAbsolute = await rawProxyRequest(
      proxy.port,
      "GET https://public.example/ HTTP/1.1\r\nHost: public.example\r\nConnection: close\r\n\r\n"
    );
    assert.match(httpsAbsolute, /^HTTP\/1\.1 400 /);
    assert.match(httpsAbsolute, /only http absolute-form or CONNECT/);

    // Not HTTP at all: the server's clientError handler answers 400
    // instead of crashing the hosting runtime.
    const garbage = await rawProxyRequest(proxy.port, "GARBAGE\r\n\r\n");
    assert.match(garbage, /^HTTP\/1\.1 400 Bad Request/);
  } finally {
    await proxy.close();
  }
});

test("egress: plain-HTTP upstream failure before headers is 502, after headers destroys", async () => {
  const deadPort = await closedPort();
  const refused = await createEgressProxy({
    lookup: toLocal,
    allowPrivate: ["public.example"]
  });
  try {
    const response = await rawProxyRequest(
      refused.port,
      "GET http://public.example:" + deadPort +
        "/ HTTP/1.1\r\nHost: public.example:" + deadPort + "\r\nConnection: close\r\n\r\n"
    );
    assert.match(response, /^HTTP\/1\.1 502 /);
    assert.match(response, /upstream connection failed/);
  } finally {
    await refused.close();
  }

  // Upstream sends headers + a partial body, then resets: headers are
  // already on the wire to the client, so the proxy must tear the
  // client response down rather than invent a 502 status.
  await withHttpServer(
    (req, res) => {
      res.writeHead(200, { "content-type": "text/plain", "content-length": "100" });
      res.write("partial", () => req.socket.resetAndDestroy());
    },
    async (upstreamPort) => {
      const proxy = await createEgressProxy({
        lookup: toLocal,
        allowPrivate: ["public.example"]
      });
      try {
        const response = await rawProxyRequest(
          proxy.port,
          "GET http://public.example:" + upstreamPort +
            "/ HTTP/1.1\r\nHost: public.example:" + upstreamPort +
            "\r\nConnection: close\r\n\r\n"
        );
        assert.match(response, /^HTTP\/1\.1 200 /);
        assert.ok(response.includes("partial"), response);
        assert.ok(!response.includes("502"), response);
      } finally {
        await proxy.close();
      }
    }
  );
});

test("egress: connections past the cap are destroyed, existing ones kept", async () => {
  const proxy = await createEgressProxy();
  const sockets: Socket[] = [];
  try {
    await Promise.all(
      Array.from({ length: 256 }, () =>
        new Promise<void>((resolve, reject) => {
          const socket = netConnect({ host: "127.0.0.1", port: proxy.port });
          sockets.push(socket);
          socket.once("connect", () => resolve());
          socket.once("error", reject);
        })
      )
    );
    const overflowClosed = await new Promise<boolean>((resolve) => {
      const extra = netConnect({ host: "127.0.0.1", port: proxy.port });
      const timer = setTimeout(() => {
        extra.destroy();
        resolve(false);
      }, 5000);
      extra.once("error", () => undefined);
      extra.once("close", () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    assert.equal(overflowClosed, true, "257th connection must be destroyed");
    assert.equal(sockets[0]?.destroyed, false, "held connections survive the cap");
  } finally {
    for (const socket of sockets) socket.destroy();
    await proxy.close();
  }
});

test("egress: shared proxy start failure is not cached; next call retries", async () => {
  resetSharedEgressProxyForTests();
  await assert.rejects(
    egressProxyEnv(async () => {
      throw new Error("proxy boom");
    }),
    /proxy boom/
  );
  // The failure cleared the cache, so the real start now succeeds…
  const env = await egressProxyEnv();
  assert.match(env.HTTP_PROXY ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(env.NO_PROXY, "");
  // …and the started proxy is cached: the factory is not consulted again.
  const again = await egressProxyEnv(async () => {
    throw new Error("must not be called");
  });
  assert.equal(again.HTTP_PROXY, env.HTTP_PROXY);
});

// ------------------------------------------------------------------ http

test("http: resolver failure reports could-not-resolve, not a fetch attempt", async () => {
  const lookup = async (): Promise<{ address: string; family: number }[]> => {
    throw new Error("dns boom");
  };
  await assert.rejects(
    fetchLimited("http://public.example/", { timeoutMs: 2000, maxBytes: 1024, lookup }),
    /could not resolve host: public\.example/
  );
  await assert.rejects(
    assertPublicHttpUrl(new URL("http://public.example/"), { lookup }),
    /could not resolve host: public\.example/
  );
});

test("http: every validated address refusing rejects with the connect error", async () => {
  const deadPort = await closedPort();
  await assert.rejects(
    fetchLimited("http://public.example:" + deadPort + "/", {
      timeoutMs: 5000,
      maxBytes: 1024,
      lookup: async () => [
        { address: "127.0.0.1", family: 4 },
        { address: "127.0.0.2", family: 4 }
      ],
      allowPrivate: ["public.example"]
    }),
    /ECONNREFUSED/
  );
});

test("http: cap filled exactly by one chunk truncates on the next chunk", async () => {
  await withHttpServer(
    (_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("12345");
      // Separate chunk: the cap is already exactly full when it lands.
      setTimeout(() => {
        res.write("more");
        res.end();
      }, 60);
    },
    async (port) => {
      const result = await fetchLimited("http://public.example:" + port + "/", {
        timeoutMs: 5000,
        maxBytes: 5,
        lookup: toLocal,
        allowPrivate: ["public.example"]
      });
      assert.equal(result.text, "12345");
      assert.equal(result.bytes, 5);
      assert.equal(result.truncated, true);
    }
  );
});

test("http: timeout mid-body reports the timeout, reset mid-body reports the reset", async () => {
  await withHttpServer(
    (_req, res) => {
      res.writeHead(200, { "content-type": "text/plain", "content-length": "100" });
      res.write("partial");
      // Then hang: the fetch timeout aborts mid-body.
    },
    async (port) => {
      await assert.rejects(
        fetchLimited("http://public.example:" + port + "/", {
          timeoutMs: 300,
          maxBytes: 1024,
          lookup: toLocal,
          allowPrivate: ["public.example"]
        }),
        /fetch timed out after 300ms/
      );
    }
  );

  await withHttpServer(
    (req, res) => {
      res.writeHead(200, { "content-type": "text/plain", "content-length": "100" });
      res.write("partial", () => req.socket.resetAndDestroy());
    },
    async (port) => {
      await assert.rejects(
        fetchLimited("http://public.example:" + port + "/", {
          timeoutMs: 5000,
          maxBytes: 1024,
          lookup: toLocal,
          allowPrivate: ["public.example"]
        }),
        /ECONNRESET|aborted|socket hang up/i
      );
    }
  );
});

// -------------------------------------------------------------------- fs

test("fs: failed atomic write cleans up its tmp file and rethrows", async () => {
  await withWorkspace(async (dir) => {
    await mkdir(join(dir, "a-directory"));
    // Renaming the tmp file onto an existing directory fails; the tmp
    // file must not be left behind in the workspace.
    await assert.rejects(writeTextFile(dir, "a-directory", "payload"));
    const entries = await readdir(dir);
    assert.deepEqual(entries, ["a-directory"]);
    assert.equal((await stat(join(dir, "a-directory"))).isDirectory(), true);
  });
});

// ------------------------------------------------------------------ jail

test("jail: scrubbedPath survives an unresolvable execPath and builds the win32 PATH", async () => {
  // Empty host PATH: no npm/npx dirs to add, exact system PATH.
  await withEnv({ PATH: "" }, () =>
    withExecPath("/nonexistent-dir/node", async () => {
      assert.equal(
        scrubbedPath(),
        ["/nonexistent-dir", "/usr/local/bin", "/usr/bin", "/bin"].join(delimiter)
      );
    })
  );

  // npm/npx living away from node (distro node, separate npm prefix):
  // their dirs join right after nodeBin, deduped when they coincide.
  // npm as a symlink (the usual layout) must be found, not skipped.
  await withWorkspace(async (dir) => {
    const npmDir = join(dir, "npm-bin");
    const npxDir = join(dir, "npx-bin");
    await mkdir(npmDir);
    await mkdir(npxDir);
    await writeExecutable(join(dir, "npm-real"), "#!/bin/sh\n");
    await symlink(join(dir, "npm-real"), join(npmDir, "npm"));
    await writeExecutable(join(npxDir, "npx"), "#!/bin/sh\n");
    await withEnv({ PATH: [npmDir, npxDir, npmDir].join(delimiter) }, () =>
      withExecPath("/nonexistent-dir/node", async () => {
        assert.equal(
          scrubbedPath(),
          ["/nonexistent-dir", npmDir, npxDir, "/usr/local/bin", "/usr/bin", "/bin"].join(delimiter)
        );
      })
    );
    // Both tools in one dir: the dir appears once.
    await writeExecutable(join(npmDir, "npx"), "#!/bin/sh\n");
    await withEnv({ PATH: npmDir }, () =>
      withExecPath("/nonexistent-dir/node", async () => {
        assert.equal(
          scrubbedPath(),
          ["/nonexistent-dir", npmDir, "/usr/local/bin", "/usr/bin", "/bin"].join(delimiter)
        );
      })
    );
  });

  const nodeBin = dirname(await realpath(process.execPath));
  await withEnv({ PATH: "", SystemRoot: "/opt/windows" }, () =>
    withPlatform("win32", async () => {
      assert.equal(
        scrubbedPath(),
        [nodeBin, join("/opt/windows", "System32"), "/opt/windows"].join(delimiter)
      );
    })
  );
  await withEnv({ PATH: "", SystemRoot: undefined }, () =>
    withPlatform("win32", async () => {
      assert.equal(scrubbedPath(), nodeBin);
    })
  );
  // win32 looks for the .cmd shims npm ships there.
  await withWorkspace(async (dir) => {
    await writeFile(join(dir, "npm.cmd"), "@echo off\r\n");
    await withEnv({ PATH: dir, SystemRoot: undefined }, () =>
      withPlatform("win32", async () => {
        assert.equal(scrubbedPath(), [nodeBin, dir].join(delimiter));
      })
    );
  });
});

test("jail: system layout recreates dirs as binds, symlinks as symlinks, skips absent", async () => {
  await withWorkspace(async (root) => {
    await mkdir(join(root, "bin")); // real directory
    await symlink("usr/lib", join(root, "lib")); // symlink into /usr
    await writeFile(join(root, "sbin"), "regular file"); // neither
    // lib64 absent entirely.
    assert.deepEqual(systemLayoutArgs(root), [
      "--ro-bind", join(root, "bin"), join(root, "bin"),
      "--symlink", "usr/lib", join(root, "lib")
    ]);
  });
});

test("jail: probe is Linux-only and reports fake-bwrap outcomes faithfully", async () => {
  await withPlatform("darwin", async () => {
    resetJailProbeForTests();
    try {
      const probe = detectJail();
      assert.equal(probe.available, false);
      assert.equal(probe.proc, false);
      assert.match(probe.reason ?? "", /Linux-only/);
    } finally {
      resetJailProbeForTests();
    }
  });

  await withWorkspace(async (dir) => {
    const bwrap = await writeExecutable(
      join(dir, "bwrap"),
      [
        "#!/bin/sh",
        'for a in "$@"; do',
        '  if [ "$a" = "--proc" ]; then',
        '    if [ "$FAKE_BWRAP_MODE" = "proc-ok" ]; then exit 0; else exit 1; fi',
        "  fi",
        "done",
        'if [ "$FAKE_BWRAP_MODE" = "always-fail" ]; then exit 1; fi',
        "exit 0",
        ""
      ].join("\n")
    );
    await withEnv({ PATH: dir, BLUD_JAIL: undefined }, async () => {
      process.env.FAKE_BWRAP_MODE = "proc-ok";
      resetJailProbeForTests();
      assert.deepEqual(detectJail(), { available: true, path: bwrap, proc: true });

      process.env.FAKE_BWRAP_MODE = "proc-fail";
      resetJailProbeForTests();
      assert.deepEqual(detectJail(), { available: true, path: bwrap, proc: false });

      process.env.FAKE_BWRAP_MODE = "always-fail";
      resetJailProbeForTests();
      const failed = detectJail();
      assert.equal(failed.available, false);
      assert.equal(failed.path, bwrap);
      assert.equal(failed.proc, false);
      assert.match(failed.reason ?? "", /probe failed/);
      delete process.env.FAKE_BWRAP_MODE;
    });
  });
});

test("jail: npm/npx outside /usr bind only the package root + shim symlink", async () => {
  await withWorkspace(async (dir) => {
    const binDir = join(dir, "host-bin");
    const pkgRoot = join(dir, "npm-package");
    await mkdir(binDir);
    await mkdir(join(pkgRoot, "bin"), { recursive: true });
    await writeExecutable(join(pkgRoot, "bin", "npm-cli.js"), "#!/usr/bin/env node\n");
    await writeExecutable(join(pkgRoot, "bin", "npx-cli.js"), "#!/usr/bin/env node\n");
    await symlink(join("..", "npm-package", "bin", "npm-cli.js"), join(binDir, "npm"));
    await symlink(join("..", "npm-package", "bin", "npx-cli.js"), join(binDir, "npx"));
    const args = await withEnv({ PATH: binDir }, async () =>
      buildJailArgs({ workspaceDir: dir, network: false, proc: false })
    );
    const joined = args.join(" ");
    // Package root bound once (npm and npx share it), shims recreated
    // as symlinks, and the shared host bin dir itself never bound.
    assert.equal(args.filter((arg) => arg === pkgRoot).length, 2, joined);
    assert.ok(joined.includes("--ro-bind-try " + pkgRoot + " " + pkgRoot), joined);
    assert.ok(
      joined.includes("--symlink " + join("..", "npm-package", "bin", "npm-cli.js") + " " + join(binDir, "npm")),
      joined
    );
    assert.ok(
      joined.includes("--symlink " + join("..", "npm-package", "bin", "npx-cli.js") + " " + join(binDir, "npx")),
      joined
    );
    assert.ok(!joined.includes("--ro-bind-try " + binDir), joined);

    // Non-standard layouts are left unbound, not guessed at: a plain
    // file shim, and a symlink that is not the npm cli layout.
    const plainDir = join(dir, "plain-bin");
    await mkdir(plainDir);
    await writeExecutable(join(plainDir, "npm"), "#!/bin/sh\n");
    await writeExecutable(join(dir, "other.js"), "");
    await symlink(join(dir, "other.js"), join(plainDir, "npx"));
    const plain = await withEnv({ PATH: plainDir }, async () =>
      buildJailArgs({ workspaceDir: dir, network: false, proc: false })
    );
    assert.ok(!plain.join(" ").includes(plainDir), plain.join(" "));

    // A shim resolving under /usr is already covered by the /usr bind.
    const usrDir = join(dir, "usr-bin");
    await mkdir(usrDir);
    await symlink("/usr/bin/true", join(usrDir, "npm"));
    const usr = await withEnv({ PATH: usrDir }, async () =>
      buildJailArgs({ workspaceDir: dir, network: false, proc: false })
    );
    assert.ok(!usr.join(" ").includes(usrDir), usr.join(" "));

    // No npm/npx on PATH at all: no tool binds.
    const none = await withEnv({ PATH: "" }, async () =>
      buildJailArgs({ workspaceDir: dir, network: false, proc: false })
    );
    assert.ok(!none.join(" ").includes("npm-package"), none.join(" "));
  });
});

test("jail: node binary directly under / binds the file itself, never /", async (t) => {
  if (process.platform !== "linux" || !existsSync("/etc/hosts")) {
    t.skip("needs a Linux host layout");
    return;
  }
  await withWorkspace(async (dir) => {
    // /etc/hosts stands in for a node binary at /<dir>/node: its
    // install prefix would be "/", which must never be bound; the
    // binary file itself is bound read-only instead.
    const args = buildJailArgs({
      workspaceDir: dir,
      network: false,
      proc: false,
      nodeExecPath: "/etc/hosts"
    });
    const triple = args.findIndex(
      (arg, i) =>
        arg === "--ro-bind" && args[i + 1] === "/etc/hosts" && args[i + 2] === "/etc/hosts"
    );
    assert.notEqual(triple, -1, args.join(" "));
    assert.ok(!args.includes("/"), "jail argv must never bind / itself");
  });
});

// --------------------------------------------------------------- sandbox

const FAKE_RUNNER = [
  "#!/bin/sh",
  "IFS= read -r _line || true",
  'if [ "$FAKE_SANDBOX_MODE" = "garbage-exit" ]; then',
  '  echo "this is not json"',
  '  echo "runner exploded" >&2',
  "  exit 3",
  "fi",
  'echo "this is not json"',
  "printf '{\"t\":\"done\",\"ok\":true,\"value\":{\"good\":\"%s\",\"token\":\"%s\",\"home\":\"%s\",\"proxy\":\"%s\"},\"logs\":[]}\\n' \"$GOOD\" \"${SOME_TOKEN:-absent}\" \"$HOME\" \"$HTTP_PROXY\"",
  "exit 0",
  ""
].join("\n");

const unjailedDev = <T>(run: () => Promise<T>): Promise<T> =>
  withEnv(
    { BLUD_JAIL: "0", BLUD_ALLOW_UNJAILED: undefined, NODE_ENV: "development" },
    run
  );

test("sandbox: unresolvable execPath still spawns (and reports the spawn failure)", async () => {
  await unjailedDev(() =>
    withWorkspace(async (dir) => {
      const result = await withExecPath("/nonexistent-dir/node", () =>
        runInSandbox({ code: "return 1;", functions: {}, cwd: dir, timeoutMs: 5000 })
      );
      assert.equal(result.ok, false);
      assert.match(result.error ?? "", /sandbox spawn failed/);
    })
  );
});

test("sandbox: garbage runner lines are ignored; env extras filtered, HOME pinned", async () => {
  await unjailedDev(() =>
    withWorkspace(async (dir) => {
      const fakeNode = await writeExecutable(join(dir, "fake-node"), FAKE_RUNNER);
      const result = await withExecPath(fakeNode, () =>
        runInSandbox({
          code: "return 1;",
          functions: {},
          cwd: dir,
          timeoutMs: 5000,
          env: {
            FAKE_SANDBOX_MODE: "env-echo",
            GOOD: "yes",
            SOME_TOKEN: "planted",
            HTTP_PROXY: "http://planted.invalid:3128",
            HOME: "/planted"
          }
        })
      );
      assert.equal(result.ok, true, result.error);
      const value = result.value as Record<string, string>;
      assert.equal(value.good, "yes", "allowed extra reaches the child");
      assert.equal(value.token, "absent", "secret-shaped extra is dropped");
      assert.equal(value.home, await realpath(dir), "HOME is pinned to the workspace");
      assert.match(value.proxy ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.ok(!(value.proxy ?? "").includes("planted"));
    })
  );
});

test("sandbox: runner dying with stderr reports it instead of a bare exit code", async () => {
  await unjailedDev(() =>
    withWorkspace(async (dir) => {
      const fakeNode = await writeExecutable(join(dir, "fake-node"), FAKE_RUNNER);
      const result = await withExecPath(fakeNode, () =>
        runInSandbox({
          code: "return 1;",
          functions: {},
          cwd: dir,
          timeoutMs: 5000,
          env: { FAKE_SANDBOX_MODE: "garbage-exit" }
        })
      );
      assert.equal(result.ok, false);
      assert.match(result.error ?? "", /runner exploded/);
    })
  );
});

// ------------------------------------------------------------------ exec

test("exec: timeout after the shell exited falls back to killing the child directly", async (t) => {
  if (!existsSync("/usr/bin/setsid") && !existsSync("/bin/setsid")) {
    t.skip("setsid unavailable");
    return;
  }
  await unjailedDev(() =>
    withWorkspace(async (dir) => {
      // The shell exits at once; a setsid grandchild holds the stdout
      // pipe, so the result is still pending when the 100ms timeout
      // fires — by then the shell's process group no longer exists,
      // so the group kill fails and the direct child kill is used.
      const result = await execCommand("setsid sleep 2 & exit 0", {
        cwd: dir,
        timeoutMs: 100,
        maxBytes: 4096
      });
      assert.equal(result.timedOut, true);
      assert.equal(result.code, 0);
    })
  );
});

const FAKE_COMSPEC = [
  "#!/bin/sh",
  'if [ "$FAKE_MODE" = "sleep" ]; then exec sleep 30; fi',
  "printf 'SystemRoot=%s\\n' \"$SystemRoot\"",
  "printf 'windir=%s\\n' \"$windir\"",
  "printf 'ComSpec=%s\\n' \"$ComSpec\"",
  "printf 'PATHEXT=%s\\n' \"$PATHEXT\"",
  "printf 'TEMP=%s\\n' \"$TEMP\"",
  "printf 'TMP=%s\\n' \"$TMP\"",
  "printf 'PATH=%s\\n' \"$PATH\"",
  "printf 'HOME=%s\\n' \"$HOME\"",
  ""
].join("\n");

const FAKE_PWSH = [
  "#!/bin/sh",
  'echo "pwsh $*" >> "$FAKE_KILL_LOG"',
  'if [ "$FAKE_PWSH_MODE" = "exit3" ]; then exit 3; fi',
  "pid=$(printf %s \"$4\" | sed 's/.*GetProcessById(\\([0-9][0-9]*\\)).*/\\1/')",
  'kill -9 "$pid"',
  "exit 0",
  ""
].join("\n");

const FAKE_TASKKILL = [
  "#!/bin/sh",
  'echo "taskkill $*" >> "$FAKE_KILL_LOG"',
  'if [ "$FAKE_TASKKILL_MODE" = "exit5" ]; then exit 5; fi',
  'kill -9 "$2"',
  "exit 0",
  ""
].join("\n");

test("exec win32: gates refuse unjailed runs exactly like the jail funnel", async () => {
  await withWorkspace(async (dir) => {
    const comspec = await writeExecutable(join(dir, "cmd.exe"), FAKE_COMSPEC);

    // No unjailed allowance at all (production): refused.
    await withEnv(
      {
        ComSpec: comspec,
        NODE_ENV: "production",
        BLUD_ALLOW_UNJAILED: undefined,
        BLUD_MULTI_ACCOUNT: undefined
      },
      () =>
        withPlatform("win32", async () => {
          const result = await execCommand("echo hi", {
            cwd: dir, timeoutMs: 5000, maxBytes: 4096, operator: true
          });
          assert.equal(result.code, null);
          assert.equal(result.stdout, "");
          assert.match(result.stderr, /refusing to run unjailed/);
        })
    );

    // Explicit opt-in but not operator/owner: refused.
    await withEnv(
      { ComSpec: comspec, NODE_ENV: "production", BLUD_ALLOW_UNJAILED: "1" },
      () =>
        withPlatform("win32", async () => {
          const result = await execCommand("echo hi", {
            cwd: dir, timeoutMs: 5000, maxBytes: 4096
          });
          assert.equal(result.code, null);
          assert.equal(result.stdout, "");
          assert.match(result.stderr, /only available to this blud's owner/);
        })
    );
  });
});

test("exec win32: child env carries the Windows allowlist and TMP/TEMP in the workspace", async () => {
  await withWorkspace(async (dir) => {
    const comspec = await writeExecutable(join(dir, "cmd.exe"), FAKE_COMSPEC);
    const nodeBin = dirname(await realpath(process.execPath));
    await withEnv(
      {
        ComSpec: comspec,
        SystemRoot: "/usr",
        windir: "/usr",
        PATHEXT: ".EXE;.CMD",
        NODE_ENV: "production",
        BLUD_ALLOW_UNJAILED: "1"
      },
      () =>
        withPlatform("win32", async () => {
          const result = await execCommand("echo hi", {
            cwd: dir,
            timeoutMs: 5000,
            maxBytes: 4096,
            operator: true,
            env: { FAKE_MODE: "echo" }
          });
          assert.equal(result.code, 0, result.stderr);
          assert.match(result.stdout, /^SystemRoot=\/usr$/m);
          assert.match(result.stdout, /^windir=\/usr$/m);
          assert.ok(result.stdout.includes("ComSpec=" + comspec), result.stdout);
          assert.match(result.stdout, /^PATHEXT=\.EXE;\.CMD$/m);
          const tmp = join(dir, ".tmp");
          assert.ok(result.stdout.includes("TEMP=" + tmp), result.stdout);
          assert.ok(result.stdout.includes("TMP=" + tmp), result.stdout);
          assert.ok(
            result.stdout.includes(
              "PATH=" + [nodeBin, join("/usr", "System32"), "/usr"].join(delimiter)
            ),
            result.stdout
          );
          assert.ok(result.stdout.includes("HOME=" + dir), result.stdout);
        })
    );
  });
});

test("exec win32: missing shell with a pre-aborted signal reports the spawn error", async () => {
  await withWorkspace(async (dir) => {
    await withEnv(
      {
        ComSpec: "/nonexistent/cmd.exe",
        NODE_ENV: "production",
        BLUD_ALLOW_UNJAILED: "1"
      },
      () =>
        withPlatform("win32", async () => {
          // Spawn fails (no pid) and the abort fires immediately: the
          // kill path must tolerate the pid-less child, and the async
          // spawn error must land in the result, not reject.
          const result = await execCommand("echo hi", {
            cwd: dir,
            timeoutMs: 5000,
            maxBytes: 4096,
            operator: true,
            signal: AbortSignal.abort()
          });
          assert.equal(result.code, null);
          assert.equal(result.aborted, true);
          assert.match(result.stderr, /spawn error:/);
        })
    );
  });
});

test("exec win32: process-tree kill falls pwsh -> taskkill -> direct kill", async () => {
  await withWorkspace(async (dir) => {
    const comspec = await writeExecutable(join(dir, "cmd.exe"), FAKE_COMSPEC);
    const both = join(dir, "both");
    const taskkillOnly = join(dir, "taskkill-only");
    const pwshOnly = join(dir, "pwsh-only");
    for (const bin of [both, taskkillOnly, pwshOnly]) await mkdir(bin);
    await writeExecutable(join(both, "pwsh.exe"), FAKE_PWSH);
    await writeExecutable(join(both, "taskkill.exe"), FAKE_TASKKILL);
    await writeExecutable(join(taskkillOnly, "taskkill.exe"), FAKE_TASKKILL);
    await writeExecutable(join(pwshOnly, "pwsh.exe"), FAKE_PWSH);

    const cases: {
      name: string;
      bin: string;
      pwshMode: string;
      taskkillMode: string;
      expectLog: RegExp[];
      forbidLog?: RegExp;
    }[] = [
      {
        name: "pwsh kills the tree",
        bin: both, pwshMode: "kill0", taskkillMode: "kill0",
        expectLog: [/^pwsh .*GetProcessById\(\d+\)/m],
        forbidLog: /^taskkill/m
      },
      {
        name: "pwsh fails, taskkill kills the tree",
        bin: both, pwshMode: "exit3", taskkillMode: "kill0",
        expectLog: [/^pwsh /m, /^taskkill \/pid \d+ \/t \/f$/m]
      },
      {
        // pwsh missing: its error+close pair must start taskkill only
        // once; taskkill failing then falls back to a direct kill.
        name: "pwsh missing, taskkill fails, direct kill",
        bin: taskkillOnly, pwshMode: "kill0", taskkillMode: "exit5",
        expectLog: [/^taskkill \/pid \d+ \/t \/f$/m],
        forbidLog: /^pwsh/m
      },
      {
        name: "pwsh fails, taskkill missing, direct kill",
        bin: pwshOnly, pwshMode: "exit3", taskkillMode: "kill0",
        expectLog: [/^pwsh /m],
        forbidLog: /^taskkill/m
      }
    ];

    for (const [index, kase] of cases.entries()) {
      const log = join(dir, "kill-" + index + ".log");
      await writeFile(log, "");
      await withEnv(
        {
          ComSpec: comspec,
          // /usr/bin so the pinned win32 PATH (nodeBin + System32 +
          // SystemRoot) still resolves the fake shell's `sleep`:
          // caller extras can no longer override PATH.
          SystemRoot: "/usr/bin",
          NODE_ENV: "production",
          BLUD_ALLOW_UNJAILED: "1",
          PATH: kase.bin + ":/usr/bin:/bin",
          FAKE_KILL_LOG: log,
          FAKE_PWSH_MODE: kase.pwshMode,
          FAKE_TASKKILL_MODE: kase.taskkillMode
        },
        () =>
          withPlatform("win32", async () => {
            const result = await execCommand("sleep", {
              cwd: dir,
              timeoutMs: 10000,
              maxBytes: 4096,
              operator: true,
              signal: AbortSignal.abort(),
              env: { FAKE_MODE: "sleep" }
            });
            assert.equal(result.aborted, true, kase.name);
            assert.equal(result.signal, "SIGKILL", kase.name + ": " + result.stderr);
          })
      );
      const logged = await readFile(log, "utf8");
      for (const pattern of kase.expectLog) {
        assert.match(logged, pattern, kase.name + " log: " + logged);
      }
      if (kase.forbidLog) assert.doesNotMatch(logged, kase.forbidLog, kase.name);
      if (kase.bin === taskkillOnly) {
        assert.equal(
          logged.trim().split("\n").length,
          1,
          "legacy kill must start exactly once: " + logged
        );
      }
    }
  });
});
