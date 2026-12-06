# CI checks

The workflow at `.github/workflows/ci.yml` runs typechecking, builds all workspaces,
runs tests, enforces dependency direction with `npm run depcruise`, and verifies
that a SQLite-backed session persists across a runtime restart.
