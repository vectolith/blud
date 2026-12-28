/**
 * The streaming idle timeout: a reply stream that goes silent mid-turn
 * must abort with the idle error instead of hanging the consumer, and
 * events already received stay received.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import test from "node:test";

import { BludClient, type ReplyEvent } from "@blud/sdk";

test("replies: a stream that stalls after one delta aborts on the idle timeout", async () => {
  let requestAborted = false;
  const server: Server = createServer((req, res) => {
    req.on("aborted", () => {
      requestAborted = true;
    });
    res.on("close", () => {
      if (!res.writableEnded) requestAborted = true;
    });
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('event: delta\ndata: {"text":"partial answer"}\n\n');
      // Then silence: no heartbeat, no done, no close.
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    const client = new BludClient({
      baseUrl: "http://127.0.0.1:" + address.port,
      timeoutMs: 2000,
      retries: 0
    });
    const events: ReplyEvent[] = [];
    const started = Date.now();
    await assert.rejects(
      (async () => {
        for await (const event of client.replies("session-1", "hello")) events.push(event);
      })(),
      /blud stream idle for 2000ms/
    );
    assert.deepEqual(events, [{ type: "delta", text: "partial answer" }]);
    assert.ok(Date.now() - started < 5000, "idle timeout fired promptly");
    // The abort reaches the server: the runtime can stop the turn.
    for (let i = 0; i < 50 && !requestAborted; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(requestAborted, true);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
