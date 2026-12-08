FROM node:26.14.0-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS base
# Build tools stay outside production. Both stages use stable Debian13.
RUN apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists/*

FROM base AS build
WORKDIR /app
COPY package.json package-lock.json ./
# Normal optional native dependencies and their install scripts are required.
RUN npm ci
COPY . .
RUN npm run build

FROM build AS production-dependencies
RUN npm prune --omit=dev
# Assemble only shipped application files, then normalize untrusted checkout/npm
# modes. X preserves executable scripts/binaries without making data executable.
# This build-only tree is never an existing host home, cache or data volume.
RUN mkdir -p /runtime-app && cp -a dist node_modules package.json schema /runtime-app/ \
    && chown -R 0:0 /runtime-app \
    && chmod -R u=rwX,go=rX,a-s,a-t /runtime-app
# Seed the empty cache mountpoint; never rewrite an existing home/volume.
RUN mkdir -p /runtime-cache/nachos-embeddings

FROM gcr.io/distroless/nodejs26-debian13:nonroot@sha256:856db4bb580bcae43603aeba041fb63ed778add6d65a48a09dcdf6005a271b2c AS runtime
# HTTP serving uses Node only. PG16 backup tools live in a separate service.
# COPY creates /app as root-owned; WORKDIR must not create it as inherited nonroot.
ENV NODE_ENV=production \
    HOME=/home/nonroot \
    NACHOS_EMBEDDINGS_CACHE=/var/cache/nachos-embeddings
COPY --from=production-dependencies --chown=0:0 /runtime-app/ /app/
WORKDIR /app
COPY --from=production-dependencies --chown=65532:65532 /runtime-cache/ /var/cache/
USER 65532:65532
EXPOSE 8420
HEALTHCHECK --interval=10s --timeout=3s --retries=5 \
  CMD ["/nodejs/bin/node", "--input-type=module", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8420) + '/v1/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
ENTRYPOINT ["/nodejs/bin/node"]
CMD ["dist/index.js"]
