# Staging/production image for the Toolsmith app. Build context is app/.
FROM node:24-slim AS build
RUN corepack enable
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

FROM node:24-slim
WORKDIR /srv
ENV NODE_ENV=production HOSTNAME=0.0.0.0 PORT=3000
COPY --from=build /src/.next/standalone ./
COPY --from=build /src/.next/static ./.next/static
# Migrations run on start; the standalone trace includes this folder, but copy
# it explicitly so a tracing change can never drop it silently.
COPY --from=build /src/drizzle ./drizzle
EXPOSE 3000
# Needs DATABASE_URL, BETTER_AUTH_SECRET and BETTER_AUTH_URL (see README).
CMD ["node", "server.js"]
