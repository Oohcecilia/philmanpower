# syntax=docker/dockerfile:1.7
#
# PhilManPower – production image.
# Stage 1 builds the Vite frontend, stage 2 installs production server
# dependencies, stage 3 is a minimal runtime running as the non-root `node` user.

ARG NODE_IMAGE=node:22.14.0-alpine3.21

# ── Stage 1: frontend build ──────────────────────────────────────────────────
FROM ${NODE_IMAGE} AS frontend-build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY index.html vite.config.js jsconfig.json postcss.config.js tailwind.config.js components.json ./
COPY public ./public
COPY src ./src

# Same-origin API through the reverse proxy; served from the domain root.
ARG VITE_API_BASE=/api
ARG VITE_BASE_PATH=/
# Public reCAPTCHA site key; baked into the bundle at build time.
ARG RECAPTCHA_SITE_KEY=
ENV VITE_API_BASE=${VITE_API_BASE} \
    VITE_BASE_PATH=${VITE_BASE_PATH} \
    VITE_RECAPTCHA_SITE_KEY=${RECAPTCHA_SITE_KEY}

RUN npm run build

# ── Stage 2: server production dependencies ──────────────────────────────────
FROM ${NODE_IMAGE} AS server-deps
WORKDIR /app

COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# ── Stage 3: runtime ─────────────────────────────────────────────────────────
FROM ${NODE_IMAGE} AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    API_PORT=3001

COPY --chown=node:node --from=server-deps /app/node_modules ./server/node_modules
COPY --chown=node:node server ./server
COPY --chown=node:node --from=frontend-build /app/dist ./dist

RUN mkdir -p /app/server/uploads /app/server/migration-reports /app/backups \
    && chown -R node:node /app/server/uploads /app/server/migration-reports /app/backups

USER node
EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.API_PORT||3001)+'/api/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/index.js"]
