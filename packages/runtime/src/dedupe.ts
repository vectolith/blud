/**
 * Dedupe for webhook redeliveries.
 *
 * Providers retry deliveries (Slack aggressively, others on 5xx/timeout),
 * and ack-first dispatch means a retry can arrive while the first copy is
 * still processing. Keys are remembered for a TTL with a hard cap on
 * entries (oldest evicted first), so memory is bounded.
 *
 * When a persistence backend is attached via init() (the runtime store,
 * see persistent-state.ts), marks are written through and unexpired
 * keys are reloaded on startup, so a delivery retried across a restart
 * is still deduped instead of running twice. The in-memory map stays
 * the fast path and the atomicity point: check-and-mark is synchronous,
 * the store write queues behind it. Keys are hashed before they reach
 * either map or store, so provider message ids are never stored raw.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import {
  StateWriter,
  stateKeyId,
  type PersistedEntry,
  type StateBackend
} from "./persistent-state.js";

export interface DedupeEntry extends PersistedEntry {
  kind: "dedupe";
  /** Epoch ms when the key was marked. */
  at: number;
}

const KIND = "dedupe";
/** How often expired keys are swept from memory and the store. */
const PRUNE_INTERVAL_MS = 60 * 1000;

export class DedupeStore {
  private readonly seen = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly cap: number;
  private readonly now: () => number;
  private backend: StateBackend<DedupeEntry> | undefined;
  private readonly writer: StateWriter;
  private initPromise: Promise<void> | undefined;
  private pruneTimer: ReturnType<typeof setInterval> | undefined;
  private closed = false;

  constructor(
    options: {
      ttlMs?: number;
      cap?: number;
      now?: () => number;
      onPersistError?: (error: unknown) => void;
    } = {}
  ) {
    this.ttlMs = options.ttlMs ?? 10 * 60 * 1000;
    this.cap = options.cap ?? 10_000;
    this.now = options.now ?? Date.now;
    this.writer = new StateWriter(options.onPersistError);
  }

  /**
   * Attach the durable backend and load unexpired keys. Expired rows
   * are removed from the store; keys marked before init finished keep
   * their (newer) in-memory timestamp. Idempotent: later calls return
   * the first load. Rejects only when the load itself fails — callers
   * log and continue with in-memory dedupe.
   */
  init(backend: StateBackend<DedupeEntry>): Promise<void> {
    if (this.initPromise) {
      // Reused after close() (a second server sharing this instance):
      // the backend and loaded keys stand, just restart the sweeper.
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
      const live = entries
        .filter((entry) => typeof entry.at === "number" && now - entry.at <= this.ttlMs)
        .sort((a, b) => a.at - b.at);
      for (const entry of entries) {
        if (typeof entry.at !== "number" || now - entry.at > this.ttlMs) {
          this.writer.write(() => backend.remove(entry.id));
        }
      }
      for (const entry of live) {
        const existing = this.seen.get(entry.id);
        if (existing === undefined || entry.at > existing) {
          // Re-insert so map order stays oldest-first for eviction.
          this.seen.delete(entry.id);
          this.seen.set(entry.id, entry.at);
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

  /** True when the key was marked within the TTL. Does not mark. */
  has(key: string): boolean {
    const id = stateKeyId(KIND, key);
    const at = this.seen.get(id);
    if (at === undefined) return false;
    if (this.now() - at > this.ttlMs) {
      this.forget(id);
      return false;
    }
    return true;
  }

  mark(key: string): void {
    const id = stateKeyId(KIND, key);
    const at = this.now();
    this.seen.delete(id);
    this.seen.set(id, at);
    const backend = this.backend;
    if (backend) {
      const entry: DedupeEntry = { id, kind: KIND, at, expiresAt: at + this.ttlMs };
      this.writer.write(() => backend.put(entry));
    }
    if (this.seen.size > this.cap) this.prune();
    this.enforceCap();
  }

  delete(key: string): void {
    this.forget(stateKeyId(KIND, key));
  }

  /** Mark and report whether it was already present. */
  checkAndMark(key: string): boolean {
    if (this.has(key)) return true;
    this.mark(key);
    return false;
  }

  /** Drop expired keys (memory and store). Returns how many remain. */
  prune(): number {
    const now = this.now();
    for (const [id, at] of this.seen) {
      if (now - at > this.ttlMs) this.forget(id);
    }
    return this.seen.size;
  }

  /** Forget everything, memory and store (operator delete-all). */
  clearAll(): void {
    for (const id of [...this.seen.keys()]) this.forget(id);
  }

  get size(): number {
    return this.seen.size;
  }

  private forget(id: string): void {
    if (!this.seen.delete(id)) return;
    const backend = this.backend;
    if (backend) this.writer.write(() => backend.remove(id));
  }

  private enforceCap(): void {
    while (this.seen.size > this.cap) {
      const oldest = this.seen.keys().next().value as string;
      this.forget(oldest);
    }
  }
}
