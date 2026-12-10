# 拾念 SHINIAN · Docker 服务器一键部署与 Personal Agent（MCP / OpenAPI）接入指南

本文档面向希望将「拾念」部署在云服务器 / NAS 上，并接入 **Grok Bot、第三方魔改 Hob、Muse** 等 Personal Agent 作为「个人成长与知识外脑」的用户。

---

## 一、整体接入架构（三协议通吃）

拾念内置统一外脑执行内核，通过一套独立 **Bearer Token（`shn_...`）** 与分级权限（`read` / `write` / `delete`），同时开放三种标准接口：

| 接入方式 | 端点 / 命令 | 适用 Personal Agent 类型 | 特点 |
| :--- | :--- | :--- | :--- |
| **0. Hob 原生插件（最推荐本机 Hob）** | `node scripts/install-hob-plugin.mjs` | Hob / 魔改 Hob（`~/.hob/plugins/shinian`） | 原生图形化密码框配置 Token、端口 `auto` 自动发现、直连 14 个工具 |
| **1. MCP Streamable HTTP（推荐）** | `POST https://<你的域名>/mcp` | 原生支持远程 MCP HTTP 的 Agent（现代 Muse、Claude、Cursor、支持 MCP 插件的 Grok Bot） | 零本地脚本，直接远端读写 14 个外脑工具 + 3 类资源 |
| **2. MCP Stdio 本地桥接** | `node scripts/shinian-mcp-stdio.mjs` | 仅支持本地命令行 `stdio` MCP 的魔改 Hob / 桌面 Agent 客户端 | 零 npm 依赖，只需 Node.js ≥ 20，自动桥接到远程/本地拾念 |
| **3. OpenAPI 3.1 / REST API** | `https://<你的域名>/api/agent/v1/*`<br>Schema: `/api/agent/v1/openapi.json` | 不支持 MCP、只支持 Function Calling / HTTP Tool / Custom Action 的自改 Bot（Grok Bot、魔改 Hob 插件等） | 标准 JSON REST CRUD，一条 `curl` 就能测通 |

### 外脑工具清单（14 个）

- **只读（`read`）**：`shinian_search`（FTS5 全文搜索）、`shinian_list_notes`、`shinian_get_note`、`shinian_list_topics`、`shinian_list_diaries`、`shinian_get_today_overview`、`shinian_web_search`（受拾念 L3 联网开关约束）
- **写入（`write`）**：`shinian_create_note`、`shinian_update_note`（支持 `expectedRevision` 乐观锁防覆盖）、`shinian_archive_note`（推荐软删除）、`shinian_create_topic`、`shinian_upsert_diary`、`shinian_add_today_todo`
- **高危删除（`delete`）**：`shinian_delete_note`（强制同时要求 `delete` 作用域 + `confirm: true`，并完整级联清洗 FTS5 与关联记录）

> 安全红线：外部 Agent 永远无法读取或修改 `ai_settings`（大模型 API Key）、主密钥、用户密码/会话或 `agent_api_tokens` 表；每一次调用均记录在「设置 → 联网与 Agent 接入 → 操作审计记录」。

---

## 二、云服务器 Docker 一键部署

### 1. 准备 `.env`（强烈建议修改默认密码与域名）

在项目根目录创建 `.env`：

```env
SHINIAN_PORT=3000
SHINIAN_OWNER_USERNAME=admin
SHINIAN_OWNER_PASSWORD=请替换为至少12位的强密码_2026!
SHINIAN_ALLOWED_HOSTS=shinian.yourdomain.com,你的服务器公网IP
SHINIAN_SECURE_COOKIE=1
```

> 若仅在局域网/IP 直接通过 HTTP 访问测试，请将 `SHINIAN_SECURE_COOKIE` 设为 `0`。

### 2. 启动容器

```bash
docker compose up -d --build
```

查看运行状态与日志：

```bash
docker compose ps
docker compose logs -f shinian
```

所有数据（SQLite 数据库、附件、主密钥、备份）均保存在宿主机 `./shinian-data/` 目录，升级镜像不会丢数据。

### 3. Nginx HTTPS 反代参考（推荐开启 HTTPS）

```nginx
server {
    listen 443 ssl http2;
    server_name shinian.yourdomain.com;

    ssl_certificate     /etc/letsencrypt/live/shinian.yourdomain.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/shinian.yourdomain.com/privkey.pem;

    client_max_body_size 50m;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        # 流式对话 SSE 与 MCP 必须关闭缓冲
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 300s;
    }
}
```

---

## 三、签发 Token 并接入你的 Personal Agent

1. 打开部署好的拾念网页端并登录 → 进入 **「设置 → 联网与 Agent 接入」**；
2. 点击 **「+ 生成新的 Agent Token」**，按需勾选 `read` / `write`（若希望 Agent 能彻底物理删除文章再勾选 `delete`），复制只显示一次的 `shn_...` 明文令牌；
3. 按你的 Personal Agent 类型选择对应接入方式：

### 方式 A：MCP Streamable HTTP（Muse / 支持远程 MCP 的 Agent）

```json
{
  "mcpServers": {
    "shinian": {
      "transport": "streamable-http",
      "url": "https://shinian.yourdomain.com/mcp",
      "headers": {
        "Authorization": "Bearer shn_你的令牌"
      }
    }
  }
}
```

### 方式 B：MCP Stdio 桥接（仅支持本地命令行 MCP 的魔改 Hob / 桌面 Agent）

```json
{
  "mcpServers": {
    "shinian": {
      "command": "node",
      "args": ["/绝对路径/scripts/shinian-mcp-stdio.mjs"],
      "env": {
        "SHINIAN_MCP_URL": "https://shinian.yourdomain.com/mcp",
        "SHINIAN_AGENT_TOKEN": "shn_你的令牌"
      }
    }
  }
}
```

### 方式 C：OpenAPI / HTTP Tool（Grok Bot / 自改 Hob 插件 / 任意自定义脚本）

- 直接导入 OpenAPI Schema：`https://shinian.yourdomain.com/api/agent/v1/openapi.json`
- 鉴权方式：`Bearer Token`（Header: `Authorization: Bearer shn_你的令牌`）
- 常用快速验证命令：

```bash
# 验证令牌身份与权限
curl -H "Authorization: Bearer shn_你的令牌" \
  "https://shinian.yourdomain.com/api/agent/v1/whoami"

# 新建一篇文章
curl -X POST "https://shinian.yourdomain.com/api/agent/v1/notes" \
  -H "Authorization: Bearer shn_你的令牌" \
  -H "Content-Type: application/json" \
  -d '{"title":"Agent 周记","content":"今天和个人 Agent 联调完成了拾念外脑接入。"}'

# 全文搜索文章
curl -H "Authorization: Bearer shn_你的令牌" \
  "https://shinian.yourdomain.com/api/agent/v1/search?q=外脑"

# 更新文章（带乐观锁 revision）
curl -X PATCH "https://shinian.yourdomain.com/api/agent/v1/notes/<noteId>" \
  -H "Authorization: Bearer shn_你的令牌" \
  -H "Content-Type: application/json" \
  -d '{"content":"# Agent 周记\n\n已补充后续行动计划。","expectedRevision":1}'

# 归档文章（推荐软删除）
curl -X POST "https://shinian.yourdomain.com/api/agent/v1/notes/<noteId>/archive" \
  -H "Authorization: Bearer shn_你的令牌" \
  -H "Content-Type: application/json" \
  -d '{"archived":true}'

# 永久物理删除文章（需 Token 含 delete 权限且 ?confirm=true）
curl -X DELETE "https://shinian.yourdomain.com/api/agent/v1/notes/<noteId>?confirm=true" \
  -H "Authorization: Bearer shn_你的令牌"
```

---

## 四、多端联网同步（桌面版 ↔ 云端 ↔ iPhone / Android PWA / 微信小程序）

1. **桌面版绑定云端双向同步**：
   - 在云端拾念「设置 → 联网与 Agent 接入」签发一个包含 `read + write` 的 Token（例如命名为 `Windows 桌面同步`）；
   - 打开本机 Windows/macOS 拾念桌面版 → 进入 **「设置 → 多端同步」** → 填入云端服务器地址（如 `https://shinian.yourdomain.com`）与该 Token；
   - 点击 **「测试云端连接」** → **「立即双向同步」**，并按需开启 **「自动同步」**；
   - 同步覆盖 8 大核心表（文章/念头、经验笔记、主题、主题关联、实践待办、日程块、成长日记、长期记忆），不同步 API Key 与登录会话；若双端离线同时修改了同一篇文章，系统保留云端最新版并将本机修改另存为 `[同步冲突副本]` 独立文章，零字丢失。
2. **iPhone / Android 移动端（PWA 零上架即用）**：
   - 用手机 Safari / Chrome 打开 `https://shinian.yourdomain.com` 并登录 → 点击浏览器菜单 **「添加到主屏幕」**，即可作为独立全屏 App 随时随地读写笔记与今日清单。
3. **微信小程序 / 未来原生 App**：
   - 直接复用同一台云端服务器的 `/api/agent/v1/*` 与 `/api/agent/v1/sync/*`（`status` / `pull` / `push` / `events` SSE）接口，任意一端写入都会通过 `sync_changelog` 自动同步到你的桌面版。

