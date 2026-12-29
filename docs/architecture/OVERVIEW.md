# 拾念 SHINIAN · 架构总览（OVERVIEW）

> 面向第一次读代码的贡献者。目标：**10 分钟内**知道东西在哪、怎么跑、改哪里。

## 1. 它是什么

拾念让手机和电脑通过自托管服务使用同一份记录。浏览器直接访问服务端工作空间，桌面版也可以在本机独立运行，通过设备令牌与服务端双向同步。每个工作空间各自管理 SQLite 和附件，设备之间交换业务记录。

内置 AI 伙伴按授权使用记录。外部工具可以调用 MCP 和 OpenAPI。设备同步权限与内容读写权限相互独立，设计依据见[权限分离决策](decisions/0004-agent-sync-scope-separation.md)。[产品愿景](../SHINIAN-PRODUCT-VISION.md)介绍了后续 Personal Agent 的协作场景。

## 2. 目录结构（只看这一层就够下手）

```
shinian/
├─ src/
│  ├─ core/          运行时内核：网络策略、停机协调、Core 子进程入口
│  ├─ db/            SQLite 打开/迁移/不变量守卫（openGuard）、WAL
│  ├─ server/        Fastify 服务端
│  │   ├─ app.ts         服务工厂（零启动副作用）
│  │   ├─ index.ts       Web CLI 入口（唯一会 listen 的文件）
│  │   ├─ domains/       领域用例（如 captures/deleteCapture）
│  │   ├─ ai/            AI 出站与工具（tools/capabilities、toolCatalog）
│  │   ├─ sync/          同步引擎（protocol / entities / apply）
│  │   └─ *Service.ts    各业务服务
│  ├─ client/        React 19 前端
│  │   ├─ v2/            当前主界面（页面 + 组件 + CSS Modules）
│  │   ├─ features/      新抽出的功能模块（home/state、home/commands、memory）
│  │   ├─ api/           客户端 API（transport/ 传输层 + domains 清单）
│  │   └─ desktop/       桌面模式专用（草稿、工作区）
│  └─ standalone/    无后端的"线上体验版"本地实现
├─ desktop/          Electron 主进程（main.ts / vaultManager / coreRunner …）
├─ drizzle/          **唯一**数据库迁移目录（tenant + control-migrations）
├─ scripts/          构建 / CI / 架构检查 / 维护脚本
├─ tests/            测试（见 docs/architecture/TESTING.md）
├─ docs/architecture 架构文档与阶段报告
└─ integrations/     Hob 原生插件等外部集成
```

## 3. 三种运行模式

| 模式 | 启动 | 说明 |
| --- | --- | --- |
| 桌面（正式） | `npm run build:desktop` 后运行打包产物 | Electron 主进程 fork Core 子进程，独占锁保护数据 |
| Web（开发） | `npm run serve` | 只跑 Fastify，浏览器访问 `http://127.0.0.1:3000` |
| 前端开发 | `npm run dev` | Vite 热更新 |

## 4. 数据在哪

默认在用户目录下的 `.shinian/`：

| 文件 | 内容 |
| --- | --- |
| `tenant.sqlite` | 业务数据（单租户） |
| `control.sqlite` | 账号 / 会话 / 工作区注册 |
| `attachments/` | 附件 |
| `backups/` | 停机备份 |

**规范**：业务数据访问必须在 `runWithTenant(defaultTenant, fn)` 内，否则抛「缺少租户数据库上下文」。

## 5. 继续阅读

| 想知道 | 看 |
| --- | --- |
| 数据模型、迁移怎么写 | `DATABASE.md` |
| 同步怎么设计（实体/冲突/引用） | `SYNC.md` |
| 安全边界（不可破坏的红线） | `AI-SECURITY.md` |
| Agent / MCP 接入 | `AGENT-INTEGRATION.md` |
| 怎么跑测试 | `TESTING.md` |
| 为什么这样设计 | `decisions/` |
