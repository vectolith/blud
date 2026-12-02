import { EventEmitter } from "node:events";
import type { LookupAddress } from "node:dns";
import { IncomingMessage, type RequestOptions } from "node:http";
import { Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  lookup: vi.fn<() => Promise<{ address: string; family: number }[]>>(),
  request:
    vi.fn<
      (
        url: URL,
        options: RequestOptions,
        callback: (response: IncomingMessage) => void
      ) => EventEmitter & { end(): void }
    >(),
}));

vi.mock("node:dns/promises", () => ({ lookup: mocks.lookup }));
vi.mock("node:https", () => ({ request: mocks.request }));

import { fetchPublicWebPage } from "./web-fetch";

afterEach(() => {
  vi.resetAllMocks();
});

function respond(status: number, headers: Record<string, string>, body = "") {
  mocks.request.mockImplementationOnce((_url, _options, callback) => {
    const response = new IncomingMessage(new Socket());
    response.statusCode = status;
    response.headers = headers;
    return Object.assign(new EventEmitter(), {
      end() {
        queueMicrotask(() => {
          callback(response);
          response.push(Buffer.from(body));
          response.push(null);
        });
      },
    });
  });
}

describe("public web fetch", () => {
  it.each([
    "https://127.0.0.1/",
    "https://169.254.169.254/",
    "https://[::1]/",
    "https://[::ffff:127.0.0.1]/",
    "https://192.0.2.1/",
    "https://[2001:db8::1]/",
  ])("rejects private or reserved addresses: %s", async (url) => {
    await expect(fetchPublicWebPage(url)).rejects.toThrow(
      "private or reserved addresses"
    );
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("rejects non-HTTPS and credential-bearing URLs", async () => {
    await expect(fetchPublicWebPage("http://example.com")).rejects.toThrow(
      "public HTTPS URL"
    );
    await expect(
      fetchPublicWebPage("https://user:pass@example.com")
    ).rejects.toThrow("public HTTPS URL");
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("rejects DNS answers containing any private address", async () => {
    mocks.lookup.mockResolvedValueOnce([
      { address: "8.8.8.8", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ]);
    await expect(fetchPublicWebPage("https://example.com")).rejects.toThrow(
      "private or reserved addresses"
    );
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("can abort while DNS is unresolved", async () => {
    const controller = new AbortController();
    const pending =
      Promise.withResolvers<{ address: string; family: number }[]>();
    mocks.lookup.mockReturnValueOnce(pending.promise);
    const result = fetchPublicWebPage("https://example.com", controller.signal);
    controller.abort(new Error("cancelled"));
    await expect(result).rejects.toThrow("cancelled");
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("validates every redirect destination", async () => {
    mocks.lookup.mockResolvedValueOnce([{ address: "8.8.8.8", family: 4 }]);
    respond(302, { location: "https://127.0.0.1/private" });
    await expect(fetchPublicWebPage("https://example.com")).rejects.toThrow(
      "private or reserved addresses"
    );
    expect(mocks.request).toHaveBeenCalledOnce();
  });

  it("returns bounded public text", async () => {
    mocks.lookup.mockResolvedValueOnce([{ address: "8.8.8.8", family: 4 }]);
    respond(200, { "content-type": "text/plain" }, "public content");
    await expect(
      fetchPublicWebPage("https://example.com/page")
    ).resolves.toEqual({
      url: "https://example.com/page",
      contentType: "text/plain",
      content: "public content",
      truncated: false,
    });
    const lookup = mocks.request.mock.calls[0]?.[1].lookup;
    if (!lookup) throw new Error("Expected a pinned DNS lookup.");
    expect(mocks.request.mock.calls[0]?.[1].agent).toBe(false);
    const resolved =
      vi.fn<
        (
          error: NodeJS.ErrnoException | null,
          address: string | LookupAddress[],
          family?: number
        ) => void
      >();
    lookup("example.com", { family: 4, hints: 0, all: false }, resolved);
    expect(resolved).toHaveBeenCalledExactlyOnceWith(null, "8.8.8.8", 4);
    expect(mocks.lookup).toHaveBeenCalledOnce();
  });

  it("marks long text as truncated", async () => {
    mocks.lookup.mockResolvedValueOnce([{ address: "8.8.8.8", family: 4 }]);
    respond(200, { "content-type": "text/plain" }, "x".repeat(30_001));
    const result = await fetchPublicWebPage("https://example.com");
    expect(result.truncated).toBe(true);
    expect(result.content).toHaveLength(30_000);
  });

  it("rejects oversized responses", async () => {
    mocks.lookup.mockResolvedValueOnce([{ address: "8.8.8.8", family: 4 }]);
    respond(200, { "content-type": "text/plain" }, "x".repeat(1_000_001));
    await expect(fetchPublicWebPage("https://example.com")).rejects.toThrow(
      "response is too large"
    );
  });

  it("rejects compressed responses rather than interpreting binary as text", async () => {
    mocks.lookup.mockResolvedValueOnce([{ address: "8.8.8.8", family: 4 }]);
    respond(200, {
      "content-type": "text/plain",
      "content-encoding": "gzip",
    });
    await expect(fetchPublicWebPage("https://example.com")).rejects.toThrow(
      "does not support encoded responses"
    );
  });
});
