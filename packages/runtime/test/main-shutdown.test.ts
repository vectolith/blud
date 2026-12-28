/**
 * main.ts shutdown, end to end: the real entry point booted as a
 * child process (echo model, temp data/workspace), an idle
 * keep-alive connection held open across SIGTERM, and the process
 * must still exit 0 promptly — the drain/flush/final-snapshot
 * sequence must not be held hostage by server.close's callback
 * waiting on that socket (requestTimeout=0, SSE/keep-alive).
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { Agent, request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

test("main shutdown: SIGTERM exits 0 promptly despite an idle keep-alive socket", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-main-shutdown-"));
  const port = await freePort();
  const mainJs = fileURLToPath(new URL("../src/main.js", import.meta.url));
  let child: ChildProcess | undefined;
  const agent = new Agent({ keepAlive: true });
  try {
    let output = "";
    child = spawn(process.execPath, [mainJs], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: dir,
        NODE_ENV: "test",
        NODE_V8_COVERAGE: "",
        BLUD_HOST: "127.0.0.1",
        BLUD_PORT: String(port),
        BLUD_API_KEY: "shutdown-test-operator-key",
        BLUD_MODEL_PROVIDER: "echo",
        BLUD_DATA_DIR: join(dir, "data"),
        BLUD_DB_PATH: join(dir, "data", "blud.db"),
        BLUD_WORKSPACE_DIR: join(dir, "workspace")
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString()));
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child?.once("exit", (code, signal) => resolve({ code, signal }))
    );

    // Wait for the listener, then make one request over a keep-alive
    // agent so an idle socket stays open in the pool.
    const deadline = Date.now() + 60_000;
    for (;;) {
      if (output.includes("blud runtime listening")) break;
      if (child.exitCode !== null) throw new Error("main exited during boot:\n" + output);
      if (Date.now() > deadline) throw new Error("main did not start in time:\n" + output);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        { host: "127.0.0.1", port, path: "/healthz", agent },
        (res) => {
          res.resume();
          res.once("end", () => resolve(res.statusCode ?? 0));
        }
      );
      req.once("error", reject);
      req.end();
    });
    assert.equal(status, 200);

    const started = Date.now();
    child.kill("SIGTERM");
    const result = await Promise.race([
      exited,
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error("no exit within 12s of SIGTERM:\n" + output)), 12_000)
      )
    ]);
    const elapsed = Date.now() - started;
    assert.equal(result.signal, null, output);
    assert.equal(result.code, 0, output);
    // Well under the 15s hard exit (and the 10s keep-alive timeout
    // the old close-callback sequence waited out).
    assert.ok(elapsed < 8_000, "shutdown took " + elapsed + "ms:\n" + output);
    assert.match(output, /shutting down on SIGTERM/);
  } finally {
    agent.destroy();
    if (child && child.exitCode === null) child.kill("SIGKILL");
    await rm(dir, { recursive: true, force: true });
  }
});
