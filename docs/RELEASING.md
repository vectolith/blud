# Releasing blud

blud is pre-release: every package and the mobile app are version
`0.0.0`, there are no tags, and deployments pin exact commits. This
document is the process for changing that deliberately, plus the
deploy procedures that already exist.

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

1. `npm run check` green on `main`; CI (including Docker and mobile
   jobs) green on the exact commit.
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
  `bash deploy/modal/smoke.sh`. CI warns when the pin lags `main`.
- **Docker:** build from the tagged commit; the image pins Node by
  tag + digest. Compose binds loopback by default — proxy TLS in
  front. Verify `/healthz?deep=1` and the console after rollout.
- **systemd:** build on the host from the tagged commit, install
  `deploy/blud.service` (runs as `blud:blud`), restart, verify deep
  health. See docs/GO-LIVE.md for provisioning.
- **Mobile:** dispatch the Mobile workflow with `ios_release` /
  `android_release` inputs. Those jobs fail loudly when signing
  secrets are missing — that is intentional; add the secrets (see
  the workflow env lists) rather than bypassing the check. Upload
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
