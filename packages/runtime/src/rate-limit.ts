/**
 * In-memory abuse limits for the runtime HTTP surface: fixed-window rate
 * limits and a concurrent-turn gate. No dependencies; the clock is
 * injectable so limits are unit-testable without sleeping.
 *
 * State is per-process on purpose: the runtime is one process, and a
 * restart resetting counters is acceptable for abuse control (it is not
 * a billing meter). Maps are pruned so attacker-chosen keys (emails, IPs)
 * cannot grow them without bound.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */

export interface RateDecision {
  allowed: boolean;
  /** Milliseconds until the window resets; 0 when allowed. */
  retryAfterMs: number;
}

interface Window {
  count: number;
  resetAt: number;
}

/** Prune expired windows once the map passes this many keys. */
const PRUNE_THRESHOLD = 1024;

export class RateLimiter {
  private readonly windows = new Map<string, Window>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** Current count for a key without recording an attempt. */
  private current(key: string): Window | undefined {
    const window = this.windows.get(key);
    if (!window) return undefined;
    if (window.resetAt <= this.now()) {
      this.windows.delete(key);
      return undefined;
    }
    return window;
  }

  /** Would one more attempt fit under `limit` in the current window? */
  check(key: string, limit: number): RateDecision {
    const window = this.current(key);
    if (!window || window.count < limit) return { allowed: true, retryAfterMs: 0 };
    return { allowed: false, retryAfterMs: Math.max(0, window.resetAt - this.now()) };
  }

  /** Record one attempt, starting a fresh window when none is live. */
  record(key: string, windowMs: number): void {
    const window = this.current(key);
    if (window) window.count += 1;
    else this.windows.set(key, { count: 1, resetAt: this.now() + windowMs });
    if (this.windows.size > PRUNE_THRESHOLD) this.prune();
  }

  /** Check and record atomically: the common "one request" path. */
  hit(key: string, limit: number, windowMs: number): RateDecision {
    const decision = this.check(key, limit);
    if (decision.allowed) this.record(key, windowMs);
    return decision;
  }

  /** Forget a key (e.g. a successful login clears its failure count). */
  clear(key: string): void {
    this.windows.delete(key);
  }

  /** Drop every expired window. Returns how many keys remain. */
  prune(): number {
    const now = this.now();
    for (const [key, window] of this.windows) {
      if (window.resetAt <= now) this.windows.delete(key);
    }
    return this.windows.size;
  }

  /** Live key count, for tests and diagnostics. */
  get size(): number {
    return this.windows.size;
  }
}

/**
 * Concurrent-turn gate: at most `perKeyLimit` turns for one caller and
 * `globalLimit` turns overall. acquire() returns a release function, or
 * null when either cap is full. Release is idempotent.
 */
export class TurnGate {
  private readonly perKey = new Map<string, number>();
  private active = 0;

  constructor(
    private readonly globalLimit: number,
    private readonly perKeyLimit: number
  ) {}

  acquire(key: string): (() => void) | null {
    if (this.active >= this.globalLimit) return null;
    const held = this.perKey.get(key) ?? 0;
    if (held >= this.perKeyLimit) return null;
    this.active += 1;
    this.perKey.set(key, held + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      const remaining = (this.perKey.get(key) ?? 1) - 1;
      if (remaining <= 0) this.perKey.delete(key);
      else this.perKey.set(key, remaining);
    };
  }

  /** Turns currently running, for tests and diagnostics. */
  get activeTurns(): number {
    return this.active;
  }
}

/** Positive-integer env knob with a default; garbage falls back. */
export function envLimit(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
