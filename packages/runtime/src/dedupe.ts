/**
 * In-memory dedupe for webhook redeliveries and idempotency keys.
 *
 * Providers retry deliveries (Slack aggressively, others on 5xx/timeout),
 * and ack-first dispatch means a retry can arrive while the first copy is
 * still processing. Keys are remembered for a TTL with a hard cap on
 * entries (oldest evicted first), so memory is bounded.
 *
 * Limitation, by design: this is per-process. A restart forgets every key,
 * so a delivery retried across a restart can run twice. That is the same
 * trade the rate limiter makes; durable dedupe would need the store, and
 * provider retry windows are minutes, not days.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */

export class DedupeStore {
  private readonly seen = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly cap: number;
  private readonly now: () => number;

  constructor(options: { ttlMs?: number; cap?: number; now?: () => number } = {}) {
    this.ttlMs = options.ttlMs ?? 10 * 60 * 1000;
    this.cap = options.cap ?? 10_000;
    this.now = options.now ?? Date.now;
  }

  /** True when the key was marked within the TTL. Does not mark. */
  has(key: string): boolean {
    const at = this.seen.get(key);
    if (at === undefined) return false;
    if (this.now() - at > this.ttlMs) {
      this.seen.delete(key);
      return false;
    }
    return true;
  }

  mark(key: string): void {
    this.seen.delete(key);
    this.seen.set(key, this.now());
    if (this.seen.size > this.cap) this.prune();
    while (this.seen.size > this.cap) {
      const oldest = this.seen.keys().next().value as string;
      this.seen.delete(oldest);
    }
  }

  delete(key: string): void {
    this.seen.delete(key);
  }

  /** Mark and report whether it was already present. */
  checkAndMark(key: string): boolean {
    if (this.has(key)) return true;
    this.mark(key);
    return false;
  }

  /** Drop expired keys. Returns how many remain. */
  prune(): number {
    const now = this.now();
    for (const [key, at] of this.seen) {
      if (now - at > this.ttlMs) this.seen.delete(key);
    }
    return this.seen.size;
  }

  get size(): number {
    return this.seen.size;
  }
}
