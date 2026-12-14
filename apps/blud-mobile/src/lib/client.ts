/**
 * The one client: @blud/sdk, plus the two things a phone needs around it.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { BludClient, type BludClientOptions } from "@blud/sdk";
import type { ChannelId } from "@blud/transport";
import { fetch as expoFetch } from "expo/fetch";

export interface RuntimeConfig {
  baseUrl: string;
  apiKey: string;
}

/** The runtime's channel id for API clients; its own smoke test posts the same one. */
export const API_CHANNEL: ChannelId = "api";

type FetchLike = typeof fetch;

/**
 * @blud/sdk asks for its per-request timeout with AbortSignal.timeout(). Hermes
 * ships AbortController but not that static on every React Native version, and
 * a missing helper would throw before the first request left the device, so it
 * is defined here when it is absent.
 */
function ensureAbortSignalTimeout(): void {
  const constants = AbortSignal as unknown as { timeout?: (ms: number) => AbortSignal };
  if (typeof constants.timeout === "function") return;
  constants.timeout = (ms: number) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("blud request timed out")), ms);
    return controller.signal;
  };
}

let activeStream: AbortController | null = null;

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
const bridgingFetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const controller = new AbortController();
  activeStream = controller;
  const outer = init?.signal;
  if (outer) {
    if (outer.aborted) controller.abort();
    else outer.addEventListener("abort", () => controller.abort(), { once: true });
  }
  return expoFetch(input as string, { ...init, signal: controller.signal } as never) as unknown as Promise<Response>;
}) as FetchLike;

export function cancelStream(): void {
  if (!activeStream) return;
  activeStream.abort();
  activeStream = null;
}

export function createClient(config: RuntimeConfig): BludClient {
  ensureAbortSignalTimeout();
  const options: BludClientOptions = {
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    retries: 1,
    fetch: bridgingFetch
  };
  return new BludClient(options);
}
