export interface NativeRuntimeEvent<T = unknown> {
  readonly id: string;
  readonly type: string;
  readonly sessionId?: string;
  readonly workspaceId?: string;
  readonly occurredAt: number;
  readonly payload: T;
}
export type NativeEventHandler<T = unknown> = (
  event: NativeRuntimeEvent<T>
) => Promise<void> | void;
export class NativeEventBus {
  private handlers = new Map<string, Set<NativeEventHandler>>();
  subscribe<T>(type: string, handler: NativeEventHandler<T>): () => void {
    if (!type.trim()) throw new Error("Event type is required.");
    const set = this.handlers.get(type) ?? new Set();
    set.add(handler as NativeEventHandler);
    this.handlers.set(type, set);
    return () => {
      set.delete(handler as NativeEventHandler);
      if (!set.size) this.handlers.delete(type);
    };
  }
  async publish<T>(event: NativeRuntimeEvent<T>): Promise<void> {
    if (!event.id || !event.type || !Number.isFinite(event.occurredAt))
      throw new Error("Malformed runtime event.");
    const handlers = [...(this.handlers.get(event.type) ?? [])];
    for (const handler of handlers) await handler(event);
  }
  listenerCount(type?: string) {
    return type
      ? (this.handlers.get(type)?.size ?? 0)
      : [...this.handlers.values()].reduce((n, s) => n + s.size, 0);
  }
}
export interface NativeEventOutboxStore {
  append(event: NativeRuntimeEvent): Promise<void>;
  claim(
    workerId: string,
    limit: number,
    leaseMs: number
  ): Promise<readonly NativeRuntimeEvent[]>;
  ack(eventId: string, workerId: string): Promise<boolean>;
  retry(eventId: string, workerId: string, error: string): Promise<boolean>;
}
export class NativeEventOutbox {
  constructor(private readonly store: NativeEventOutboxStore) {}
  append(event: NativeRuntimeEvent) {
    return this.store.append(event);
  }
  async dispatch(
    workerId: string,
    bus: NativeEventBus,
    limit = 20,
    leaseMs = 30_000
  ) {
    if (!workerId.trim() || limit < 1 || leaseMs < 1)
      throw new Error("Outbox dispatch parameters are invalid.");
    const events = await this.store.claim(workerId, limit, leaseMs);
    let delivered = 0;
    for (const event of events) {
      try {
        await bus.publish(event);
        if (await this.store.ack(event.id, workerId)) delivered++;
      } catch (error) {
        await this.store.retry(
          event.id,
          workerId,
          error instanceof Error ? error.message : String(error)
        );
      }
    }
    return { claimed: events.length, delivered };
  }
}
