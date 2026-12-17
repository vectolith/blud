import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildJailArgs, detectJail, execMode, sandboxMode } from "@blud/computer/jail.js";
import { execCommand } from "@blud/computer/exec.js";
import { runInSandbox } from "@blud/computer/sandbox.js";

async function withWorkspace(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "blud-jail-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("jail argv: workspace rw, /usr ro, no /etc wholesale, network only on request", async () => {
  const args = buildJailArgs({
    workspaceDir: "/srv/ws",
    network: false,
    proc: true,
    nodeExecPath: "/usr/local/bin/node"
  });
  const joined = args.join(" ");
  assert.ok(args.includes("--unshare-all"));
  assert.ok(!args.includes("--share-net"), "network must be off by default");
  assert.ok(args.includes("--die-with-parent"));
  assert.match(joined, /--ro-bind \/usr \/usr/);
  assert.match(joined, /--bind \/srv\/ws \/srv\/ws/);
  assert.match(joined, /--tmpfs \/tmp/);
  assert.match(joined, /--proc \/proc/);
  assert.ok(!joined.includes("--ro-bind /etc /etc"), "/etc must not be bound wholesale");
  assert.ok(!joined.includes("/etc/passwd"));
  // Workspace bind comes last so it wins overlaps.
  assert.ok(joined.indexOf("--bind /srv/ws") > joined.indexOf("--ro-bind /usr"));

  // A node prefix outside /usr (real dir: nonexistent prefixes are
  // deliberately not bound, bwrap would fail on them).
  const prefix = await mkdtemp(join(tmpdir(), "blud-nodeprefix-"));
  try {
    const net = buildJailArgs({
      workspaceDir: "/srv/ws",
      network: true,
      proc: false,
      nodeExecPath: join(prefix, "bin", "node"),
      extraRoBinds: ["/app/runner.mjs"]
    });
    assert.ok(net.includes("--share-net"));
    assert.ok(!net.includes("--proc"));
    assert.ok(
      net.join(" ").includes("--ro-bind " + prefix + " " + prefix),
      "node prefix outside /usr is bound ro"
    );
    assert.match(net.join(" "), /--ro-bind \/app\/runner\.mjs \/app\/runner\.mjs/);
  } finally {
    await rm(prefix, { recursive: true, force: true });
  }
});

test("mode reporting matches the probe", () => {
  const probe = detectJail();
  assert.equal(sandboxMode(), probe.available ? "bubblewrap" : "permission-model");
  assert.equal(execMode(), probe.available ? "bubblewrap" : "unjailed");
});

test("jailed exec cannot read outside the workspace, can write inside it", async (t) => {
  if (!detectJail().available) {
    t.skip("bubblewrap jail unavailable here: " + (detectJail().reason ?? "unknown"));
    return;
  }
  const outside = await mkdtemp(join(tmpdir(), "blud-outside-"));
  try {
    await writeFile(join(outside, "secret.txt"), "outside secret");
    await withWorkspace(async (dir) => {
      const read = await execCommand(
        "cat /etc/passwd; echo ---; cat " + join(outside, "secret.txt") + "; echo ---; ls /",
        { cwd: dir, timeoutMs: 10000, maxBytes: 8192 }
      );
      assert.ok(!read.stdout.includes("root:"), "/etc/passwd must be absent: " + read.stdout);
      assert.ok(!read.stdout.includes("outside secret"), "parent data must be absent");
      assert.ok(!read.stdout.includes("secret.txt"));

      const write = await execCommand("echo jailed > made.txt && cat made.txt && pwd", {
        cwd: dir,
        timeoutMs: 10000,
        maxBytes: 8192
      });
      assert.equal(write.code, 0, write.stderr);
      assert.match(write.stdout, /jailed/);
      assert.equal(await readFile(join(dir, "made.txt"), "utf8"), "jailed\n");
    });
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});

test("jailed exec has no network by default; BLUD_EXEC_NETWORK opt-in shares it", async (t) => {
  if (!detectJail().available) {
    t.skip("bubblewrap jail unavailable here: " + (detectJail().reason ?? "unknown"));
    return;
  }
  await withWorkspace(async (dir) => {
    // Connecting to a routable address must fail fast with no netns
    // route; use bash's /dev/tcp so no curl dependency is assumed.
    const probe =
      "timeout 3 bash -c 'exec 3<>/dev/tcp/1.1.1.1/443' 2>/dev/null && echo NET-OK || echo NET-BLOCKED";
    const off = await execCommand(probe, { cwd: dir, timeoutMs: 10000, maxBytes: 4096 });
    assert.match(off.stdout, /NET-BLOCKED/, off.stdout + off.stderr);

    const on = await execCommand("ip link show lo >/dev/null 2>&1 || ls /sys/class/net; echo done", {
      cwd: dir,
      timeoutMs: 10000,
      maxBytes: 4096,
      network: true
    });
    // With --share-net the host loopback is visible; without it the
    // jail's loopback is down/absent from /sys (no /sys bound at all).
    // The hard assertion is only that the command runs jailed.
    assert.equal(on.code, 0, on.stderr);
    assert.match(on.stdout, /done/);
  });
});

test("jailed run_code cannot read host files or use the network", async (t) => {
  if (!detectJail().available) {
    t.skip("bubblewrap jail unavailable here: " + (detectJail().reason ?? "unknown"));
    return;
  }
  await withWorkspace(async (dir) => {
    const attempts: [string, string][] = [
      [
        "read /etc/passwd via constructor escape",
        "const load = stash.constructor('return import(\\\"node:fs\\\")'); const fs = await load(); return fs.readFileSync('/etc/passwd', 'utf8');"
      ],
      [
        "network via constructor escape",
        "const load = stash.constructor('return import(\\\"node:net\\\")'); const net = await load(); return await new Promise((resolve) => { const s = net.connect(443, '1.1.1.1'); s.on('connect', () => resolve('connected')); s.on('error', (e) => resolve('error:' + e.code)); setTimeout(() => resolve('timeout'), 3000); });"
      ]
    ];
    for (const [label, code] of attempts) {
      const result = await runInSandbox({
        code,
        functions: { stash: async () => ({ stored: true }) },
        cwd: dir,
        timeoutMs: 15000
      });
      assert.ok(
        !(result.ok && typeof result.value === "string" && result.value.includes("root:")),
        label + " leaked /etc/passwd"
      );
      assert.notEqual(result.value, "connected", label + " reached the network");
    }

    const ok = await runInSandbox({
      code: "return 40 + 2;",
      functions: {},
      cwd: dir,
      timeoutMs: 10000
    });
    assert.equal(ok.ok, true, ok.error);
    assert.equal(ok.value, 42);
  });
});
