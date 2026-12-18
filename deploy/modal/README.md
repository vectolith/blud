# Blud on Modal

One container runs both halves of the stack behind a single HTTPS URL:

- llama.cpp `llama-server` on 127.0.0.1:8081 serving `ash-prime-Q6_K`
  (pinned Hugging Face revision, exact size asserted at build time;
  the llama.cpp tarball is SHA-256-verified against the digest GitHub
  publishes for the release asset)
- the Node runtime on 0.0.0.0:8080 (`packages/runtime/dist/src/main.js`),
  JSON request logs (`BLUD_LOG_FORMAT=json`)

Modal routes the public `*.modal.run` URL to port 8080. SQLite state (accounts,
sessions, memories) lives on the `blud-ash-prime-data` volume mounted at `/data`.
The volume is committed every 10 seconds, on SIGTERM/SIGINT, and at exit, so
scale-to-zero loses at most ~10 seconds of writes and normally none. If the
runtime or llama-server dies, the container exits so Modal restarts it instead
of serving broken behind a green URL. Readiness is `GET /healthz?deep=1`
(store + model probe, 503 when either is down), operator-only: send
`-H "x-blud-key: $BLUD_API_KEY"` or it answers 403; shallow `/healthz`
is liveness only. Operator metrics: `GET /v1/metrics` with the operator key.

Concurrency is 4 inputs against 2 llama slots (2-core / 12 GiB container);
extra turns queue in the runtime's turn gate rather than piling onto the model.

## Deploy

From the repo root, with the Modal CLI logged in. All four secrets are
required — the function references each by name and will not start without
them:

    modal secret create blud-ash-prime BLUD_API_KEY=<random hex>
    modal secret create blud-smtp \
        BLUD_SMTP_HOST=smtp-relay.brevo.com BLUD_SMTP_PORT=587 \
        BLUD_SMTP_USER=... BLUD_SMTP_PASS=... \
        BLUD_SMTP_FROM="blud <you@example.com>"
    modal secret create blud-github GITHUB_CLIENT_ID=...
    modal secret create blud-model-url \
        BLUD_MODEL_BASE_URL=http://127.0.0.1:8081/v1
    modal deploy deploy/modal/app.py

`blud-model-url` decides where the model lives: the loopback URL uses the
image's own llama-server on CPU; an `https://…/v1` tunnel URL serves the model
from an external GPU host and the container starts no llama-server. Treat the
tunnel URL as a secret — an unauthenticated model endpoint is a bearer
capability, and it is never logged.

The deploy prints the URL. The container scales to zero after 60 seconds idle,
so it only bills while a chat is active.

## Wiring the app

`apps/blud-mobile/app.json` currently bakes in the Render deployment
as `extra.bludBaseUrl`, not a Modal URL. To point the app at Modal,
set `EXPO_PUBLIC_BLUD_BASE_URL` to the deployed URL at build time
(or enter it in the app's Settings).

## Updating

`REPO_SHA` in `app.py` pins the commit the image builds from. It cannot point
at the commit that changes it, so the procedure is:

1. Land the runtime change on `main`.
2. Follow-up commit: bump `REPO_SHA` to that head.
3. `modal deploy deploy/modal/app.py`, then run the smoke test.

No CI job checks the pin's freshness yet, so check it by eye. The model
and llama.cpp layers are cached in the image; bumping either means updating
its pin (revision/size, version/SHA-256) from the upstream API in the same
commit — never from memory.

## Smoke test

    BLUD_SMOKE_BASE=<your Modal URL> BLUD_API_KEY=<operator key> bash deploy/modal/smoke.sh

Asserting, and creates no account by default: deep health, console, and
unauthenticated-refusal checks. With a pre-verified throwaway account it also
covers login/chat/logout, and can delete the account afterwards:

    BLUD_SMOKE_BASE=<your Modal URL> BLUD_SMOKE_EMAIL=... \
      BLUD_SMOKE_PASSWORD=... BLUD_SMOKE_DELETE=1 bash deploy/modal/smoke.sh
