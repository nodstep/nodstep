# One image for both the API and the worker.
FROM node:22-alpine AS build
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
COPY packages/channel-sdk/package.json packages/channel-sdk/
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
# Chat channel packages, added by building an image on top of this one. They
# load only while Nodstep cannot change them, so this stays root's: see
# docs/writing-a-chat-channel.md.
ENV CHANNELS_DIR=/app/channels
RUN mkdir -p /app/channels && chmod 755 /app/channels
USER node
EXPOSE 3000
CMD ["node", "dist/server.js"]
