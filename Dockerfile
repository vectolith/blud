# Node 26 is required (package.json engines); the exact patch tag is
# pinned so image builds are reproducible. Bump deliberately: check
# the new tag exists, rebuild, and run the Docker smoke job in CI.
# Digest verified against Docker Hub on 2026-12-17; when bumping the
# tag, fetch the new digest from the registry in the same commit —
# never type one from memory.
FROM node:26.0.0-slim@sha256:ccd1c33b2876c07564b3fae7f6a5815aa42f71163faf07d00a9907e398d48bdc AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages ./packages
COPY tsconfig.json tsconfig.base.json ./
RUN npm ci --no-audit --no-fund
RUN npm run build
RUN npm prune --omit=dev --no-audit --no-fund

FROM node:26.0.0-slim@sha256:ccd1c33b2876c07564b3fae7f6a5815aa42f71163faf07d00a9907e398d48bdc
WORKDIR /app
ENV NODE_ENV=production
# Cap the V8 heap so a 512 MB free-tier container GCs instead of
# being OOM-killed (heap + native + jailed subprocesses share the
# limit). Override NODE_OPTIONS in the host env on bigger machines.
ENV NODE_OPTIONS=--max-old-space-size=384
# Headless Chromium is deliberately NOT in this image by default:
# it adds ~300 MB of image and 200-500 MB of RAM per browser, which
# does not fit Render free's 512 MB alongside the runtime. On that
# host the browser tools drive a REMOTE Chromium over CDP instead
# (BLUD_BROWSER_CHAIN, see .env.example / docs/FREE-DEPLOY.md).
# Bigger hosts (Oracle Always Free 12 GB, a VPS, your own box) can
# opt into a local Chromium at build time:
#   docker build --build-arg BLUD_INSTALL_CHROMIUM=1 \
#                --build-arg BLUD_CHROMIUM_PATH=/usr/bin/chromium .
# BLUD_CHROMIUM_PATH is the runtime env var naming the local
# Chromium binary; empty/unset = no local browser (remote chain
# only). deploy/oracle/docker-compose.yml builds exactly this.
ARG BLUD_INSTALL_CHROMIUM=0
ARG BLUD_CHROMIUM_PATH=
ENV BLUD_CHROMIUM_PATH=$BLUD_CHROMIUM_PATH
# Runtime tree only: built packages + node_modules from the build
# stage, plus everything main.ts reads at boot relative to the repo
# root — console/ (web UI + privacy page), skills/ (markdown skills).
# apps/, docs/ and tools/ are not runtime inputs and stay out.
COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages ./packages
COPY console ./console
COPY skills ./skills
# bubblewrap: jail for exec/run_code (workspace-only filesystem, no
# network by default). The runtime probes it at first use and falls
# back loudly if the container policy blocks user namespaces — plain
# Docker may need --security-opt seccomp=unconfined and/or
# apparmor=unconfined for the jail to engage; see docs/DEVELOPMENT.md.
# git + ca-certificates: Code mode's git panel, git_* tools and clone
# shell out to git (node:slim has none — without this they all fail
# on the deployed image while working on a dev box). python3:
# diagnostics runs `python3 -m py_compile`, and exec workflows expect
# it. Apt versions are deliberately unpinned (Debian point releases
# move); the base image digest above is the reproducibility anchor.
RUN apt-get update \
  && apt-get install -y --no-install-recommends bubblewrap git ca-certificates python3 \
  && if [ "$BLUD_INSTALL_CHROMIUM" = "1" ]; then \
       apt-get install -y --no-install-recommends chromium fonts-liberation; \
     fi \
  && rm -rf /var/lib/apt/lists/*
RUN useradd -m -u 10001 blud && mkdir -p /app/data /app/workspace && chown -R blud /app
USER blud
EXPOSE 8080
# Port follows the runtime's BLUD_PORT ?? PORT ?? 8080 resolution so
# PaaS hosts that inject PORT (Render/Railway/Fly) health-check the
# port actually being listened on.
HEALTHCHECK --interval=10s --timeout=5s --start-period=20s --retries=6 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.BLUD_PORT||process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "packages/runtime/dist/src/main.js"]
