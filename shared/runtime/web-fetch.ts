import { lookup } from "node:dns/promises";
import { request, type RequestOptions } from "node:https";
import { isIP, type TcpNetConnectOpts } from "node:net";
import ipaddr from "ipaddr.js";

const maximumBytes = 1_000_000;
const maximumCharacters = 30_000;
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const globalIpv6 = ipaddr.parseCIDR("2000::/3");

function publicAddress(address: string) {
  if (!ipaddr.isValid(address)) return false;
  const parsed = ipaddr.parse(address);
  if (parsed.range() !== "unicast") return false;
  return parsed.kind() !== "ipv6" || parsed.match(globalIpv6);
}

function publicUrl(input: string) {
  const url = new URL(input);
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error(
      "Web fetch requires a public HTTPS URL without credentials."
    );
  }
  return url;
}

async function resolvePublicAddresses(hostname: string, signal: AbortSignal) {
  const literalFamily = isIP(hostname);
  if (literalFamily) return [{ address: hostname, family: literalFamily }];
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const cancelled = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new Error("Web fetch was cancelled.")
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([
      lookup(hostname, { all: true, order: "verbatim" }),
      cancelled,
    ]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

async function fetchPage(url: URL, signal: AbortSignal) {
  const hostname = url.hostname.replace(/^\[|\]$/gu, "");
  const addresses = await resolvePublicAddresses(hostname, signal);
  signal.throwIfAborted();
  if (
    addresses.length === 0 ||
    addresses.some(({ address }) => !publicAddress(address))
  ) {
    throw new Error("Web fetch cannot access private or reserved addresses.");
  }
  const address = addresses[0];
  if (!address) throw new Error("Web fetch could not resolve the hostname.");

  return new Promise<{
    status: number;
    location: string | undefined;
    contentType: string;
    body: string;
    truncated: boolean;
  }>((resolve, reject) => {
    const options = {
      signal,
      agent: false,
      autoSelectFamily: false,
      lookup: (_host, _options, callback) => {
        callback(null, address.address, address.family);
      },
      headers: {
        accept: "text/html, text/plain, application/json;q=0.9, */*;q=0.1",
        "accept-encoding": "identity",
        "user-agent": "BLUD web fetch",
      },
    } satisfies RequestOptions & Pick<TcpNetConnectOpts, "autoSelectFamily">;
    const req = request(url, options, (response) => {
      const status = response.statusCode ?? 0;
      const location = response.headers.location;
      const contentType = response.headers["content-type"] ?? "";
      const contentEncoding = response.headers["content-encoding"];
      if (redirectStatuses.has(status) && location) {
        response.destroy();
        resolve({
          status,
          location,
          contentType,
          body: "",
          truncated: false,
        });
        return;
      }
      if (contentEncoding && contentEncoding.toLowerCase() !== "identity") {
        response.destroy();
        reject(new Error("Web fetch does not support encoded responses."));
        return;
      }
      if (
        contentType &&
        !/^(?:text\/|application\/(?:json|xml|xhtml\+xml))/iu.test(contentType)
      ) {
        response.destroy();
        reject(new Error("Web fetch only supports text responses."));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maximumBytes) {
          response.destroy(new Error("Web fetch response is too large."));
          return;
        }
        chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({
          status,
          location,
          contentType,
          body: text.slice(0, maximumCharacters),
          truncated: text.length > maximumCharacters,
        });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

export async function fetchPublicWebPage(
  input: string,
  abortSignal?: AbortSignal
) {
  const timeout = AbortSignal.timeout(30_000);
  const signal = abortSignal
    ? AbortSignal.any([abortSignal, timeout])
    : timeout;
  let url = publicUrl(input);
  /* oxlint-disable eslint/no-await-in-loop -- Each redirect must be validated before the next request. */
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    const response = await fetchPage(url, signal);
    if (redirectStatuses.has(response.status) && response.location) {
      if (redirects === 5)
        throw new Error("Web fetch exceeded the redirect limit.");
      url = publicUrl(new URL(response.location, url).href);
      continue;
    }
    /* oxlint-enable eslint/no-await-in-loop */
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`Web fetch failed (${String(response.status)}).`);
    }
    return {
      url: url.href,
      contentType: response.contentType,
      content: response.body,
      truncated: response.truncated,
    };
  }
  throw new Error("Web fetch exceeded the redirect limit.");
}
