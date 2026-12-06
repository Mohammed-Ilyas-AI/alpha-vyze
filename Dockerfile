# ALPHA VYZE — Cloud Run image (Express + Vite build + Gemini Live WebSocket).
# Dependencies come from bun.lock (frozen); the server runs on Node via tsx.

FROM oven/bun:1 AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

FROM node:24-slim AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN node_modules/.bin/vite build

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app /app
EXPOSE 8080
CMD ["node_modules/.bin/tsx", "server.ts"]
