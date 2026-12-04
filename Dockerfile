FROM node:24.22.1-slim AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN npm install --global pnpm@9.15.0 && npm cache clean --force

# Dependency manifests are copied on their own so the install layers stay cached
# until package.json, the lockfile or the workspace overrides change.
FROM base AS deps-manifest
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

FROM deps-manifest AS prod-deps
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --prod --frozen-lockfile

FROM deps-manifest AS build
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile
COPY . .
ENV NODE_OPTIONS="--max-old-space-size=6144"
RUN pnpm run build

# The runtime image starts from the slim base again so it carries no sources, dev
# dependencies or build context, only what the processor, worker and GraphQL roles run.
FROM base
ENV PROCESSOR_PROMETHEUS_PORT=3000
LABEL org.opencontainers.image.source=https://github.com/enjin/indexer
LABEL org.opencontainers.image.description="Enjin Blockchain Indexer"
LABEL org.opencontainers.image.licenses=GPLv3

# The Kubernetes deployments copy their .env into /squid and create /var/log/app at
# start-up, so both must be writable by the unprivileged node user.
RUN mkdir -p /squid /var/log/app && chown node:node /squid /var/log/app
WORKDIR /squid

COPY --from=prod-deps /app/package.json ./package.json
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/lib ./lib
COPY --from=build /app/typegen ./typegen
COPY db ./db
COPY schema.graphql ./
COPY --chmod=0755 start.sh ./

USER node

# 3000 processor metrics, 4000 GraphQL, 8080 data metrics, 8090 decoder, 9090 worker dashboard
EXPOSE 3000 4000 8080 8090 9090

CMD ["/squid/start.sh"]
