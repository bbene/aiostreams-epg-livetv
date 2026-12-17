# Compile on the build machine's own architecture; the output and production
# dependencies are plain JavaScript, so they run on any target architecture.
FROM --platform=$BUILDPLATFORM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
RUN npm ci
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=7000 CACHE_DIR=/data
LABEL org.opencontainers.image.source=https://github.com/bbene/aiostreams-epg-livetv
LABEL org.opencontainers.image.description="AIOStreams Live TV addon for custom M3U playlists and XMLTV guides"
LABEL org.opencontainers.image.licenses=MIT
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY assets ./assets
RUN mkdir -p /data && chown node:node /data
VOLUME /data
USER node
EXPOSE 7000
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:${PORT}/health || exit 1
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/server.js"]
