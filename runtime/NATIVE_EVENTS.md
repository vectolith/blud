# Native event system

The in-process event bus supports subscriptions, ordered awaited dispatch and unsubscribe. The outbox abstraction provides durable append, leased claim, acknowledgement and retry contracts; its adapter must implement persistence and lease fencing. The event dispatcher reports delivery counts and retries failed handlers. Events are not yet wired into application channel delivery or backed by a PostgreSQL adapter.
