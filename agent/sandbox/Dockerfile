FROM node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git jq python3 ripgrep \
    && mkdir -p /workspace \
    && chown node:node /workspace

USER node
WORKDIR /workspace
