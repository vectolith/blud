# Native application turn adapter

This factory joins the PostgreSQL turn store, injected model-routing policy, provider model adapter and native tool registry to the native agent executor's turn-handler contract.

The adapter still requires application-level principal mapping, model provider implementation, scheduled-run identity normalization, tool registration and lease-check injection. It does not replace BLUD's current application entrypoints or Eve channel runtime yet.
