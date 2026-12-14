# @blud/mobile

An Expo client for the Blud runtime. Home, Conversation and Settings, wired to
the runtime through the repo's own `@blud/sdk`. Nothing in the tree is sample
data: topics come from `listSkills()`, recent activity from `listSessions()`, a
conversation from `getSession()` and `replies()`.

## Requirements

- Node 26, the version the repo's `engines` asks for.
- A running runtime. See the root README: `.env`, `npm run build`, `npm start`,
  and set `BLUD_API_KEY`, because the app authenticates with it.

## First run

```
npm ci                          # repo root: the workspace packages
npm run build                   # the app links @blud/sdk by file:, so dist/ must exist
npm install --prefix apps/blud-mobile
npm start --prefix apps/blud-mobile
```

Then open Settings in the app and fill in:

- **Runtime base URL** — `http://<host>:8080`. On a phone, `localhost` is the
  phone itself, so use the LAN address of the machine running the runtime.
- **Runtime API key** — the `BLUD_API_KEY` the runtime was started with.

Save, then *Check connection*. The status line is a live read: `Connected: N
skills, M sessions`, or the runtime's own `status code - message`.

## Why the app is not an npm workspace member

The root `package-lock.json` belongs to the packages. Adding a workspace member
with its own dependency tree would put that lockfile out of sync and break
`npm ci` for everyone else, so the app installs its own tree and the mobile
workflow installs, typechecks and exports it separately. `metro.config.js`
teaches Metro to follow the `file:` links into `../../packages` and to find
`node_modules` in the workspace root.

That is a trade-off, not a law: adding `apps/*` to the root `workspaces` and
regenerating `package-lock.json` is the alternative, and it is one edit away.

## Scripts

| Script | Does |
| --- | --- |
| `npm start` | Expo dev server |
| `npm run android` / `npm run ios` | dev server against a device or simulator |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run export` | JS bundles for android and ios into `dist/` |

## Building binaries

`expo export` produces JavaScript bundles, not apps. Binaries need one of:

- **EAS Build** — `npx eas build --platform android` and
  `npx eas build --platform ios`. EAS builds iOS in the cloud, so no Mac is
  needed for this path. It needs an Expo account and, for iOS, an Apple
  developer account.
- **A Mac with Xcode** — `npx expo run:ios`, or `npx expo prebuild` then the
  Xcode project. Prebuild writes `ios/` and `android/` into the tree; this repo
  does not commit them, and a managed app does not need them until a native
  module is added.

The app is managed rather than bare because it has no native module of its own:
there is nothing in it that EAS cannot build from `app.json` and this source.

**iOS cannot be built on Linux.** Neither can Android without the Android SDK.
Neither was built while writing this, so treat both as unverified.

## Theme tokens are provisional

`src/theme/tokens.ts` holds every colour, and every one is marked PROVISIONAL.
They were sampled on 2026-12-14 with Pillow from two references: the dark design
frame (near-black base, raised cards, the orb) and a Warp terminal screenshot
(near-black tone, chip and input treatment). Each hex names the region it came
from. The light scheme is derived, not sampled, because neither reference has a
light frame: same hues, lightness flipped, then stepped to a legible ratio.

Measured contrast is in the file's header: 19.2:1 for body text in dark,
16.8:1 in light, and one honest weak spot, `accentContrast` on `accent` at
2.8:1, because the sampled send disc is that bright. Re-cut the palette with a
designer before this is called a brand.

## CI

`.github/workflows/mobile.yml` runs on the self-hosted runner
(`[self-hosted, linux, x64, gha]`): workspace `npm ci` and typecheck, workspace
build (the app needs `@blud/sdk`'s `dist/`), then the app's install, typecheck
and both platform exports, uploaded as the `blud-mobile-bundles` artifact.

`EXPO_NO_TELEMETRY=1` is set for the job. The app carries no analytics or
trackers of its own either; the Expo CLI is the only thing that would have
phoned home.

The app's dependencies install with `npm install`, not `npm ci`, because the app
does not commit a lockfile: it is a single private app whose tree is reproduced
from `package.json` on every run. Commit a lockfile here once someone can
generate one with network access, and switch the step to `npm ci`.

## Known limits

- **The first message of a new conversation is not streamed.** The SDK has no
  create-session-only call, so `send()` creates the session and posts the text
  in one request, and its return value is the session id on this runtime. Every
  later turn streams through `replies()`.
- **The API key is stored unencrypted** in AsyncStorage. Fine for a laptop and a
  phone you own; move it to `expo-secure-store` before this ships to anyone else.
- **No native binary has been produced from this tree.** The Android and iOS
  builds are the CI export of the JS bundles only.

## Licence

MIT. See `LICENSE` at the repository root.
