# Releasing blud

blud 1.0.0 was released on 2026-12-18: every package, the runtime's
`/healthz` version string and the mobile app carry that one version.
Deployments still pin exact commits. This document is the process for
cutting the next release deliberately, plus the deploy procedures
that already exist.

## Versioning

- One version for the whole repo (packages, console, mobile marketing
  version), SemVer: breaking API/data changes bump major (minor while
  `0.x`), features minor, fixes patch.
- Mobile build numbers move independently and monotonically:
  `ios.buildNumber` and `android.versionCode` in
  `apps/blud-mobile/app.json` increment on every store upload, release
  or not. Stores reject reused build numbers.
- `CHANGELOG.md` is the record: move `Unreleased` entries under the
  new version heading with the date, in the release commit.

## Cutting a release

1. `npm run check` green on `main`; CI green on the exact commit
   (typecheck/build/test/dependency-cruiser + SQLite restart smoke;
   the Mobile workflow runs on pushes touching the app/packages).
2. Bump the version in: root `package.json`, every
   `packages/*/package.json`, `apps/blud-mobile/package.json`, and
   `expo.version` in `apps/blud-mobile/app.json`. Bump mobile build
   numbers if this release ships to stores. The runtime reports its
   version on `/healthz` — keep that string in sync
   (`packages/runtime/src/server.ts`).
3. Finalize `CHANGELOG.md` for the version.
4. Commit to `main` (no release branches), tag `vX.Y.Z`, push the tag.
5. Deploy the tagged commit (below), run smoke tests, record the
   deployment (commit, CI run, operator, date) per docs/GO-LIVE.md.

Packages are not published to npm today; their READMEs describe the
workspace layout, not a registry release. Publishing `@blud/*` is a
separate decision (names, provenance, support surface) — do not
`npm publish` as a side effect of tagging.

## Deploying

- **Modal (hosted):** bump `REPO_SHA` in `deploy/modal/app.py` to the
  release commit in a follow-up commit (the pin cannot point at the
  commit that changes it), `modal deploy deploy/modal/app.py`, then
  `BLUD_SMOKE_BASE=<your Modal URL> BLUD_API_KEY=<operator key> bash deploy/modal/smoke.sh`
  (deep health is operator-only).
  (No CI job checks the pin's freshness yet — check it by eye.)
- **Docker:** build from the tagged commit; the image pins Node by
  tag + digest. Compose binds loopback by default — proxy TLS in
  front. Verify `/healthz?deep=1` (with `-H "x-blud-key: $BLUD_API_KEY"`)
  and the console after rollout.
- **systemd:** build on the host from the tagged commit, install
  `deploy/blud.service` (runs as `blud:blud`), restart, verify deep
  health. See docs/GO-LIVE.md for provisioning.
- **Mobile:** dispatch the Mobile workflow (it takes no inputs;
  dispatching also runs its lockfile job and the iOS/Android release
  jobs). The release jobs skip green, building nothing, when their
  signing secrets are missing — check the run summary for the
  skipped notice and add the secrets (see the workflow env lists)
  before expecting artifacts. Upload
  the signed artifacts to App Store Connect / Play Console manually
  until store upload automation exists.

## Rollback

- Modal/Docker/systemd: redeploy the previous commit/tag. SQLite
  schema changes migrate in place and are not downgraded — take a
  backup (`scripts/backup.sh`) before deploying anything that
  touches the store, and restore from it if a rollback needs the
  old schema.
- Mobile: stores do not roll back; ship a fixed build with a higher
  build number.
