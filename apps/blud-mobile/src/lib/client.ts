/**
 * The one client: @blud/sdk, plus the two things a phone needs around it.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { BludClient, type BludClientOptions } from "@blud/sdk";
import type { ChannelId } from "@blud/transport";
import { fetch as expoFetch } from "expo/fetch";
import { Platform } from "react-native";

import { ensureAbortSignalTimeout } from "./polyfills";

export interface RuntimeConfig {
  baseUrl: string;
}

/** The runtime's channel id for API clients; its own smoke test posts the same one. */
export const API_CHANNEL: ChannelId = "api";

type FetchLike = typeof fetch;


let activeStream: { controller: AbortController; generation: number } | null = null;
let streamGeneration = 0;

/**
 * The SDK takes a fetch, which is exactly the seam this app needs twice over:
 *
 * 1. React Native's global fetch has no readable response body, so replies()
 *    could not read the event stream through it. expo/fetch is Expo's WHATWG
 *    fetch and does, so it is what the client is handed.
 * 2. replies() carries the SDK's own timeout signal and takes no signal of
 *    ours, so the same wrapper keeps a controller it can abort. cancelStream()
 *    then stops the stream without a second client and without an SSE library.
 *
 * One stream at a time is the app's own rule, which is why one handle is enough.
 */
function isAuthEndpoint(input: RequestInfo | URL): boolean {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  return /\/v1\/auth\/(login|register)$/.test(url.split("?")[0] ?? url);
}

function isStreamEndpoint(input: RequestInfo | URL): boolean {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const path = url.split("?")[0] ?? url;
  return /\/v1\/chat$/.test(path) || /\/v1\/sessions\/[^/]+\/(messages|regenerate|edit)$/.test(path);
}

function makeBridgingFetch(onUnauthorized?: () => void): FetchLike {
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    const controller = new AbortController();
    // Only a streaming reply gets the shared cancel handle: stopping a
    // reply must never abort an unrelated request (session registration,
    // sign-in, settings) that happened to be in flight.
    let generation = 0;
    if (isStreamEndpoint(input)) {
      generation = ++streamGeneration;
      activeStream = { controller, generation };
    }
    const outer = init?.signal;
    const onOuterAbort = () => controller.abort();
    if (outer) {
      if (outer.aborted) controller.abort();
      else outer.addEventListener("abort", onOuterAbort, { once: true });
    }
    const pending = expoFetch(input as string, { ...init, signal: controller.signal } as never) as unknown as Promise<Response>;
    const settle = () => {
      outer?.removeEventListener("abort", onOuterAbort);
      if (generation && activeStream?.generation === generation) activeStream = null;
    };
    if (!onUnauthorized) return pending.then((r) => { settle(); return r; }, (e) => { settle(); throw e; });
    return pending.then((response) => {
      settle();
      // A 401 outside the sign-in calls means the session is gone (expired or
      // revoked): drop it so the app returns to the sign-in screen.
      if (response.status === 401 && !isAuthEndpoint(input)) onUnauthorized();
      return response;
    }, (error) => { settle(); throw error; });
  }) as FetchLike;
}

/** Generation of the in-flight streamed reply, or 0 when none is running. */
export function currentStreamGeneration(): number {
  return activeStream?.generation ?? 0;
}

/**
 * Stop the streamed reply. With a generation, only that reply is
 * stopped — a stale stop tap cannot kill a newer reply.
 */
export function cancelStream(generation?: number): void {
  if (!activeStream) return;
  if (generation !== undefined && generation !== 0 && activeStream.generation !== generation) return;
  activeStream.controller.abort();
  activeStream = null;
}

/**
 * What this device will carry, before a client is built from a URL.
 *
 * https is always accepted, and a normal certificate chain is enough: the app
 * adds no pinning and no proxy, so the platform's own TLS rules apply.
 *
 * Plain http is refused on iOS unless the user turns on "Allow plain http" in
 * Settings. app.json carries NSAppTransportSecurity with NSAllowsLocalNetworking
 * only, never NSAllowsArbitraryLoads, so a LAN runtime over http keeps working
 * while cleartext to anything else does not.
 *
 * Returns the reason, or null when the URL may be used. Empty is "not
 * configured", which is not an error.
 */
export function baseUrlProblem(baseUrl: string, allowInsecureHttp: boolean): string | null {
  const trimmed = baseUrl.trim();
  if (trimmed.length === 0) return null;

  if (/\s/.test(trimmed)) return "That server URL has spaces in it — check it and try again.";
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(trimmed)?.[1]?.toLowerCase();
  if (!scheme) return "Add the scheme: https://runtime.example:8080, or http://192.168.1.20:8080.";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "That doesn't look like a valid server URL.";
  }
  if (!parsed.hostname) return "That server URL is missing a host name.";
  if (parsed.username || parsed.password) return "Remove the username/password from the server URL.";
  if (parsed.search || parsed.hash) return "Remove the ?query or #fragment from the server URL.";
  if (scheme === "https") return null;
  if (scheme !== "http") return "A runtime URL starts with https:// or http://, not " + scheme + "://.";
  if (Platform.OS !== "ios" || allowInsecureHttp) return null;
  return 'iOS blocks a plain http runtime. Use an https:// URL, or turn on "Allow plain http" for a local one.';
}

export interface CreateClientOptions {
  allowInsecureHttp?: boolean;
  /** The signed-in session token; sent as the Bearer for every /v1 call. */
  apiKey?: string;
  /** Called when the runtime answers 401 to a call that is not sign-in itself. */
  onUnauthorized?: () => void;
}

export function createClient(config: RuntimeConfig, options?: CreateClientOptions): BludClient {
  const problem = baseUrlProblem(config.baseUrl, options?.allowInsecureHttp ?? false);
  if (problem) throw new Error(problem);
  ensureAbortSignalTimeout();
  const optionsForSdk: BludClientOptions = {
    baseUrl: config.baseUrl,
    retries: 1,
    fetch: makeBridgingFetch(options?.onUnauthorized),
    ...(options?.apiKey ? { apiKey: options.apiKey } : {})
  };
  return new BludClient(optionsForSdk);
}

