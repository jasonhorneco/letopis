FROM node:22.20.0-alpine3.22@sha256:aa83e8f13963f17f7f6bd497085112bf12ea6f20b4b826d9b33f2d99594325b6 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
ARG LETOPIS_BUILD
ARG LETOPIS_VAULT_VERSION=
RUN npm run typecheck && LETOPIS_BUILD="$LETOPIS_BUILD" npm run build && npm prune --omit=dev

FROM node:22.20.0-alpine3.22@sha256:aa83e8f13963f17f7f6bd497085112bf12ea6f20b4b826d9b33f2d99594325b6
ARG LETOPIS_CHANNEL=
LABEL org.opencontainers.image.title="Letopis" \
      org.opencontainers.image.description="Idle civilization simulation that lives on its own" \
      org.opencontainers.image.source="https://github.com/jasonhorneco/letopis" \
      net.unraid.docker.icon="https://raw.githubusercontent.com/leppermesiah/letopis/main/public/icon-512.png" \
      net.unraid.docker.webui="http://[IP]:[PORT:2222]/"
WORKDIR /app
ENV NODE_ENV=production \
    LETOPIS_PORT=2222 \
    LETOPIS_DATA=/data \
    TZ=Europe/Sofia \
    LETOPIS_CHANNEL=$LETOPIS_CHANNEL
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY CREDITS.md README.md ./
# Unraid default: nobody:users (99:100)
RUN mkdir -p /data && chown 99:100 /data
USER 99:100
VOLUME /data
EXPOSE 2222
HEALTHCHECK --interval=60s --timeout=5s --start-period=30s CMD wget -qO- http://127.0.0.1:2222/api/health > /dev/null || exit 1
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/server.js"]
