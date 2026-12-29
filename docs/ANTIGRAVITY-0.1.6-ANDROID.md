# 给 Antigravity 的开发任务 · 拾念 Android 0.1.6

请直接在当前拾念项目中实现 Android 端的数据同步保护和设备配对。你和 Codex 同时工作。你只读根目录的接口代码与文档，**只修改 android/ 下的 Kotlin、资源、测试与说明**。Codex 负责云端、桌面、Web 和协议测试。不要切换分支、移动现有改动、提交或推送。不要读取或更改真实工作空间、密钥、现有用户数据和生产服务。测试使用合成数据、独立临时目录与测试模拟器。

## 先解决离线数据丢失

1. 阅读 `data/sync/SyncEngine.kt`、`data/remote/ApiModels.kt`、`data/local/Daos.kt`、各 Repository 和 `AppPreferences.kt`。对照根目录 `src/core/syncQuarantinePolicy.ts`、`src/server/syncEngineService.ts`。保持 `shinian-sync-v1`，不扩大现有实体范围。先用失败用例复现，再修。
2. 核对推送响应中的 `itemResults[]`，按 `entityType + entityId` 匹配。只有 `applied`、经核对的 `skipped_identical` 和确为删除操作的 `skipped_deleted` 可确认。仅当本地仍是发送时的版本、操作和队列序号时清队，避免请求在途的新编辑丢失。空响应、缺项、重复、状态矛盾、未知结果、`skipped_dependency`、`rejected` 和无逐条凭证的旧服务均不得误报成功。保留待处理原文，展示原因、重试或升级提示，避免失败项堵住其他记录。
3. `conflict` 必须与 `conflicts[]` 对照。先保全未上传原文及关联信息，再显示可回看的差异。拉取、普通会话刷新、远程删除和并发修改都必须保护本地待推送版本。念头、主题、行动、日程都要覆盖。主题关联没有完整写入实现时不得静默丢弃。不要把本机未实现的字段用空值覆盖云端。处理好 200 条以上分页、断点续传、重复回包、父记录缺失与同步重入。游标只能越过已应用或已可靠保存为待处理的数据。
4. 本地记录与待同步队列使用 Room 事务。手动与后台同步互斥。服务器地址、登录账号或工作空间变化时停止旧任务，隔离凭据、游标、待上传队列和本地数据，保留旧草稿供用户取回。测试新地址不能改写已绑定配置或向新地址发旧凭据。显式区分在线业务写入与设备同步。配对本身不得自动上传离线存量，首次同步要告知范围并由用户确认。需要修改数据库时，补无损迁移和升级测试，禁用破坏性重建作为兜底。

## 再接入一次性配对码

- 在「我的 → 服务器连接与多端同步」保留旧设备令牌输入，新增配对码入口。先登录已确认的同一台服务。在已登录的 Web 工作空间里打开「设置 → 多端同步」生成 5 分钟有效的一次性码。配对码只放请求体，不放 URL、日志、分析事件或持久化存储。
- 用普通主人会话 Cookie 调用 `POST /api/settings/sync/pairings/redeem`，**不带 Agent Bearer**。JSON 请求为 `{"code":"用户输入的配对码","deviceName":"我的手机"}`。成功响应包含 `{secretToken, token, workspaceId, protocolVersion}`。其中 `secretToken` 是只返回一次的 `shn_` 设备凭据，`token` 至少有 `id`、`name`、`scopes`。权限为 `read + write + sync`，协议为 `shinian-sync-v1`。遇到失效、已使用、被撤销、401、403、429、网络超时等，保留旧配置并提示重新登录或申请新码。不要循环兑换。
- 仅向用户确认过的服务发送新设备 Bearer，请求 `GET /api/agent/v1/sync/status`，不携带会话 Cookie。把兑换得到的 `workspaceId` 放进请求头 `X-Shinian-Workspace-Id`。核对响应体和同名响应头都与兑换结果一致、`protocolVersion` 匹配、`canPush` 为 true 后，再用 Android Keystore 保存设备令牌并绑定服务、工作空间和当前账号。保持同步开关由用户控制。使用旧令牌时先主动核验状态和目标。
- 绑定后，每次访问 `/api/agent/v1/sync/*` 都带上这个工作空间头，核对成功响应的同名头后才能落库。缺失、不同或收到 HTTP 409 时立即暂停、保留本地进度并提示核对目标。HTTP 401 或 403 时暂停自动重试并保留待上传数据。旧服务缺少新接口时明确提示升级，不推断默认授权。
- 联调样例在 [tests/sync001/fixtures/android-0.1.6.json](../tests/sync001/fixtures/android-0.1.6.json)。这是合成数据，配对码和令牌仅供 MockWebServer 使用。S10 已核对真实测试服务器的响应结构。读取样例的 `pushRequest` 和 `pushResponse`，检查处理后的待同步键集合等于 `expectedPendingKeys`。回包顺序与发包顺序不同。另测请求发出后本地再编辑、重复回包和缺项。
- [0.1.6 同步协议与验收](sync-0.1.6.md)列出接口、错误和设备授权边界。请将测试样例复制到 Android 测试资源或在测试时只读载入，不要修改根目录文件。遇到接口分歧列出请求、实际响应和建议。

## 验收与交付

- 覆盖混合成功/拒绝、缺依赖、冲突、远程删除、失败后重试、发送途中再编辑、重复回包、切换服务、配对过期/重放/撤销、错误工作空间、无网重启、升级保留数据。用至少 10 条离线记录与 201 条分页样本，核对每条原文都能找回，重复同步无新增副本。
- 在 `android/` 运行 `.\gradlew.bat :app:testDebugUnitTest :app:assembleDebug`，具备隔离模拟器时再做真实联调。禁止清空用户设备。报告实际执行过的测试、结果、修改文件、剩余风险和需要 Codex 配合的事项。未运行和模拟验证要单列。
