# Node 26 is required (package.json engines); the exact patch tag is
# pinned so image builds are reproducible. Bump deliberately: check
# the new tag exists, rebuild, and run the Docker smoke job in CI.
# Digest verified against Docker Hub on 2026-12-27; when bumping the
# tag, fetch the new digest from the registry in the same commit —
# never type one from memory.
FROM node:26.15.1-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS build
WORKDIR /app
# Manifests first: npm ci's layer then survives source-only changes
# (copying all of packages/ before ci invalidated it on every edit).
COPY package.json package-lock.json ./
COPY packages/computer/package.json packages/computer/
COPY packages/core/package.json packages/core/
COPY packages/runtime/package.json packages/runtime/
COPY packages/sdk/package.json packages/sdk/
COPY packages/skills/package.json packages/skills/
COPY packages/transport/package.json packages/transport/
COPY packages/transports/package.json packages/transports/
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.base.json ./
COPY packages ./packages
RUN npm run build
RUN npm prune --omit=dev --no-audit --no-fund
# Runtime image contents: compiled dist/src + package.json per
# package (node_modules workspace symlinks resolve through them).
# Sources, tests (source and compiled) and tsconfigs are build-time
# only and stay out of the shipped image. runtime/instructions is
# kept: it is a packaged runtime input (see its package.json files).
RUN rm -rf packages/*/src packages/*/test packages/*/dist/test \
      packages/*/tsconfig.json packages/*/README.md packages/*/LICENSE

FROM node:26.15.1-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e
WORKDIR /app
ENV NODE_ENV=production
# Toolchain on PATH for every shell blud spawns (exec/terminal/dev
# server): node/npm/npx live in /usr/local/bin in this image, and a
# minimal inherited PATH must never hide them ("npm isn't
# available"). Child env builders construct this PATH themselves;
# this is the belt to their braces.
ENV PATH=/usr/local/bin:/usr/bin:/bin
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
# bubblewrap: jail for exec/run_code (workspace-only filesystem, no
# network by default). The runtime probes it at first use and FAILS
# CLOSED in production if the container policy blocks user
# namespaces: exec/terminal/dev-server/git/run_code are refused
# rather than run host-wide (BLUD_ALLOW_UNJAILED=1 is the explicit,
# not-recommended override). Plain Docker may need
# --security-opt seccomp=unconfined and/or apparmor=unconfined for
# the jail to engage; see docs/DEVELOPMENT.md.
# git + ca-certificates: Code mode's git panel, git_* tools and clone
# shell out to git (node:slim has none — without this they all fail
# on the deployed image while working on a dev box). python3:
# diagnostics runs `python3 -m py_compile`, and exec workflows expect
# it. Apt versions are deliberately unpinned (Debian point releases
# move); the base image digest above is the reproducibility anchor.
RUN apt-get update \
  && apt-get install -y --no-install-recommends bubblewrap git ca-certificates python3 passwd \
  && if [ "$BLUD_INSTALL_CHROMIUM" = "1" ]; then \
       apt-get install -y --no-install-recommends chromium fonts-liberation; \
     fi \
  && rm -rf /var/lib/apt/lists/*
# Node 26 no longer bundles corepack; install it pinned so
# corepack/pnpm/yarn shims resolve in blud's computer, then assert
# the whole toolchain is actually on PATH in the shipped image —
# the build fails here rather than the agent discovering a missing
# npm at runtime.
RUN npm install -g --no-audit --no-fund corepack@0.37.0 \
  && command -v node npm npx corepack python3 git
# Runtime tree only: built packages + node_modules from the build
# stage, plus everything main.ts reads at boot relative to the repo
# root — console/ (web UI + privacy page), skills/ (markdown skills).
# apps/, docs/ and tools/ are not runtime inputs and stay out.
COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages ./packages
# Execution-safety rules are a runtime input to the system prompt;
# copy them explicitly so image slimming can never drop them (the
# embedded fallback in config.ts is a safety net, not the plan).
COPY packages/runtime/instructions ./packages/runtime/instructions
COPY console ./console
# PNG assets pushed as base64 text (UTF-8 snapshot pushes carry no
# binaries) are materialized here; see scripts/decode-console-assets.mjs.
RUN node -e "const fs=require('node:fs');for(const n of fs.readdirSync('console')){if(!n.endsWith('.png.b64'))continue;const b=Buffer.from(fs.readFileSync('console/'+n,'utf8').replace(/\s+/g,''),'base64');if(b.length<1024||b.subarray(1,4).toString()!=='PNG'){console.error(n+' does not decode to a PNG');process.exit(1)}fs.writeFileSync('console/'+n.slice(0,-4),b)}"
COPY skills ./skills
# App code is root-owned and read-only for the runtime user: a
# compromised agent process (or a jail escape) must not be able to
# rewrite its own code, console, skills or instructions. Only the
# data and workspace trees are writable by blud.
    # Call useradd by absolute path: the ENV PATH above is deliberately
    # minimal and omits /usr/sbin, where Debian's passwd package puts it.
    RUN /usr/sbin/useradd -m -u 10001 blud \
  && mkdir -p /app/data /app/workspace \
  && chown -R blud /app/data /app/workspace \
  && chmod -R a-w /app/packages /app/console /app/skills /app/node_modules \
  && chmod a-w /app/package.json /app/package-lock.json
USER blud
EXPOSE 8080
# Port follows the runtime's BLUD_PORT ?? PORT ?? 8080 resolution so
# PaaS hosts that inject PORT (Render/Railway/Fly) health-check the
# port actually being listened on.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=6 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.BLUD_PORT||process.env.PORT||8080)+'/healthz',{signal:AbortSignal.timeout(4000)}).then(async r=>{const b=await r.json().catch(()=>null);process.exit(r.ok&&b&&b.ok===true?0:1)}).catch(()=>process.exit(1))"
CMD ["node", "packages/runtime/dist/src/main.js"]
