# 拾念 SHINIAN

[工作区 API 与迁移指南](docs/workspace-api-contract.md)

单机单人使用的记录工具：把「试过什么、结果如何、条件是什么」留下来，下次遇到同类问题时能找回来并核对。

记下念头 → 试一步 → 记录真实结果 → 沉淀一条可复用的经验 → 下次找回并复用。

## 功能与限制

| 功能 | 入口 | 关键限制 |
|---|---|---|
| 念头 | `/`、`/capture/:captureId` | 正文 ≤4000 字，纯文本，无分类与标签 |
| 尝试与结果 | `/attempt/:attemptId` | 状态 `todo / in_progress / done / cancelled`；结果需手动填写，无结果不因时间经过显示成失败 |
| 手动关联与反链 | 念头、尝试详情 | 只记录真实关系，不做相似度推断 |
| 知识网络 | `/graph` | 全局图默认 240 节点（可调 600），局部图按稳定 ID 读全量；无向量检索、无布局保存 |
| 主题 | `/topics`、`/topics/:topicId` | 成员为稳定 ID 集合，不复制正文、不移动原记录；`next_attempt_id` 只固定已有未完成尝试 |
| 主题导出 Markdown | 主题详情 | 一次性独立 ZIP 副本，≤2000 文件 / ≤2000 尝试 / ≤20 MiB，不导入、不同步 |
| 经验笔记 | `/experiences`、`/experience/:id` | 至少 1 条、最多 8 条仍可访问的来源；修订走 `revision` CAS |
| 问我的记录 | `/ask` | 问题 ≤500 字；一次最多 8 条来源 / 12000 字符；只读，不创建任何记录 |
| 检索词扩展 | `/ask` 关键词区 | 最多 5 项、单项 ≤40 字、合计 ≤120 字；落地仍为子串匹配 |
| 阶段回顾 | `/review` | 单次范围 ≤366 天、读取 ≤500 条、发送 ≤80 条 / 16000 字符 |
| 下一步行动 | `/next-action/:nextActionId` | 复用 `attempts`（`origin='review_next_action'`），可选同时建日程 |
| 日程 | `/schedule` | 仅手动创建；单次范围查询 ≤62 天，跨日安排 ≤7 天；无重复日程与外部日历同步 |
| 研究（GitHub） | `/research`、念头详情 | 官方 REST 只读；候选 ≤10、深入 ≤3；Token 可选 |
| 操作动态 | `/activity` | 从业务表派生的最近事件，不保留完整变更历史 |
| AI 设置 | `/settings/ai` | OpenAI 兼容 Chat Completions，首页辅助对话提供 SSE |
| 规划 | `/api/plans` | 手动计划、版本历史、AI 草案、明确确认 |
| 个人记忆与知识关系 | `/api/memories`、`/api/knowledge-relations` | 可追溯来源，记忆可禁用，AI 关联待用户确认 |
| 导出与备份 | 设置页、`scripts/` | JSON 导出 `schemaVersion: 8`；SQLite 完整备份/恢复**要求先停机冻结写入**，见「备份与恢复（正式口径）」 |

## AI 的边界

六个 AI 功能，全部只读 + 用户确认后写入：帮我试一步、参考旧经验、阶段回顾、问我的记录、检索词扩展、GitHub 仓库调研。

- 只发送用户勾选的记录：一次 1–8 条、≤12000 字符（回顾 ≤16000 字符）
- 服务端在预览与生成时各自重新计算范围；越界来源返回 400 `source_out_of_scope`，预览后范围变化返回 409 `context_changed`（主题导出为 409 `export_scope_changed`）
- 模型返回的 `sourceId` 必须属于本次发送集合；编造、改写、跨记录引用按 `invalid_response` 失败
- 模型输出中的任何 URL、链接、来源文本都不采信；来源 chip 与站内链接由服务端按真实 ID 生成
- 回答区分 `observation`（记录中的观察，可带条件）与 `inference`（模型推断），推断明确标注不是事实
- API Key 用本地 `db/master.key` 加密保存，不进 JSON 导出、不进仓库
- 不创建尝试、不改状态、不写引用、不自动排日程；「记成经验」「把这条变成下一步」是用户点按钮触发的独立动作

## 检索

参数化 `LIKE` 子串匹配，覆盖念头原文、尝试标题与结果，并做一跳真实关系扩展（`attempt_references`、`capture_links`）。
没有向量检索、embedding、拼音或跨语言扩展，不使用结果评价或相似度百分比排序。
「换些关键词找找」是模型生成的字面替代表达，落地仍是子串匹配。

## 数据模型

数据库迁移位于 `drizzle/migrations/`，服务启动时按顺序应用。

| 表 | 内容 |
|---|---|
| `captures` | 念头与经验（`kind` 为 `thought` / `experience`） |
| `attempts` | 尝试：状态、预计耗时、结果文本、`observed_at` |
| `capture_links` / `attempt_references` | 记录间手动关联、尝试对记录的引用 |
| `experience_notes` / `experience_sources` / `experience_attempts` | 经验的条件、限制、依据快照、后续采用版本 |
| `topics` / `topic_members` | 主题与成员关系 |
| `schedule_blocks` | 日程块（时区按 `Intl` 本地实现） |
| `stage_reviews` | 已保存的阶段回顾 |
| `research_runs` / `research_sources` / `github_settings` | 研究任务、取回的资料来源、GitHub 设置 |
| `record_queries` | 问答过程记录（不进 JSON 导出） |
| `ai_settings` / `ai_generations` | 模型配置与生成记录（不含明文密钥） |
| `accounts` / `workspace_owner` / `sessions` / `mutation_receipts` | 唯一工作区管理员、会话、幂等回执 |
| `plans` / `plan_versions` / `plan_drafts` | 正式计划、历史版本、待确认建议 |
| `memories` / `knowledge_relations` | 用户确认的记忆、带依据的知识关系 |

## 目录结构

```
src/client/     React 19 页面与组件（20 个路由，约 3.8 万行）
src/server/     Fastify 5 路由与服务（约 120 个接口，约 2.2 万行）
src/db/         Drizzle schema 与连接
drizzle/        迁移 SQL 与 drizzle-kit 元数据
scripts/        验收脚本：API、状态一致性、备份恢复、浏览器 E2E
docs/           接口契约与实现记录
```

## 运行

升级现有数据库前先备份，并在副本上验证迁移。首次运行需要指定工作区管理员。旧库使用一个已存在的用户名，新库可指定新用户名。应用迁移时旧会话会失效。

```powershell
npm install
npm run build
$env:SHINIAN_OWNER_USERNAME = '你的用户名'
$env:SHINIAN_OWNER_PASSWORD = Read-Host '工作区密码，至少 12 字符' -MaskInput
npm run serve
```

默认服务地址为 `http://127.0.0.1:3000`。设置成功后可清除进程启动环境中的账号和密码，后续启动读取 SQLite 中的管理员与密码哈希。重置密码时用同一用户名、新密码和 `SHINIAN_RESET_OWNER_PASSWORD=1` 启动一次，再移除重置变量。配置文件可显式通过 `node --env-file=.env.local --import tsx src/server/index.ts` 加载。

开发模式：`npm run dev`（Vite）与 `npm run serve`（API）分别启动。

## 验收

```bash
npm run typecheck        # tsc --noEmit
npm run test:workspace   # 隔离 SQLite 与假模型，验证工作区端到端流程
npm run test:security    # 未登录拒绝、密钥不泄露、参数校验、错误不泄露、多账号守卫
npm run test:planning    # 规划系统 18 项验收：草案/接受/幂等/冲突/步骤决定/AI 边界
npm run test:schedule:general  # 通用日程：重复展开/冲突/空闲候选/夏令时/边界
npm run test:practice    # 实践与经验：草案确认/部分接受/拒绝/幂等/追溯
npm run test:memory      # 个人记忆：候选→确认/停用/过期/去重/冲突/预算/开关
npm run test:api         # 其余 test:* 同理：search / consistency / ai / experience / activity
npm run test:review      # review / links / ask / topics / export / backup
npm run test:e2e         # 浏览器 E2E（需本机 Chrome，puppeteer-core）
npm run test:all         # 顺序跑完所有 python 用例
npm run verify           # 主库启动核对
npm run backup           # 整库备份到 backups/（旧单库口径，不含控制库与附件）
npm run backup:all       # 控制库 + 全部租户库成套备份（含 manifest、附件与校验和）；正式灾备用 --offline
npm run test:backup      # 备份/恢复演练 319 项（旧单库 178 + 全量包 141：停机清单字段、在线拒绝、路径越界）
npm run test:export      # JSON 导出 92 项（唯一临时根 + 显式控制库/资料目录/测试密钥）
```

备份/导出验收脚本都在系统临时目录下新建唯一根，并把控制库、业务库、资料目录、备份/恢复目录与测试密钥
显式传入；路径解析后越界或回退到仓库 `db/`、`backups/` 会立即失败（见「备份与恢复（正式口径）」）。

浏览器验证仅在本机 Chrome 无头模式 1280×900 与 390×844 两个视口完成；未在真实手机、Firefox、Safari 上验证。

## 备份与恢复（正式口径）

完整说明见 [docs/backup-restore.md](docs/backup-restore.md)。要点：

- **正式支持范围：停止应用服务及其后台写入（或等价的全局写入冻结）后，才执行完整备份。**
  未冻结的在线备份**不承诺**「控制库与业务库落在同一个恢复点」。
  控制库与业务库是两次独立 SQLite 快照，没有跨库事务；在线备份有可能产生跨数据库混合时点。
- **不得把未冻结的在线备份承诺为同一恢复点。** 备份清单 `consistency.status` 如实标注：
  `stop-the-world-verified`（声明停机且全程未观察到写入）/ `mixed-point-in-time-possible`（未声明冻结）/
  `mixed-point-in-time-observed`（窗口内确实观察到写入）；`sameRestorePointGuaranteed` 只在第一种情况为 `true`。
- **「文件完整性」≠「跨数据库一致性」。** 前者（`integrity_check`、逐文件 `sha256`、附件哈希与
  业务库 `content_hash` 对齐）由备份清单保证；后者只有停机冻结后才成立，恢复端也不会把它补回来。
- **`backup-all.mjs` 会拒绝不安全操作**：用只读探针（`PRAGMA data_version` 变化 + `-wal` 增长）检测运行中的写入者，
  默认模式或 `--offline` 下检测到写入即退出码 2、不创建备份目录；确需在线快照必须显式 `--online`。
  声明停机不会被这一限制拖累：停机后 `--offline` 备份仍是正常退出码 0。
- **主密钥必须独立保管**：默认**不**进备份包（只记指纹 `mk1:`）。密钥与密文放在一起等于没加密；
  恢复时用 `--master-key-file` 提供同一把钥匙，脚本校验指纹并实际解密一条凭据。
- **旧格式备份的限制**：旧单库 `.sqlite` 备份没有控制库、没有附件原件；旧 `manifestFormat=1` 多库目录备份
  同样**缺附件**。新恢复 CLI 直接拒绝旧格式，旧包只能按原停机数据库口径处理，并依赖另行保留的附件与密钥。
- 官方流程：`node scripts/backup-all.mjs --offline …` → `node scripts/restore-backup.mjs --bundle … --target …`。
  语法检查请用 `node --check scripts/backup-all.mjs`（不要用 `node -e "import(...)"`，那会让 CLI 在没有参数时真跑起来）。
- 备份/导出的验收脚本一律在 `tempfile.mkdtemp()` 建的**本次唯一临时根**内跑，显式指定控制库、业务库、
  资料目录、备份目录、恢复目录与测试密钥；测试模式下任何路径经 `realpath`（含符号链接与 Windows 目录联接）
  后越界、或指向仓库默认 `db/`、`backups/`，都会立即失败且不写入。

## 已知边界

- 单人工作区采用唯一管理员和密码登录，多人部署各自使用独立实例和数据库。
- 无 JSON 导入；恢复依靠整库 SQLite 备份 + 启动迁移
- 首页 AI 辅助支持流式输出。自动记忆、外部工具执行、MCP 与多模型中心尚处于设计阶段。
- 检索为 `LIKE` 子串，未启用 FTS5，未在上万条记录量级压测
- 日程无重复规则、无外部日历同步、无系统推送；DST 只对 `America/New_York` 边界做过自动化验证
- JSON 导出为 `schemaVersion: 8`，包含工作区业务数据，排除会话、凭据及未确认的模型建议。
- 真实模型质量只做过有限人工核对，其余 AI 流程用固定响应的假模型验证协议、结构与失败分类，不代表回答质量
