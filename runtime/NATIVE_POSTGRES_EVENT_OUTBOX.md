# Native PostgreSQL Event Outbox

The PostgreSQL adapter at `db/services/runtime-event-outbox.ts` implements `NativeEventOutboxStore`.

## Semantics

- `append` persists a UUID event, scope metadata, payload, and timestamp.
- `claim` atomically claims eligible pending events or reclaims expired processing leases using `FOR UPDATE SKIP LOCKED`.
- Claims increment attempt counters and lease rows to a worker ID.
- `ack` and `retry` are fenced by worker ID and a live lease, preventing a stale worker from settling another worker's claim.
- Retry delay is capped exponential backoff; after ten claims the event is marked failed.
- Dispatch should be performed by a dedicated loop, and handlers must be idempotent because delivery is at-least-once (the event may have been delivered before a process crash and acknowledgement).

## Use

Instantiate `NativeEventOutbox` with `postgresNativeEventOutboxStore`, then call `dispatch(workerId,bus)` from a dedicated process loop. Do not dispatch events inside request handlers or model/tool execution paths.
