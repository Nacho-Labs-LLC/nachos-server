FROM node:20-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
# allowScripts in package.json already records the one-time approval for
# onnxruntime-node/protobufjs/esbuild/fsevents (see nachos-embeddings'
# postinstall need); npm ci reads it directly, no separate approve step.
RUN npm ci
COPY . .
RUN npm run build

FROM node:20-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
# onnxruntime-node's native binary and the model cache live under node_modules —
# copy the whole thing rather than re-running npm ci with scripts blocked again.
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/package.json ./package.json
COPY schema ./schema

EXPOSE 8420
HEALTHCHECK --interval=10s --timeout=3s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8420) + '/v1/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/index.js"]
