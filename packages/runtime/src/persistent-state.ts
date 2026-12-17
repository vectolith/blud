/**
 * Durable backing for the runtime's short-lived abuse/dedupe state:
 * webhook dedupe keys, rate-limit windows and idempotency records.
 *
 * All three live in one store table (`runtime_state`), one entity per
 * key, so a restart no longer forgets them: a webhook retried across a
 * restart is still deduped, a rate-limit window keeps its count, and an
 * idempotency key still replays its stored response. Entries carry an
 * `expiresAt` and are pruned on load and periodically thereafter, so
 * the table holds only live windows (minutes to a day), never history.
 *
 * Keys are hashed (sha256) before they reach the store or the in-memory
 * maps: rate-limit keys embed emails and IPs, dedupe keys embed
 * provider message ids, and none of that needs to sit in plaintext in
 * the database to do its job. The table is excluded from the operator
 * data export (it is operational state, and idempotency records
 * duplicate response bodies already in `sessions`); DELETE /v1/data
 * drops it along with the exported tables.
 *
 * Writes are write-through but asynchronous: callers mutate the
 * in-memory map synchronously (so check-and-mark stays atomic) and the
 * store write is queued behind earlier writes for the same component.
 * `flush()` resolves when the queue drains; the paths where durability
 * must precede the answer (webhook ack, idempotency replay, register)
 * await it, everything else relies on the queue draining promptly and
 * on shutdown flushing. A failed write is logged, never thrown into a
 * request: the in-memory state still protects this process.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { createHash } from "node:crypto";
import type { Store } from "@blud/core/store.js";

export const RUNTIME_STATE_TABLE = "runtime_state";

/** One persisted state entry. `id` is `<kind>:<sha256(key)>`. */
export interface PersistedEntry {
  id: string;
  kind: string;
  /** Epoch ms after which the entry is dead and must be pruned. */
  expiresAt: number;
}

export interface StateBackend<T extends PersistedEntry> {
  load(): Promise<T[]>;
  put(entry: T): Promise<void>;
  remove(id: string): Promise<void>;
}

/** Store-backed backend for one kind of entry in `runtime_state`. */
export function storeStateBackend<T extends PersistedEntry>(store: Store, kind: string): StateBackend<T> {
  return {
    async load(): Promise<T[]> {
      const rows = await store.list<T>(RUNTIME_STATE_TABLE);
      return rows.filter((row) => row.kind === kind);
    },
    async put(entry: T): Promise<void> {
      await store.put(RUNTIME_STATE_TABLE, entry);
    },
    async remove(id: string): Promise<void> {
      await store.remove(RUNTIME_STATE_TABLE, id);
    }
  };
}

/** Hashed entity/map id for a state key; the raw key is never stored. */
export function stateKeyId(kind: string, key: string): string {
  return kind + ":" + createHash("sha256").update(key).digest("hex");
}

/**
 * Serialized write-through queue: writes land in the order the state
 * changed (a mark followed by a delete cannot resurrect the entry),
 * failures are reported to `onError` instead of rejecting into
 * callers, and `flush()` waits for everything queued so far.
 */
export class StateWriter {
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly onError: (error: unknown) => void = () => undefined) {}

  write(operation: () => Promise<void>): void {
    this.queue = this.queue.then(operation).catch((error) => {
      try {
        this.onError(error);
      } catch {
        // A broken logger must not break the queue.
      }
    });
  }

  flush(): Promise<void> {
    return this.queue;
  }
}
