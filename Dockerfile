# 拾念 SHINIAN · 服务器 / NAS 一键部署镜像（Web 工作空间 + 内置 MCP Server + Agent REST API）
# 说明：仅运行 Web/Agent Core，跳过 Electron 桌面壳层下载，镜像更小、构建更快。

FROM node:24-bookworm-slim AS builder

WORKDIR /app
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build

# ---------------- 运行阶段 ----------------
FROM node:24-bookworm-slim AS runner

WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    SHINIAN_CONTROL_DB=/data/control.sqlite \
    SHINIAN_TENANT_DB=/data/tenant.sqlite \
    DATABASE_URL=/data/tenant.sqlite \
    SHINIAN_RESOURCE_DIR=/data/resources \
    SHINIAN_MASTER_KEY_FILE=/data/master.key \
    SHINIAN_BACKUP_DIR=/data/backups

RUN apt-get update \
  && apt-get install -y --no-install-recommends curl ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /data/resources /data/backups

COPY --from=builder /app/package.json /app/package-lock.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/src ./src
COPY --from=builder /app/drizzle ./drizzle
COPY --from=builder /app/dist/client ./dist/client
COPY --from=builder /app/scripts/shinian-mcp-stdio.mjs ./scripts/shinian-mcp-stdio.mjs

EXPOSE 3000
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3000/api/agent/v1/openapi.json >/dev/null || exit 1

CMD ["npx", "tsx", "src/server/index.ts"]
