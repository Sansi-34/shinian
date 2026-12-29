# 拾念 SHINIAN 多端互联、云端部署与外部工具接入

用手机记录，回到电脑接着做。你可以在云服务器或 NAS 上部署自己的拾念服务，供手机和电脑共同访问。独立使用桌面版时，也可以按需交换记录。

[连接手机和电脑](#多端互联) · [部署服务](#二云服务器-docker-一键部署) · [外部工具授权](#三为外部工具签发令牌)

## 一、可用的连接方式

登录工作空间即可通过浏览器使用拾念。以下接口用于需要授权的外部工具，设备同步另需专门配对。

| 接入方式 | 端点 / 命令 | 适用 Personal Agent 类型 | 特点 |
| :--- | :--- | :--- | :--- |
| **0. Hob 原生插件（最推荐本机 Hob）** | `node scripts/install-hob-plugin.mjs` | Hob / 魔改 Hob（`~/.hob/plugins/shinian`） | 原生图形化密码框配置 Token、端口 `auto` 自动发现、调用已授权的工具 |
| **1. MCP Streamable HTTP（推荐）** | `POST https://<你的域名>/mcp` | 原生支持远程 MCP HTTP 的 Agent（现代 Muse、Claude、Cursor、支持 MCP 插件的 Grok Bot） | 零本地脚本，直接访问远端工具与资源 |
| **2. MCP Stdio 本地桥接** | `node scripts/shinian-mcp-stdio.mjs` | 仅支持本地命令行 `stdio` MCP 的魔改 Hob / 桌面 Agent 客户端 | 零 npm 依赖，只需 Node.js ≥ 20，自动桥接到远程/本地拾念 |
| **3. OpenAPI 3.1 / REST API** | `https://<你的域名>/api/agent/v1/*`<br>Schema: `/api/agent/v1/openapi.json` | 不支持 MCP、只支持 Function Calling / HTTP Tool / Custom Action 的自改 Bot（Grok Bot、魔改 Hob 插件等） | 标准 JSON REST CRUD，一条 `curl` 就能测通 |

### 目前可调用的工具

- **只读（`read`）**：`shinian_search`（FTS5 全文搜索）、`shinian_list_notes`、`shinian_get_note`、`shinian_list_topics`、`shinian_list_diaries`、`shinian_get_today_overview`、`shinian_get_daily_brief`、`shinian_web_search`（受拾念 L3 联网开关约束）
- **写入（`write`）**：`shinian_create_note`、`shinian_update_note`（支持 `expectedRevision` 乐观锁防覆盖）、`shinian_archive_note`（推荐软删除）、`shinian_create_topic`、`shinian_upsert_diary`、`shinian_add_today_todo`、`shinian_toggle_today_todo`、`shinian_generate_evening_diary`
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

默认 Compose 配置将容器的数据目录挂载到宿主机 `./shinian-data/`。更新镜像前请先停机并保留独立备份。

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

## 三、为外部工具签发令牌

1. 打开部署好的拾念网页端并登录 → 进入 **「设置 → 联网与 Agent 接入」**；
2. 点击 **「+ 生成新的 Agent Token」**，按需勾选 `read` / `write`（若希望 Agent 能彻底物理删除文章再勾选 `delete`），复制只显示一次的 `shn_...` 明文令牌；
3. 选择工具支持的接入方式，先检查身份与权限。每个工具使用单独令牌。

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

## 多端互联

### 手机和电脑使用同一份记录

1. 在自己的服务器或 NAS 上部署拾念，启用登录。外网访问使用配置好的 HTTPS 域名。
2. 在手机和电脑浏览器里打开同一个地址，登录同一个工作空间。手机上可以选择「添加到主屏幕」，以后直接点图标打开。
3. 用手机保存一条念头，再到电脑刷新查看。用电脑安排一次实践，在手机上重新打开日程，核对标题和时间。

两个浏览器直接访问服务端数据，无需给浏览器签发设备令牌。静态体验版只使用当前浏览器的存储。桌面程序内部的回环端口仅供本机使用。

### 独立桌面工作空间与云端交换记录

首次连接前，请确认选对了工作空间并分别备份两端资料。手机原生客户端单独开发，各客户端支持的记录类型可能不同。

以下步骤适用于 0.1.6 开发版。已安装 0.1.5 的用户继续使用原有版本时，仍需通过主人会话调用 `POST /api/settings/agent-tokens/:id/pair-sync` 为专用读写令牌授权。升级时先更新云端，再更新独立设备。

1. 在浏览器登录云端工作空间，打开「设置 → 多端同步 → 添加电脑」，输入设备名并生成专用令牌。每台电脑单独创建。明文只展示一次。已持有专用读写令牌的设备也可在「联网与 Agent 接入」选择「配对为同步设备」。请勿把整库同步权限授予通用工具。
2. 在独立桌面版填写云端地址和设备令牌。点击「测试云端连接」，对照云端页面核对工作空间标识，再保存配置。地址变化后需要新令牌。为安全起见，旧版未核对工作空间的自动同步会暂停。
3. 在两端各创建一条测试记录，确认完整同步范围后点击「立即双向同步」。这会合并已有记录，并传播修改与删除。核对记录和冲突副本后，按需开启自动同步。
4. 使用支持配对码的手机 App 时，在云端点击「生成手机配对码」。手机需先登录同一个工作空间，并在 5 分钟内兑换。配对码只可使用一次，重新签发会作废旧码。此功能需要对应的手机端版本。
5. 可在云端设备列表撤销指定令牌。撤销会停止使用该令牌的同步与工具访问。设备已有副本和独立登录会话仍会保留。详见[设备授权说明](architecture/decisions/0004-agent-sync-scope-separation.md)和[联调与异常处理](sync-0.1.6.md)。

桌面版与服务端可同步念头、主题、主题关联、经验笔记、实践、日程、成长日记和个人记忆。附件原件、登录会话和模型密钥不随记录同步。换机请另做[完整备份](backup-restore.md)，并单独导出恢复密钥。切勿用云盘同时读写运行中的 SQLite 文件。

### 已开放的接口与后续规划

MCP 和 OpenAPI 目前可供兼容工具按权限调用。后续的 Personal Agent 计划在授权范围内跨应用跟进同一件事，例如准备下一次实践清单、收集用户选定的结果、起草回顾。是否启用设备同步和是否授权外部工具由用户分别决定。
