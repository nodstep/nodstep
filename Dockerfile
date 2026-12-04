# One image for both the API and the worker.
#
# The build stage runs on the machine doing the build, even when the image is
# for another processor (the release publishes amd64 and arm64): its output is
# plain JavaScript. This holds only while no dependency ships compiled native
# code; if one ever does, drop "--platform=$BUILDPLATFORM".
FROM --platform=$BUILDPLATFORM node:22-alpine AS build
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build
# Production dependencies plus the built API (dist) and migrations (drizzle).
RUN pnpm --filter @nodstep/api deploy --legacy --prod /out

FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out ./
COPY --from=build /app/apps/web/dist ./web
ENV WEB_DIST=/app/web
# Where the program keeps its encryption key and the one-time setup code.
# Mount a volume here, shared by the app and the worker, so they survive.
ENV DATA_DIR=/app/data
RUN mkdir -p /app/data && chown node:node /app/data
USER node
EXPOSE 3000
CMD ["node", "dist/server.js"]
