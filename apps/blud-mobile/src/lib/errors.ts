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

export function formatError(error: DescribedError): string {
  const head = [error.status, error.code]
    .filter((part) => typeof part !== "undefined" && part !== "")
    .join(" ");
  return head.length > 0 ? head + " - " + error.message : error.message;
}

export function isAbort(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "AbortError" || /abort/i.test(error.message);
}
