/**
 * Abuse limits for the runtime HTTP surface: fixed-window rate limits
 * and a concurrent-turn gate. No dependencies; the clock is injectable
 * so limits are unit-testable without sleeping.
 *
 * Rate-limit windows persist in the runtime store when a backend is
 * attached via init() (see persistent-state.ts): counts are written
 * through on every record and unexpired windows reload on startup, so
 * restarting the process no longer resets an attacker's budget (login
 * attempts, registration, code resends). The in-memory map stays the
 * fast path and the atomicity point. Keys are hashed before they reach
 * either map or store — they embed emails and IPs, which do not need
 * to sit in plaintext in the database. Windows are pruned on load and
 * periodically, and the key count is capped so attacker-chosen keys
 * cannot grow memory or the table without bound.
 *
 * The concurrent-turn gate stays in-memory: it counts turns running in
 * this process, which a restart legitimately resets.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import {
  StateWriter,
  stateKeyId,
  type PersistedEntry,
  type StateBackend
} from "./persistent-state.js";

export interface RateDecision {
  allowed: boolean;
  /** Milliseconds until the window resets; 0 when allowed. */
  retryAfterMs: number;
}

export interface RateLimitEntry extends PersistedEntry {
  kind: "rate";
  count: number;
  /** Epoch ms when the window resets (also the entry's expiry). */
  resetAt: number;
}

interface Window {
  count: number;
  resetAt: number;
}

const KIND = "rate";
/** Prune expired windows once the map passes this many keys. */
const PRUNE_THRESHOLD = 1024;
/** Hard cap on live windows; earliest-resetting evicted first. */
const MAX_KEYS = 10_000;
/** How often expired windows are swept from memory and the store. */
const PRUNE_INTERVAL_MS = 60 * 1000;

export class RateLimiter {
  private readonly windows = new Map<string, Window>();
  private readonly now: () => number;
  private backend: StateBackend<RateLimitEntry> | undefined;
  private readonly writer: StateWriter;
  private initPromise: Promise<void> | undefined;
  private pruneTimer: ReturnType<typeof setInterval> | undefined;
  private closed = false;

  constructor(now: () => number = Date.now, onPersistError?: (error: unknown) => void) {
    this.now = now;
    this.writer = new StateWriter(onPersistError);
  }

  /**
   * Attach the durable backend and load unexpired windows. Expired
   * rows are removed from the store. A window already recorded in
   * memory before init finished merges by taking the later reset and
   * the higher count (the server gates requests on init, so this is
   * only a belt-and-braces path). Idempotent. Rejects only when the
   * load itself fails — callers log and continue in-memory.
   */
  init(backend: StateBackend<RateLimitEntry>): Promise<void> {
    if (this.initPromise) {
      // Reused after close() (a second server sharing this instance):
      // the backend and loaded windows stand, just restart the sweeper.
      this.closed = false;
      if (!this.pruneTimer) {
        this.pruneTimer = setInterval(() => this.prune(), PRUNE_INTERVAL_MS);
        this.pruneTimer.unref?.();
      }
      return this.initPromise;
    }
    this.backend = backend;
    this.initPromise = (async () => {
      const entries = await backend.load();
      const now = this.now();
      for (const entry of entries) {
        if (
          typeof entry.count !== "number" ||
          typeof entry.resetAt !== "number" ||
          entry.resetAt <= now
        ) {
          this.writer.write(() => backend.remove(entry.id));
          continue;
        }
        const existing = this.windows.get(entry.id);
        if (!existing || existing.resetAt <= now) {
          this.windows.set(entry.id, { count: entry.count, resetAt: entry.resetAt });
        } else {
          existing.count = Math.max(existing.count, entry.count);
          existing.resetAt = Math.max(existing.resetAt, entry.resetAt);
        }
      }
      this.enforceCap();
      if (!this.closed) {
        this.pruneTimer = setInterval(() => this.prune(), PRUNE_INTERVAL_MS);
        this.pruneTimer.unref?.();
      }
    })();
    return this.initPromise;
  }

  /** Resolve when every queued store write has landed. */
  flush(): Promise<void> {
    return this.writer.flush();
  }

  /** Stop the prune timer and flush pending writes. */
  async close(): Promise<void> {
    this.closed = true;
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    this.pruneTimer = undefined;
    await this.flush();
  }

  /** Current window for a hashed id without recording an attempt. */
  private current(id: string): Window | undefined {
    const window = this.windows.get(id);
    if (!window) return undefined;
    if (window.resetAt <= this.now()) {
      this.forget(id);
      return undefined;
    }
    return window;
  }

  /** Would one more attempt fit under `limit` in the current window? */
  check(key: string, limit: number): RateDecision {
    const window = this.current(stateKeyId(KIND, key));
    if (!window || window.count < limit) return { allowed: true, retryAfterMs: 0 };
    return { allowed: false, retryAfterMs: Math.max(0, window.resetAt - this.now()) };
  }

  /** Record one attempt, starting a fresh window when none is live. */
  record(key: string, windowMs: number): void {
    const id = stateKeyId(KIND, key);
    let window = this.current(id);
    if (window) window.count += 1;
    else {
      window = { count: 1, resetAt: this.now() + windowMs };
      this.windows.set(id, window);
    }
    const backend = this.backend;
    if (backend) {
      const entry: RateLimitEntry = {
        id,
        kind: KIND,
        count: window.count,
        resetAt: window.resetAt,
        expiresAt: window.resetAt
      };
      this.writer.write(() => backend.put(entry));
    }
    if (this.windows.size > PRUNE_THRESHOLD) this.prune();
    this.enforceCap();
  }

  /** Check and record atomically: the common "one request" path. */
  hit(key: string, limit: number, windowMs: number): RateDecision {
    const decision = this.check(key, limit);
    if (decision.allowed) this.record(key, windowMs);
    return decision;
  }

  /** Forget a key (e.g. a successful login clears its failure count). */
  clear(key: string): void {
    this.forget(stateKeyId(KIND, key));
  }

  /** Drop every expired window (memory and store). Returns keys left. */
  prune(): number {
    const now = this.now();
    for (const [id, window] of this.windows) {
      if (window.resetAt <= now) this.forget(id);
    }
    return this.windows.size;
  }

  /** Forget everything, memory and store (operator delete-all). */
  clearAll(): void {
    for (const id of [...this.windows.keys()]) this.forget(id);
  }

  /** Live key count, for tests and diagnostics. */
  get size(): number {
    return this.windows.size;
  }

  private forget(id: string): void {
    if (!this.windows.delete(id)) return;
    const backend = this.backend;
    if (backend) this.writer.write(() => backend.remove(id));
  }

  private enforceCap(): void {
    if (this.windows.size <= MAX_KEYS) return;
    this.prune();
    while (this.windows.size > MAX_KEYS) {
      let earliestId: string | undefined;
      let earliestReset = Infinity;
      for (const [id, window] of this.windows) {
        if (window.resetAt < earliestReset) {
          earliestReset = window.resetAt;
          earliestId = id;
        }
      }
      if (earliestId === undefined) return;
      this.forget(earliestId);
    }
  }
}

/**
 * Concurrent-turn gate: at most `perKeyLimit` turns for one caller and
 * `globalLimit` turns overall. acquire() returns a release function, or
 * null when either cap is full. Release is idempotent. In-memory only:
 * it counts turns running in this process.
 */
export class TurnGate {
  private readonly perKey = new Map<string, number>();
  private active = 0;
  private readonly waiters: {
    key: string;
    grant: (release: () => void) => void;
  }[] = [];

  constructor(
    private readonly globalLimit: number,
    private readonly perKeyLimit: number
  ) {}

  private canAcquire(key: string): boolean {
    return this.active < this.globalLimit && (this.perKey.get(key) ?? 0) < this.perKeyLimit;
  }

  private take(key: string): () => void {
    this.active += 1;
    this.perKey.set(key, (this.perKey.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      const remaining = (this.perKey.get(key) ?? 1) - 1;
      if (remaining <= 0) this.perKey.delete(key);
      else this.perKey.set(key, remaining);
      this.drainWaiters();
    };
  }

  private drainWaiters(): void {
    // FIFO with per-key fairness: grant every waiter that fits, in
    // arrival order; a waiter blocked only by its own key's cap does
    // not block other keys behind it.
    for (let index = 0; index < this.waiters.length; ) {
      const waiter = this.waiters[index] as { key: string; grant: (release: () => void) => void };
      if (!this.canAcquire(waiter.key)) {
        index += 1;
        continue;
      }
      this.waiters.splice(index, 1);
      waiter.grant(this.take(waiter.key));
    }
  }

  acquire(key: string): (() => void) | null {
    // Queued waiters cannot be starved by this: release() drains
    // the queue synchronously before any new acquire can run.
    if (!this.canAcquire(key)) return null;
    return this.take(key);
  }

  /**
   * Queue for a slot instead of failing when the gate is full.
   * Resolves to the release function, or null when the signal
   * aborts or timeoutMs elapses while queued (nothing ran).
   * Delegates and cron use this: parallel children beyond the cap
   * wait their turn rather than erroring, which is what makes
   * delegate_parallel actually parallel up to the cap.
   */
  acquireAsync(
    key: string,
    options: { signal?: AbortSignal; timeoutMs?: number } = {}
  ): Promise<(() => void) | null> {
    return new Promise((resolve) => {
      // No settled flag needed: grant removes the abort listener and
      // clears the timer, abort/timeout removes the waiter, and JS
      // runs each to completion — exactly one path can fire.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waiter = {
        key,
        grant: (release: () => void): void => {
          if (timer) clearTimeout(timer);
          options.signal?.removeEventListener("abort", onAbort);
          resolve(release);
        }
      };
      const onAbort = (): void => {
        if (timer) clearTimeout(timer);
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        resolve(null);
      };
      if (options.signal?.aborted) {
        resolve(null);
        return;
      }
      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
        timer = setTimeout(onAbort, options.timeoutMs);
        timer.unref?.();
      }
      this.waiters.push(waiter);
      this.drainWaiters();
    });
  }

  /** Turns currently running, for tests and diagnostics. */
  get activeTurns(): number {
    return this.active;
  }

  /** Callers queued in acquireAsync, for tests and diagnostics. */
  get queuedTurns(): number {
    return this.waiters.length;
  }
}

/** Positive-integer env knob with a default; garbage falls back. */
export function envLimit(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
