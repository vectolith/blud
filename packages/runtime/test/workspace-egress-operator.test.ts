/**
 * Lane A exec hardening at the workspace routes: under
 * BLUD_ALLOW_UNJAILED=1 with no bubblewrap jail, terminal/dev-server/
 * git are operator-only (403 for signed-in accounts), and terminal
 * children get a scrubbed env (no runtime secrets) plus egress
 * proxy vars. WorkspaceApi is driven directly with mock req/res so
 * the test does not depend on the full server.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server } from "node:net";
import test from "node:test";

import { resetSharedEgressProxyForTests } from "@blud/computer/egress.js";
import { resetJailProbeForTests } from "@blud/computer/jail.js";
import { WorkspaceApi, type WorkspacePrincipal } from "@blud/runtime/workspace.js";

interface MockResponse {
  status: number;
  text: string;
}

async function call(
  api: WorkspaceApi,
  path: string,
  who: WorkspacePrincipal,
  body: Record<string, unknown>,
  method = "POST"
): Promise<MockResponse> {
  const payload = Buffer.from(JSON.stringify(body));
  const req = {
    method,
    headers: { "content-length": String(payload.length) },
    socket: {},
    async *[Symbol.asyncIterator]() {
      yield payload;
    },
    on: () => undefined,
    off: () => undefined
  };
  let status = 0;
  let text = "";
  const res = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead(code: number) {
      status = code;
      this.headersSent = true;
      return this;
    },
    setHeader: () => undefined,
    on: () => undefined,
    off: () => undefined,
    write(chunk: string) {
      text += chunk;
      return true;
    },
    end(chunk?: string) {
      if (chunk) text += chunk;
      this.writableEnded = true;
    }
  };
  const url = new URL("http://localhost" + path);
  const handled = await api.handle(
    req as never,
    res as never,
    url,
    path,
    who
  );
  assert.equal(handled, true);
  return { status, text };
}

async function withUnjailedOptIn<T>(run: () => Promise<T>): Promise<T> {
  const names = ["BLUD_JAIL", "BLUD_ALLOW_UNJAILED", "NODE_ENV"] as const;
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  process.env.BLUD_JAIL = "0";
  process.env.BLUD_ALLOW_UNJAILED = "1";
  process.env.NODE_ENV = "production";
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

async function harness(run: (api: WorkspaceApi, root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "blud-workspace-egress-"));
  const operatorRoot = join(root, "workspace");
  await mkdir(join(operatorRoot, "accounts", "acct-1"), { recursive: true });
  const records: Record<string, unknown>[] = [];
  const api = new WorkspaceApi({
    store: {
      list: async () => records,
      put: async (_table: string, record: Record<string, unknown>) => {
        records.push(record);
      },
      remove: async () => undefined
    } as never,
    workspaceDirFor: (accountId?: string) =>
      accountId ? join(operatorRoot, "accounts", accountId) : operatorRoot,
    env: { BLUD_MEMORY_SOFT_LIMIT_MB: "0" },
    apiKey: "operator-secret-key",
    log: () => undefined
  });
  try {
    await run(api, root);
  } finally {
    api.shutdown();
    await rm(root, { recursive: true, force: true });
  }
}

const account: WorkspacePrincipal = {
  kind: "account",
  account: { id: "acct-1", email: "tenant@example.com" }
};
const operator: WorkspacePrincipal = { kind: "operator" };

test("workspace terminal/devserver/git: 403 for accounts unjailed, operator allowed", async () => {
  await withUnjailedOptIn(() =>
    harness(async (api) => {
      const terminal = await call(api, "/v1/workspace/terminal", account, {
        command: "echo should-not-run"
      });
      assert.equal(terminal.status, 403, terminal.text);
      assert.match(terminal.text, /owner/);
      assert.ok(!terminal.text.includes("should-not-run\\n"));

      const devserver = await call(api, "/v1/workspace/devserver", account, {
        action: "start",
        command: "sleep 5"
      });
      assert.equal(devserver.status, 403, devserver.text);

      const gitPush = await call(api, "/v1/workspace/git", account, {
        action: "push",
        confirm: true,
        token: "tenant-token"
      });
      assert.equal(gitPush.status, 403, gitPush.text);
      assert.ok(!gitPush.text.includes("tenant-token"));

      const gitStatus = await call(api, "/v1/workspace/git", account, {
        action: "status"
      });
      assert.equal(gitStatus.status, 403, gitStatus.text);

      // Operator terminal still runs unjailed.
      const operatorTerminal = await call(api, "/v1/workspace/terminal", operator, {
        command: "echo operator-ok"
      });
      assert.equal(operatorTerminal.status, 200, operatorTerminal.text);
      assert.match(operatorTerminal.text, /operator-ok/);
    })
  );
});

test("workspace terminal env: no runtime secrets, egress proxy vars, pinned PATH/HOME", async () => {
  const names = ["BLUD_API_KEY", "BLUD_BACKUP_KEY", "SMTP_PASSWORD", "BLUD_MODEL_API_KEY"] as const;
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  process.env.BLUD_API_KEY = "operator-secret";
  process.env.BLUD_BACKUP_KEY = "backup-secret";
  process.env.SMTP_PASSWORD = "smtp-secret";
  process.env.BLUD_MODEL_API_KEY = "model-secret";
  try {
    await withUnjailedOptIn(() =>
      harness(async (api) => {
        const result = await call(api, "/v1/workspace/terminal", operator, {
          command: "env"
        });
        assert.equal(result.status, 200, result.text);
        for (const leaked of ["operator-secret", "backup-secret", "smtp-secret", "model-secret"]) {
          assert.ok(!result.text.includes(leaked), "leaked into terminal env: " + leaked);
        }
        assert.match(result.text, /HTTP_PROXY=http:\/\/127\.0\.0\.1:\d+/);
        assert.match(result.text, /https_proxy=http:\/\/127\.0\.0\.1:\d+/);
        // NDJSON-escaped: NO_PROXY= followed by the line break escape.
        assert.match(result.text, /NO_PROXY=\\n/);
        assert.match(result.text, /PATH=\/[^"]*\/usr\/bin/);
      })
    );
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("workspace project env: proxy vars are reserved (case-insensitive)", async () => {
  await harness(async (api) => {
    for (const name of ["HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy", "NODE_USE_ENV_PROXY"]) {
      const result = await call(
        api,
        "/v1/workspace/env",
        account,
        { name, value: "http://planted.invalid:3128" },
        "PUT"
      );
          assert.equal(result.status, 400, name + " -> " + result.text);
          assert.match(result.text, /reserved/);
        }
      });
    });

test("workspace terminal: egress proxy unavailable fails closed with 503", async () => {
  await withUnjailedOptIn(() =>
    harness(async (api) => {
      const originalListen = Server.prototype.listen;
      (Server.prototype as unknown as { listen: (...args: unknown[]) => Server }).listen =
        function (this: Server, ..._args: unknown[]): Server {
          process.nextTick(() => this.emit("error", new Error("listen stub: no sockets")));
          return this;
        };
      resetSharedEgressProxyForTests();
      try {
        const result = await call(api, "/v1/workspace/terminal", operator, {
          command: "echo should-not-run"
        });
        assert.equal(result.status, 503, result.text);
        assert.match(result.text, /network safety filter isn't available/);
        assert.ok(!result.text.includes("should-not-run\\\\n"));
      } finally {
        Server.prototype.listen = originalListen;
        resetSharedEgressProxyForTests();
      }
    })
  );
});
