FROM node:24-slim AS builder

WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:24-slim

WORKDIR /app
COPY --from=builder /app/package*.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

ENV NODE_ENV=production
ENV PORT=3001
# Configuration is environment-only: DATABASE_URL (required), DATABASE_DIRECT_URL, SESSION_SECRET
# or SESSION_SECRET_FILE, and optionally SQLITE_IMPORT_DIR for the one-time SQLite import.
# Nothing is stored in the container; all data lives in Postgres.

EXPOSE 3001
USER 10001:10001

CMD ["node", "dist/server/index.js"]
