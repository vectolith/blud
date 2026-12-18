# @blud/computer

Workspace-confined execution tools and isolated child-process code sandbox for the Blud runtime.

```sh
npm install @blud/computer
```

Exports `execCommand`, `readTextFile`, `writeTextFile`, `listDir`, `fetchLimited`, and `runInSandbox`. Requires Node.js 26 or newer and has no third-party runtime dependencies.

Child processes run jailed (bubblewrap) where available; without a jail they are refused unless unjailed execution was explicitly allowed, and under `BLUD_ALLOW_UNJAILED=1` unjailed spawns are operator-only. Network-capable children get egress-proxy env vars pointing at an in-process filtering proxy that blocks private/loopback/link-local/metadata destinations (cooperative tools only — raw sockets bypass it). Child environments are allowlists; runtime secrets are never inherited.

See `LICENSE` for MIT license terms.
