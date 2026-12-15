FROM oven/bun:1-debian AS deps
WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY prisma ./prisma
COPY prisma.config.ts ./
RUN bun run db:generate

FROM deps AS build
ARG BUILD_MAX_OLD_SPACE_SIZE=1536
ENV NODE_OPTIONS="--max-old-space-size=${BUILD_MAX_OLD_SPACE_SIZE}" \
    NEXT_TELEMETRY_DISABLED=1
COPY . .
RUN bun run build

FROM oven/bun:1-debian AS worker
WORKDIR /app
ENV NODE_ENV=production
RUN apt-get update && apt-get install -y --no-install-recommends wget ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/app/generated ./app/generated
COPY lib ./lib
COPY worker ./worker
COPY prisma ./prisma
COPY scripts ./scripts
COPY prisma.config.ts tsconfig.json package.json ./
CMD ["bun", "worker/dm-worker.ts"]

FROM oven/bun:1-debian AS web
WORKDIR /app
ENV NODE_ENV=production HOSTNAME=0.0.0.0
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
COPY --from=build /app/public ./public
EXPOSE 3000
CMD ["bun", "server.js"]
