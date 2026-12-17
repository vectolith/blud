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
RUN apt-get update \
  && apt-get install -y --no-install-recommends bubblewrap \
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
