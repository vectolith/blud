/**
 * Turning a thrown thing into something the screen can show.
 *
 * The runtime's own words are what the user gets: BludError carries a status, a
 * code and a message, and hiding any of the three would make a failed request
 * impossible to act on.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { BludError } from "@blud/sdk";

export interface DescribedError {
  status?: number;
  code?: string;
  message: string;
}

export function describeError(error: unknown): DescribedError {
  if (error instanceof BludError) {
    return { status: error.status, code: error.code, message: error.message };
  }
  if (error instanceof Error) {
    return { message: error.message };
  }
  return { message: String(error) };
}

/**
 * A stale GitHub connection the user can fix by reconnecting, when the
 * payload says so (code or message naming GitHub plus a stale/expired/
 * revoked/reconnect signal, or a GitHub 401). Screens use this to offer
 * Settings instead of a plain retry that cannot succeed.
 */
export function isGitHubReconnect(error: DescribedError): boolean {
  const haystack = ((error.code ?? "") + " " + (error.message ?? "")).toLowerCase();
  if (!haystack.includes("github")) return false;
  return (
    error.status === 401 ||
    /stale|expired|revoked|reconnect|unauthorized|bad credentials|invalid token/.test(haystack)
  );
}

export function formatError(error: DescribedError): string {
  if (isGitHubReconnect(error)) {
    return "Your GitHub connection needs refreshing — reconnect GitHub in Settings to continue.";
  }
  // Plain copy only: no status codes, provider names or stack strings.
  const message = error.message || "";
  const rawish =
    /groq|llama|gpt-|chatgpt|claude|gemini|qwen|mistral|deepseek|provider|\bmodel\b|stack|traceback|exception|sql|fetch failed|networkerror|typeerror|econn|enotfound|http\s*\d{3}|\bat\s+\w+\s*\(/i.test(message);
  if (error.status === 401) return "Session expired — sign in again.";
  if (error.status === 403) return "That isn't allowed for this account.";
  if (error.status === 404) return "That isn't available yet.";
  if (error.status === 409) return "That conflicts with something already saved — try again.";
  if (error.status === 413) return "That was too large to send.";
  if (error.status === 429) return "Too many requests — wait a moment and try again.";
  if (error.status !== undefined && error.status >= 500) return "blud hit a server hiccup — please try again.";
  if (!message || rawish || message.length > 180) return "Something went wrong — please try again.";
  return message;
}

export function isAbort(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "AbortError" || /abort/i.test(error.message);
}

/**
 * True when the request never reached the runtime: a BludError means the server
 * answered (so the connection is there), anything else thrown by fetch means it
 * did not (no network, DNS failure, the request's own timeout).
 */
export function isOffline(error: unknown): boolean {
  if (error instanceof BludError) return false;
  if (isAbort(error)) return false;
  return true;
}
