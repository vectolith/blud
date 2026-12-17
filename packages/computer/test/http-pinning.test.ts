import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { assertPublicHttpUrl, fetchLimited } from "@blud/computer/http.js";

interface Seen {
  method?: string;
  url?: string;
  host?: string;
  authorization?: string;
  body: string;
}

async function withServer(
  handler: (req: IncomingMessage, res: ServerResponse, seen: Seen) => void,
  run: (port: number, seen: Seen[]) => Promise<void>
): Promise<void> {
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    const entry: Seen = {
      method: req.method,
      url: req.url,
      host: req.headers.host,
      authorization: req.headers.authorization,
      body: ""
    };
    seen.push(entry);
    req.on("data", (chunk: Buffer) => (entry.body += chunk.toString("utf8")));
    req.on("end", () => handler(req, res, entry));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    await run(port, seen);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const toLocal = async () => [{ address: "127.0.0.1", family: 4 }];
const base = { timeoutMs: 5000, maxBytes: 65536 };

test("DNS pinning: a resolver returning a private address for a public name is refused", async () => {
  await withServer(
    (_req, res) => res.end("secret"),
    async (port, seen) => {
      // Rebinding shape: the name looks public, DNS answers private.
      await assert.rejects(
        fetchLimited("http://public.example:" + port + "/", { ...base, lookup: toLocal }),
        /non-public/
      );
      assert.equal(seen.length, 0, "the private server must never be dialled");
    }
  );
});

test("DNS pinning: one private address among public ones poisons the whole answer", async () => {
  await assert.rejects(
    fetchLimited("http://mixed.example/", {
      ...base,
      lookup: async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "169.254.169.254", family: 4 }
      ]
    }),
    /non-public/
  );
  await assert.rejects(
    assertPublicHttpUrl(new URL("http://mixed.example/"), {
      lookup: async () => [{ address: "10.0.0.1", family: 4 }]
    }),
    /non-public/
  );
});

test("pinned fetch reaches the validated address with the original Host header", async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("hello pinned");
    },
    async (port, seen) => {
      const result = await fetchLimited("http://public.example:" + port + "/path?q=1", {
        ...base,
        method: "POST",
        headers: { "x-test": "yes" },
        body: "payload",
        lookup: toLocal,
        allowPrivate: ["public.example"]
      });
      assert.equal(result.status, 200);
      assert.equal(result.text, "hello pinned");
      assert.equal(result.contentType, "text/plain");
      assert.equal(seen[0]?.host, "public.example:" + port);
      assert.equal(seen[0]?.method, "POST");
      assert.equal(seen[0]?.body, "payload");
      assert.equal(seen[0]?.url, "/path?q=1");
    }
  );
});

test("redirects are re-validated and re-pinned per hop", async () => {
  await withServer(
    (req, res) => {
      if (req.url === "/start") {
        res.writeHead(302, { location: "/final" });
        res.end();
      } else if (req.url === "/to-metadata") {
        res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
        res.end();
      } else {
        res.end("landed");
      }
    },
    async (port) => {
      const options = { ...base, lookup: toLocal, allowPrivate: ["public.example"] };
      const ok = await fetchLimited("http://public.example:" + port + "/start", options);
      assert.equal(ok.text, "landed");
      assert.match(ok.url, /\/final$/);
      // The allowPrivate seam names only the first host: a redirect to
      // a private literal is still refused before dialling.
      await assert.rejects(
        fetchLimited("http://public.example:" + port + "/to-metadata", options),
        /non-public/
      );
    }
  );
});

test("cross-origin redirect drops credential headers and the body on 303", async () => {
  await withServer(
    (_req, res) => res.end("second"),
    async (secondPort, secondSeen) => {
      await withServer(
        (_req, res) => {
          res.writeHead(303, { location: "http://other.example:" + secondPort + "/" });
          res.end();
        },
        async (firstPort) => {
          const result = await fetchLimited("http://public.example:" + firstPort + "/", {
            ...base,
            method: "POST",
            headers: { authorization: "Bearer secret", "content-type": "text/plain" },
            body: "payload",
            lookup: toLocal,
            allowPrivate: ["public.example", "other.example"]
          });
          assert.equal(result.text, "second");
          assert.equal(secondSeen[0]?.method, "GET");
          assert.equal(secondSeen[0]?.authorization, undefined);
          assert.equal(secondSeen[0]?.body, "");
        }
      );
    }
  );
});

test("gzip bodies are decompressed and the cap counts decompressed bytes", async () => {
  const body = "a".repeat(10000);
  await withServer(
    (_req, res) => {
      res.writeHead(200, { "content-encoding": "gzip" });
      res.end(gzipSync(body));
    },
    async (port) => {
      const options = { ...base, lookup: toLocal, allowPrivate: ["public.example"] };
      const full = await fetchLimited("http://public.example:" + port + "/", options);
      assert.equal(full.text, body);
      assert.equal(full.truncated, false);
      const capped = await fetchLimited("http://public.example:" + port + "/", {
        ...options,
        maxBytes: 100
      });
      assert.equal(capped.bytes, 100);
      assert.equal(capped.truncated, true);
    }
  );
});

test("timeout aborts a hung response", async () => {
  await withServer(
    () => {
      // Never answer.
    },
    async (port) => {
      await assert.rejects(
        fetchLimited("http://public.example:" + port + "/", {
          timeoutMs: 300,
          maxBytes: 1024,
          lookup: toLocal,
          allowPrivate: ["public.example"]
        }),
        /timed out/
      );
    }
  );
});

test("TLS: SNI and certificate identity use the hostname, validation stays on", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "blud-tls-"));
  let key: string;
  let cert: string;
  try {
    execFileSync(
      "openssl",
      [
        "req", "-x509", "-newkey", "rsa:2048", "-nodes",
        "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"),
        "-days", "1", "-subj", "/CN=pinned.example",
        "-addext", "subjectAltName=DNS:pinned.example"
      ],
      { stdio: "ignore" }
    );
    key = await readFile(join(dir, "key.pem"), "utf8");
    cert = await readFile(join(dir, "cert.pem"), "utf8");
  } catch {
    t.skip("openssl unavailable for self-signed fixture");
    await rm(dir, { recursive: true, force: true });
    return;
  }

  let sni: string | undefined;
  const server = createHttpsServer(
    {
      key,
      cert,
      SNICallback: (servername, callback) => {
        sni = servername;
        callback(null, undefined);
      }
    },
    (_req, res) => res.end("tls hello")
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    // Self-signed: a correctly validating client pinned to 127.0.0.1
    // must still refuse, and must have presented the hostname as SNI
    // (not the dialled IP).
    await assert.rejects(
      fetchLimited("https://pinned.example:" + port + "/", {
        ...base,
        lookup: toLocal,
        allowPrivate: ["pinned.example"]
      }),
      /self.signed|unable to verify|certificate/i
    );
    assert.equal(sni, "pinned.example");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
