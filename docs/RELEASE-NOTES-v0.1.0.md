# 拾念 SHINIAN v0.1.0 — Local-first AI Personal Growth Workbench

> **让想法自由生长，让行动自然发生，让成长有迹可循。**
>
> *Let thoughts grow freely, let actions happen naturally, and make personal growth traceable.*

欢迎来到 **拾念 SHINIAN** 的首个开源桌面版发行候选 **`v0.1.0`**！
拾念是一款 **Local-first、开源（MIT）、以真实记录和严格隐私边界为底座** 的个人成长桌面工作台（Electron 45 + React 19 + Fastify 5 + SQLite / Drizzle），同时保留自部署 Web 模式。

---

## 📦 下载与校验（Windows x64）

| 安装包 | 适用场景 | 大小 | SHA-256 |
| :--- | :--- | :---: | :--- |
| **`Shinian-0.1.0-win-x64-setup.exe`** | 推荐：NSIS 向导安装，支持自选目录，数据默认随安装目录收纳（`<安装目录>\data` 与 `app-data`），免 Node.js 环境 | 137.11 MB | `04f5a1e65d58925bccb505832558b4379bab1442c9b91521faf549c6edffa862` |
| **`Shinian-0.1.0-win-x64-portable.exe`** | 免安装便携版，数据自动写入程序同级目录，即用即走 | 124.59 MB | `687d1dc08fc970a6c6900d93a3c32327c61a1d9fa569cc91199ba0caad0a315a` |
| **`SHA256SUMS.txt`** | 完整 SHA-256 校验文件 | — | 下载后可用 `Get-FileHash -Algorithm SHA256 <文件>` 比对 |

> **⚠️ 首次运行提示（如实披露）**：当前 `v0.1.0` 为社区开源预览构建，尚未采购商业代码签名证书。Windows SmartScreen 首次启动可能弹出「未知发布者」提示；核对上述 SHA-256 一致后，点击「更多信息 → 仍要运行」即可。

---

## ✨ v0.1.0 核心亮点（中文）

### 1. 完整本地个人成长工作流（开箱即用，绝不静默污染空库）
- **念头 → 实践 → 经验 → 主题/规划/日程 → 成长日记 → AI 伙伴复盘** 全链路贯通；移除首次启动繁琐向导，默认一体式目录开箱即用。
- **新手引导 + 一键可清除体验样本**：首次进入空工作空间提供三步上手引导，用户可按需一键加载覆盖全链路的 `sample_v1_*` 体验样本（长期记忆样本严格保持未激活 `candidate` 态，日记自动避让已有日期），并可随时在首页或设置页一键彻底清除，绝不误删真实记录。

### 2. 成长日记完整数据库闭环与防隐私复活
- 落地租户库迁移 `0028_growth_diaries.sql`（日记主表 + 不可变历史修订快照 + 来源关联表 + 8 个 `AFTER DELETE` 删除清洗触发器）。
- **删除即彻底清洗**：原始念头、实践或经验一旦硬删除，SQLite 触发器即时置空日记来源、历史修订及 AI 草稿中的对应摘录，绝不出现“已删原文在日记或导出中复活”。

### 3. 全库 Markdown Vault 一键导出（随时带着纯文本离开）
- 在「设置 → 7. 数据导入导出」一键导出全部 9 大类用户纯文本资产为标准 Markdown 目录树 ZIP（`01-念头/` ～ `09-伙伴对话/`），附带 YAML frontmatter、相对双链、`README.md` 与逐文件 SHA-256 `manifest.json`。
- 严格排除主密钥、`ai_settings` 凭据密文与二进制附件，同样执行已删来源零复活保护；保留原有全量 JSON 与单主题 Markdown ZIP 导出。

### 4. 内置停机一致灾备恢复 + 恢复密钥换机闭环
- **开发态与打包版统一内置**纯 Node 停机灾备恢复引擎：串行停止 Core 子进程并核验可信退出回执（期间保持 Vault 排他锁不释放）→ 检查无非空 WAL → 备份库文件、元数据与全量附件并生成逐文件 SHA-256 清单；恢复前自动留存 `pre-restore-*` 安全回滚点，失败自动回滚。
- **恢复密钥（Recovery Key）**：基于 `scrypt`（`N=32768, r=8, p=1`）+ `AES-256-GCM`（`vaultId` AAD 绑定）+ `mk1:` 指纹常量时间比对，支持 6×4 无歧义高熵口令生成、本机重封与换机导入。
- **老 Vault 受控增量升级**：普通启动默认拒绝静默迁移；检测到新版本前向 SQL 迁移时自动留存 `pre-migration-*` SHA-256 快照后再受控应用增量升级。

### 5. 严格可验证的 AI 出站隐私门禁（P0-01 全量收口）
- 全部业务模型调用通道统一接入服务端 `outboundGuard` 显式授权门禁（`grant + ledger + seal`），无授权白名单已永久清空冻结，全仓 `src/server/**` 零 `grant: null`。
- 真正发起请求前执行 `recheckGrantAtSend()` 发送时复检（fail-closed）；每次回复清晰披露 `候选 / 实际发送 / 模型引用 / 扣留裁剪` 四态。
- 未配置模型时全程零外网请求；支持本机模型（Ollama / LM Studio 等）与远程 BYOK；桌面壳层默认硬关闭 L3 联网研究与第三方 MCP 执行。

### 6. 首屏冷启动按需拆包提速
- 30+ 路由页面全面切换为 `React.lazy` + `<Suspense>`，并将 Cytoscape 知识图谱重依赖拆入独立 `vendor-graph` 分包。
- 主入口 `index.js` 从 **`2,959.90 kB`** 降至 **`193.70 kB`**（**-93.5%**），首页首屏核心 JS 合计缩减 **-68.7%**。

---

## 🔒 安全与隐私三层边界（如实说明）

1. **本地存储**：业务数据保存于本地 `.shinian/control.sqlite`、`.shinian/tenant.sqlite` 与 `.shinian/attachments/`（明文 SQLite）；如需全盘静态加密请开启操作系统磁盘加密（Windows BitLocker / macOS FileVault / Linux LUKS）。
2. **主密钥与凭据**：主密钥仅用于加密保存本机 AI / GitHub / MCP 凭据，优先由操作系统安全存储（Windows DPAPI / `safeStorage`）封存，永不进仓库、不进文本导出、不进停机备份包。
3. **AI 出站**：关闭长期记忆或删除记录仅影响后续请求与本地召回，已发送至第三方模型服务端的内容无法声称撤回。

---

## 🌍 Highlights (English Summary)

**SHINIAN (拾念) v0.1.0** is an open-source (**MIT**), local-first AI personal growth desktop workbench built with Electron 45, React 19, Fastify 5, and SQLite/Drizzle.

- **Complete Local Growth Loop**: Capture Thoughts → Try Small Attempts → Distill Reusable Experiences → Organize via Topics, Plans & Schedule → Reflect in Growth Diaries & AI Companion — all stored locally on disk.
- **Zero-Friction Onboarding**: Launches directly without blocking setup wizards; offers an opt-in, one-click removable sample dataset (`sample_v1_*`) that never silently pollutes empty workspaces and strictly keeps sample long-term memories in unactivated `candidate` state.
- **One-Click Full Markdown Vault Export (ZIP)**: Export all 9 categories of plain-text records into a standard Markdown folder tree with YAML frontmatter, relative links, `README.md`, and per-file SHA-256 `manifest.json` — zero credentials leaked, zero deleted excerpts resurrected.
- **Built-in Offline-Consistent Backup, Restore & Recovery Key**: Stops the embedded Core cleanly under exclusive Vault lock, verifies WAL and per-file SHA-256, creates automatic `pre-restore-*` rollback points, and supports cross-machine key migration via `scrypt` + `AES-256-GCM` Recovery Key envelopes.
- **Strict Fail-Closed AI Outbound Gate**: 100% of model call sites enforce explicit `grant + ledger + seal` checks with send-time revalidation (`recheckGrantAtSend`), zero silent outbound calls without user BYOK configuration, and transparent disclosure of `candidates / sent / cited / withheld`.
- **Faster Cold Start**: Route-level `React.lazy` splitting + isolated Cytoscape `vendor-graph` chunk cuts the main entry bundle by **93.5%** (`2.96 MB → 193.7 kB`).

---

## ✅ 自动化验收基线 / Verification

- `npm run typecheck:all` (Client + Desktop + Core): **0 errors**
- `npm run test:unit`: **341 / 341 passed** (`memory001` 192 + `boot003d` 132 + `diary001` 10 + `stage4` 7)
- `npm run build:release-candidate` + `verifyCoreBuild`: **83 Core ESM modules verified (`badSpecifiers: 0`)**
- 真机安装验收清单请参考：[docs/RELEASE-SMOKE-CHECKLIST.md](https://github.com/Sansi-34/shinian/blob/v0.1.0/docs/RELEASE-SMOKE-CHECKLIST.md)
- 完整变更历史请参考：[CHANGELOG.md](https://github.com/Sansi-34/shinian/blob/v0.1.0/CHANGELOG.md)
