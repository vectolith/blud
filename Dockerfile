FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages ./packages
COPY skills ./skills
COPY tsconfig.json tsconfig.base.json ./
RUN npm ci --no-audit --no-fund
RUN npm run build
RUN npm prune --omit=dev --no-audit --no-fund

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app ./
RUN useradd -m -u 10001 blud && mkdir -p /app/data /app/workspace && chown -R blud /app
USER blud
EXPOSE 8080
CMD ["node", "packages/runtime/dist/src/main.js"]
