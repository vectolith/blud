# PostgreSQL native turn store

The adapter persists ordered turn messages using a database sequence, retains assistant tool-call envelopes and tool results, and scopes every read/write to the session and workspace pair. It verifies session ownership at the persistence boundary and uses the session foreign key for cascade cleanup.

This adapter has not been run against PostgreSQL in this environment. Schema/migration alignment, transaction semantics and application integration require CI or local database verification.
