# Blud on Modal

One container runs both halves of the stack behind a single HTTPS URL:

- llama.cpp `llama-server` on 127.0.0.1:8081 serving `ash-prime-Q4_K_M`
- the Node runtime on 0.0.0.0:8080 (`packages/runtime/dist/src/main.js`)

Modal routes the public `*.modal.run` URL to port 8080. SQLite state (accounts,
sessions, memories) lives on the `blud-ash-prime-data` volume mounted at `/data`.

## Deploy

From the repo root, with the Modal CLI logged in:

    modal secret create blud-ash-prime BLUD_API_KEY=<random hex>
    modal deploy deploy/modal/app.py

The second command prints the URL. On the Starter plan the $30/month free compute
covers roughly 190 hours of the 2-core / 8 GiB container; it scales to zero after
60 seconds idle, so it only bills while a chat is active.

## Wiring the app

The deployed URL is baked into `apps/blud-mobile/app.json` as
`extra.bludBaseUrl`, so the sign-in screen talks to it without a Settings URL.
`EXPO_PUBLIC_BLUD_BASE_URL` overrides it at build time.

## Updating

`REPO_SHA` in `app.py` pins the commit the image builds from. Bump it and run
`modal deploy` again to ship new runtime code; the model and llama.cpp are
already in the image layers.

## Smoke test

    bash deploy/modal/smoke.sh

registers a throwaway account, logs in, and sends one chat turn to the live URL.
