# DESKTOP-001A · Vault 共享领域契约（共享契约 · 非 Node 代码复用）

> 任务：`SHINIAN DESKTOP-001A`（Phase 1 第一批）— Vault 工作空间与主密钥托管
> 归属：VAULT 工作流；源码实现见 `desktop/vaultTypes.ts`、`desktop/vaultManager.ts`、`desktop/keyStore.ts`
> 上位文档：`docs/DESKTOP-001A-CONTRACT.md`（并行工作流唯一接口约定）、`docs/SHINIAN-LOCAL-FIRST-ARCHITECTURE.md` §6
> 读者：人类维护者、CORE / SHELL 工作流、**未来原生 iOS 客户端（SwiftUI + GRDB）**
> 日期：2026-11-30
> 状态：源码 + 类型检查完成；**所有运行时行为一律 `UNVERIFIED`**（契约 §0.5 / §6：本轮只做源码与静态检查）

---

## 0. 一句话边界

> **这是「数据在哪、叫什么、怎么判定归属与安全」的跨端共享领域契约，不是一段可以搬去 iOS 的 Node 代码。**
> iOS 客户端必须**自己实现**文件布局、锁、密钥信封与 SQLite 访问，但必须**与本文的字段名、目录名、
> 版本语义、指纹算法、锁语义逐字对齐**，否则两台设备无法互相识别、恢复与协同。

本契约只描述第 [1] / [2] / [5] / [6] / [7] / [8] / [9] 层的**物理边界与不变量**；
表结构与业务语义归 CORE（`src/**`）与 `SHINIAN-GROWTH-SYSTEM-DESIGN.md`。

---

## 1. 九层数据归属（架构文档 §6 的工程化落地）

| 层 | 数据类别 | 物理位置 | 本契约规定的不变量 |
|---:|---|---|---|
| **1** | 权威业务数据 | `<Vault>/.shinian/control.sqlite` + `tenant.sqlite` | 唯一权威事务源；SQLite 双库**不能跨库事务**；正常停机后不留 `-wal`/`-shm` |
| **2** | 原始资料 | `<Vault>/.shinian/attachments/` | 文件名与 `resources.content_hash`（SHA-256）对齐；**禁止符号链接/目录联接逃逸** |
| **3** | 成长事件及来源关系 | 从第 1–2 层实时投影（零复制） | 不建立第二事实孤岛；原记录删除后派生事件即消失 |
| **4** | 成长日记及确认版本 | 未来在 `tenant.sqlite` 内增设（本阶段**不建表**） | AI 草稿与用户确认版本严格区分 |
| **5** | 可重建索引 | `<Vault>/.shinian/cache/` | **纯派生**：可随时清空重建；不进灾备权威主集、不进同步协议 |
| **6** | 用户本机配置 | OS `userData/app-config.json` + `userData/logs/` | 绑定本机；**不随 Vault 迁移**；严禁任何秘密 |
| **7** | 独立安全密钥 | OS `userData/keystore/<vaultId>.key.enc` | **永不以明文进入 Vault 目录**；Vault 内只留非敏感指纹 `mk1:...` |
| **8** | 开放格式导出 | `<Vault>/exports/` 或用户任选的外部目录 | 供人类与其它工具读取；**默认不含加密凭据与主密钥** |
| **9** | 完整灾备 | `<Vault>/.shinian/backups/`（`auto-pre-upgrade-*` / `manual-*`） | 遵循 `P0-02` `manifestFormat=2`，只在**三层停机确认**后产出 |

**第 [7] 层与其它层的关键区别**：它**不在 Vault 里**。Vault 可以整个拷走、同步、导出、打包，
密钥都不会跟着走 —— 这是「Vault 丢失 ≠ 数据永久不可读，Vault 泄露 ≠ 密钥泄露」的设计前提。

---

## 2. 目录布局（严格，不增层级、不改名）

```text
<OS userData>/                            # 第 [6] / [7] 层，绑定本机，不随 Vault 迁移
├── app-config.json                       # 非敏感本机偏好（见 §4）
├── keystore/<vaultId>.key.enc            # 第 [7] 层：主密钥**信封密文**（0600 尽力）
└── logs/desktop-main.log                 # 脱敏日志（严禁正文/密钥/令牌）

<UserSelectedVault>/                      # 用户自主选择的本地工作空间（"Vault"）
├── .shinian/
│   ├── vault.json                        # 版本 + 身份 + 指纹（见 §3）
│   ├── control.sqlite                    # [1] 控制库
│   ├── tenant.sqlite                     # [1] 权威业务库
│   ├── attachments/                      # [2] 原始资料
│   ├── cache/                            # [5] 可重建索引（可安全删除）
│   ├── backups/                          # [9] P0-02 灾备包 / 升级前快照
│   └── locks/vault.lock                  # 进程排他锁（见 §6）
└── exports/                              # [8] 开放导出默认目录（可改到外部路径）
```

不变量：

1. `.shinian` 与 `exports` 是唯一允许在 Vault 根下出现的两项；**不得**在 Vault 根再放别的运行时目录。
2. `locks/vault.lock` 是锁文件唯一合法位置；锁**不在** `userData` 里（它必须跟随 Vault 走，否则跨机/双开会双写）。
3. 所有路径在**使用前**都经过 `assertNoLinkChain`：逐级 `lstat` 拒绝符号链接与 Windows 目录联接，
   `realpathSync.native` 必须与字面路径严格一致，解析失败即拒绝（**不 fallback 字面路径**）。
4. 目录创建一律「先校验链、再逐级非递归 `mkdir`」，不使用 `fs.mkdir(..., {recursive:true})`。

---

## 3. `vault.json`：字段与版本语义

### 3.1 字段白名单（写入字段清单）

| 字段 | 类型 | 说明 |
|---|---|---|
| `vaultId` | `string`（uuid v4） | Vault 唯一身份；也是密钥信封文件名 |
| `formatVersion` | `number` | **格式**版本（目录/文件结构契约），当前 `1` |
| `schemaVersion` | `number` | **数据库** schema 版本（迁移由 CORE 的 `__shinian_migrations` 执行），当前 `1` |
| `masterKeyFingerprint` | `string` | `mk1:` + sha256(主密钥) 的 64 位小写 hex（见 §5.3） |
| `label?` | `string` ≤120 | 用户可见名称（非敏感） |
| `createdAt` | ISO8601 | 创建时间 |
| `updatedAt` | ISO8601 | 最近写入时间 |
| `isSyncFolder` | `boolean` | 创建/打开时是否命中同步盘特征（仅提示） |
| `writtenBy` | 字面量 `'shinian-desktop'` | 写入方标记，便于未来迁移分流 |

**永不写入**：主密钥、任何口令、任何令牌、provider 凭据、课程/念头正文、附件内容、路径以外的用户数据。
指纹是**单向摘要**，不是密钥，也不可用于解密。

### 3.2 版本语义（fail closed）

| 情形 | 行为 |
|---|---|
| `formatVersion > 当前支持版本(1)` | **拒绝打开**，错误码 `vault_format_unsupported`，提示「请升级拾念桌面版」 |
| `formatVersion < 当前支持版本` | 进入迁移钩子 `migrateVaultJson(document, fromVersion)`；本轮为**空实现**（直接以 `vault_format_unsupported` 拒绝并说明「迁移未实现」），因为当前只存在版本 1 |
| `formatVersion` 缺失/非 ≥1 整数 | `vault_corrupt` |
| `schemaVersion > 当前` | 允许打开但记录诊断（数据库迁移判定归 CORE）；**旧软件不得打开新 schema 的库**必须由 CORE 在迁移前拦截 |

迁移实施时的硬前置（架构文档 §5.2.4）：**先做升级前停机快照**（`backups/auto-pre-upgrade-*`，三层停机确认后产出），
再在独立事务中执行数据库迁移；失败立即终止并提供回滚到快照。桌面端不提供「静默迁移」。

### 3.3 解析规则

- 只接受**严格 JSON**；损坏/截断 → `vault_corrupt`（不做「尽力猜测修补」，避免把损坏文件当正常 Vault）。
- 缺 `.shinian/vault.json` → `vault_not_found`（区分「不是 Vault」与「Vault 损坏」）。
- 目标目录已有 `vault.json` → `createVault` 拒绝（`vault_already_exists`），绝不覆盖。

---

## 4. `app-config.json`（第 [6] 层，非敏感本机偏好）

字段由 Lead 2026-11-30 裁决**定稿**，SHELL / VAULT 共用同一份 `AppConfig` 定义（`desktop/vaultTypes.ts`）：

```ts
interface AppConfigVaultRef { vaultId: string; vaultPath: string; label?: string; lastOpenedAt?: string }
interface AppConfig {
  formatVersion: 1;
  activeVaultPath: string | null;
  vaults: AppConfigVaultRef[];
  window?: { width: number; height: number; x?: number; y?: number };
  theme?: string | null;
  timezone?: string | null;
  lastBackupAt?: string | null;
}
```

- **回落策略**：文件缺失（首次启动）→ `{formatVersion:1, activeVaultPath:null, vaults:[]}`；
  JSON 损坏或字段非法 → 同上（或逐字段回落默认值），并通过 `{config, recovered:true, reason}` 告知上层，
  **上层不得因配置损坏而崩溃**。
- **写盘**：临时文件（`wx`，0600）+ `fsync` + `rename` 原子替换，UTF-8、结尾 `\n`。
- **禁止**：密钥、令牌、凭据、正文。`vaults[].vaultPath` 是本机路径（可含用户名），属于本机配置允许范围，
  但**不得**把它写进日志正文以外的共享导出物。

---

## 5. 主密钥托管（第 [7] 层）

### 5.1 落盘形态（只有两种，永无明文）

```text
userData/keystore/<vaultId>.key.enc     # 信封 JSON，UTF-8，0600（POSIX 尽力）
```

| 后端 | 信封字段 | 说明 |
|---|---|---|
| `safeStorage` | `envelopeVersion, vaultId, backend:'safeStorage', ciphertextB64, createdAt` | 密文由 OS 安全存储（macOS Keychain / Windows DPAPI / Linux libsecret）加密后再 base64 |
| `passphrase` | `envelopeVersion, vaultId, backend:'passphrase', kdf{name:'scrypt',N,r,p,keyLength,saltB64}, ivB64, authTagB64, ciphertextB64, createdAt` | KEK = `scrypt(口令, salt, 32, N=32768, r=8, p=1)`；主密钥用 AES-256-GCM（12B IV、16B tag）加密 |

**降级规则（契约 §5.3.5）**：`safeStorage` 不可用、不可用判定抛错、或 Linux 后端为 `basic_text`
→ 必须走口令派生 KEK，并在 `getStorageBackend().reason` 写明**具体原因**；
两条路都不可用 → 抛 `vault_key_unavailable`，**绝不明文落盘**。

跨端约束：信封的 `backend` 字段是**解密方**的选择依据，不是加密时的偏好。
一个 `safeStorage` 信封**只能**由同一 OS 用户在同一机器族解开；跨机恢复必须通过显式「恢复密钥」流程
（导出 32 字节密钥 / 再按 `passphrase` 信封导入），**不得**把 keystore 目录当同步对象。

### 5.2 内存规则

- 明文主密钥**只允许**是内存 `Buffer`（32 字节）。
- 不进日志、不进错误信息（错误信息只含错误码与原因）、不进 `vault.json`、不进 IPC 返回值以外的地方。
- 用完立即 `fill(0)`（本实现：`createVault` 的 `finally`、`openVault` 的 `finally`、scrypt KEK 的 `finally`）。
- **已知局限**：`safeStorage.encryptString()` 与 `scrypt` 口令都只接受 JS `string`，该中间字符串无法清零
  → 标 `UNVERIFIED`（尽力而为，详见交付报告）。

### 5.3 指纹语义 `mk1:`

```text
masterKeyFingerprint = "mk1:" + lowercase_hex( sha256(masterKeyBytes) )    // 64 hex
```

- 用途**只有一条**：判定「这份密钥文件」是否与「这个 Vault」配对（`openVault` 一致性校验）。
- 它**不是**密钥派生材料、不参与加密、不可逆推主密钥；可安全出现在 `vault.json`、日志与 UI。
- 算法必须跨端一致：iOS 端用 `CryptoKit.SHA256` 对同一 32 字节算同一个值，才能校验跨机恢复是否成功。
- 前缀 `mk1:` 是算法版本标记；未来更换摘要算法时必须升级前缀（例如 `mk2:`），旧值必须仍可读。

---

## 6. 锁协议 `<Vault>/.shinian/locks/vault.lock`

### 6.1 文件结构

```json
{ "lockFormatVersion": 1, "vaultId": "<uuid>", "pid": 12345,
  "startedAt": "ISO8601", "heartbeatAt": "ISO8601", "hostname": "<short host>" }
```

### 6.2 获取（`acquireVaultLock`）

1. 用**排他创建** `open(lockFile, 'wx', 0600)` 写入完整文档 + `fsync`：并发创建只有一个成功。
2. `EEXIST` 时读既有内容：
   - **不可解析** 且文件年龄 `< 30s` → 视为「另一进程正在创建中」，抛 `vault_locked`（不夺锁）；
   - **不可解析** 且年龄 `≥ 30s` → 判定陈旧锁，删除并记录原因后重建；
   - 可解析：`pid == 本进程` 且未登记为活跃锁（上次异常退出残留）→ 回收重建；
   - 可解析：`pid` **存活** → 抛 `vault_locked`（详情含 pid / startedAt / heartbeatAt）；
   - 可解析：`pid` **已死** → 判定陈旧锁，删除并记录原因后重建。
3. 存活判定：`process.kill(pid, 0)`；`ESRCH` = 已死；`EPERM` 或未知错误一律按**存活**处理（fail closed，绝不夺可能仍在写入的锁）。
4. 重建最多重试 3 次，仍失败 → `vault_locked`。

### 6.3 心跳

- 每 **10 000 ms** 就地刷新 `heartbeatAt`（不换 inode，保持文件身份稳定）。
- 定时器 `unref()`：不阻止进程退出；写入失败只记诊断，不打断主流程。
- **心跳过期不等于夺锁**：鉴于双写会损坏 SQLite，只有 PID 已死才回收。

### 6.4 释放（`release()`）

- **幂等**：重复调用立即返回；先 `clearInterval` 清理心跳定时器（不泄漏 timer），再从活跃表移除。
- 仅当锁文件仍由本进程 PID 持有时删除；若已被其它 PID 接管 → 不删（防误删他人锁）。
- 锁文件不可解析 → 不删，留给下次启动按陈旧锁回收。
- 未显式释放而进程崩溃 → 下次启动按 §6.2 的 PID 判定自动回收（这依赖 `pid` 与 `hostname` 字段，必须保留）。

### 6.5 与「三层停机确认」的关系

锁只回答「有没有别的写入者进程」。停机一致性仍必须：① 优雅停 Core 并 `wal_checkpoint(TRUNCATE)`、关双库；
② 持有并核验本锁；③ 跑 `backup-all.mjs --offline` 的 `PRAGMA data_version` + `-wal` 增长探针。
锁 **不能**替代探针，探针 **不能**替代锁（契约 §0.2 保留既有守卫语义）。

---

## 7. 同步盘风险（OneDrive / iCloud Drive / Dropbox / 坚果云）

- 检测方式（`detectSyncFolder`，同步、只读、永不抛错）：路径段命名特征 → 已知同步盘根环境变量
  （`OneDrive` / `OneDriveConsumer` / `OneDriveCommercial`）→ 标记文件（`.dropbox`、`.nutstore`、`NutstoreClient`、`.icloud` 等，向上最多 6 层）
  → `desktop.ini` 内容嗅探（仅当出现厂商字样；**单纯存在 `desktop.ini` 不足以判定**，因为几乎每个 Windows 特殊文件夹都有它）。
- 命中时**只返回** `{detected:true, kind}`，**不阻塞**打开/创建；是否弹窗、弹什么都由 SHELL 决定。
- 风险表述必须准确：**多台设备同时写同一个活跃 `.sqlite`/`-wal` 会导致数据库损坏**；
  单向备份式同步（例如只上传不下载）也无法保证一致性。
- 正确的跨端形态：以**导出包/灾备包**（第 [8] / [9] 层）为载体同步，或未来的 **E2EE 增量同步协议**；
  **绝不**把活跃 SQLite 目录当同步单元。

---

## 8. 开放导出边界（第 [8] 层）

`<Vault>/exports/` 默认内容：

- 单主题 Markdown（ZIP）、全库 Markdown Vault 文件夹（含 Frontmatter）、原始附件副本、全量结构化 JSON。
- **默认不含**：主密钥、密钥信封、恢复密钥口令、任何 provider 令牌/凭据、`keystore/` 任何内容、`cache/` 派生数据。
- 导出物是「人类可读 + 跨工具可迁移」（Obsidian / Logseq）的产物，因此**不得**包含指向本机绝对路径的私密引用
  （路径可写进正文说明，但不得写进机器可解析的凭据字段）。
- 「恢复密钥」是**独立**的显式用户操作（第 [7] 层导出），永远不随开放导出一起产生。

---

## 9. 错误码（跨端共用词汇表）

| 错误码 | 含义 | 上层建议动作 |
|---|---|---|
| `vault_locked` | 锁被存活进程持有 / 正处于创建竞争窗口 | 提示「另一个拾念窗口正在使用该 Vault」，不重试抢锁 |
| `vault_format_unsupported` | `formatVersion` 高于本端支持，或迁移未实现 | 提示升级应用；**不得**自动改写 `vault.json` |
| `vault_corrupt` | `vault.json` 损坏/字段非法 | 引导选择备份恢复，不猜测修补 |
| `vault_fingerprint_mismatch` | 密钥与 Vault 不配对 | 引导「恢复密钥」流程 |
| `vault_path_unsafe` | 路径链含链接/联接、realpath 不一致、字面歧义 | 让用户重选目录（不要静默「规范化」后继续） |
| `vault_not_found` | 目录里没有 `vault.json` | 提示「不是 Vault」或新建 |
| `vault_already_exists` | 目标目录已是 Vault | 改走 `openVault` |
| `vault_key_missing` | 密钥信封不存在 | 提示跨机创建 → 恢复密钥 |
| `vault_key_unavailable` | 当前环境解不开信封（safeStorage 不可用且无口令等） | 提供口令通道或换回原机 |
| `vault_key_invalid` | 传入的主密钥形状非法（调用方错误） | 修调用方；不是用户可操作问题 |
| `vault_key_corrupt` | 信封损坏 / 口令错误 / GCM 认证失败 | 重试口令，或从备份恢复 |
| `vault_io_error` | 其余 I/O 失败（权限、磁盘、rename） | 检查权限/磁盘 |

---

## 10. 与未来原生 iOS 客户端的关系（共享契约，而非复用代码）

1. **不复用 Node/Electron 代码**：iOS 端（SwiftUI + GRDB）必须自己实现 Vault 目录、锁、SQLite 访问与密钥信封。
   本文的作用是让两端「说同一种数据语言」，而不是把运行时搬进 App。
2. **必须逐字对齐的部分**：九层归属（§1）、目录名（§2）、`vault.json` 字段名与版本语义（§3）、
   `mk1:` 指纹算法（§5.3）、锁文件字段与存活判定语义（§6）、错误码词汇（§9）。
3. **允许自由实现的部分**：iOS 端密钥信封可以只用 Keychain / Secure Enclave（不承诺与桌面 `safeStorage`
   信封二进制兼容），但**必须**能通过 §5.3 的指纹校验，并且**必须**提供同构的「恢复密钥」导入路径。
4. **目录名 `.shinian` 是契约的一部分**：iOS 若在「文件」App 里暴露 Vault 目录，必须跳过 `.shinian` 的内部结构，
   只暴露 `exports/` 或按需只读视图。
5. **跨端协同的正式形态**：共享领域数据契约（实体字段、UUID、乐观锁 `revision`、附件 SHA-256、
   四态信息属性、成长事件契约）+ 独立的 E2EE 增量同步协议（Phase 4 立项），**不是**文件系统级同步。

---

## 11. 本契约的 `UNVERIFIED` 声明

以下**全部未在运行时验证**（契约 §0.5 / §6：本轮禁止创建真实 Vault、连库、起服务、跑测试）：

1. 真实创建/打开 Vault 的全流程（`createVault` → `openVault` → `ensureVaultLayout`）；
2. 排他锁的真实并发竞争、`wx` 在 Windows/网络盘上的行为、跨进程心跳与陈旧锁回收；
3. `safeStorage` 的真实加密/解密行为、Linux `basic_text` 检测的真实取值、口令降级路径端到端；
4. `scrypt` 参数在真实机器上的耗时与内存占用（`N=32768, r=8, p=1`）；
5. 文件权限：POSIX `0600`/`0700` 能否真正生效；Windows ACL 行为完全未验证；
6. 同步盘检测在真实 OneDrive / iCloud Drive / Dropbox / 坚果云 环境下的命中率与误报率；
7. 原子写在 Windows 上「rename 覆盖既有文件」的实际行为（理论上 `MoveFileEx(MOVEFILE_REPLACE_EXISTING)`）；
8. 跨机 / 跨 OS 的指纹一致性（iOS 端实现尚未存在）。

**不得**因为本文写得完备就据以声称「已验证」。
