# 拾念 SHINIAN · 备份与恢复（正式口径）

状态：**P0-02 已按「停机 / 等价全局写入冻结」口径固化**（REAUDIT-009C-01 §4，CLOSED 的条件就是这一条）。
本文是该口径的权威说明；`README.md` 只做摘要，脚本行为以本文为准。

相关脚本：`scripts/backup-all.mjs`（全量备份）、`scripts/restore-backup.mjs`（恢复到全新目录）、
`scripts/backup.mjs` / `scripts/restore.mjs`（旧单库备份/恢复，仍保留）。

---

## 1. 正式支持范围：先停机，再备份

> **正式支持范围：停止应用服务及其后台写入（或等价的全局写入冻结）之后，才执行完整备份。**
> **未冻结的在线备份不承诺「控制库与业务库落在同一个恢复点」。**

「停机」的判定标准是**没有任何写入者**，而不是「服务进程看起来不忙」。请确认下面这些都停了：

- `npm run serve` / `npm run dev` 起的应用服务（含 `tsx` 派生的子进程）；
- 其它终端、脚本、定时任务里连同一个数据库的进程（包括 `node scripts/…`、sqlite 命令行、备份前的临时调试脚本）；
- 同一个库被第二个实例打开的情况（多个 `DATABASE_URL` 指向同一个文件）。

为什么要这么严：控制库与业务库是两个独立的 SQLite 文件，**SQLite 无法跨库事务**。
`backup-all.mjs` 只能按「控制库 → 业务库」顺序各取一次快照。中间这一小段时间如果有写入，
两个库就会落在不同时间点。这不是理论风险，已被独立复审实测出来：

> 在「控制库快照完成、业务库快照开始前」暂停备份进程，通过真实 API 建立一个新会话并新增一条念头，
> 再恢复执行：源库会话数 2 → 3，**包内控制库仍是 2 个会话，而业务库已经含有依赖第 3 个会话才写入的念头**。
> 备份仍然 exit 0、清单 `integrity.status=complete`。

所以「整个流程退出码 0」不等于「这个包是一个可以整体回到过去的恢复点」。

---

## 2. 「文件完整性」与「跨数据库一致性」是两件事

| | 文件完整性 | 跨数据库一致性 |
|---|---|---|
| 含义 | 包内每个库自身完整、每个文件与清单一致、附件与业务库记录对得上 | 控制库与业务库是否停在**同一时间点** |
| 谁保证 | `backup-all.mjs`：`integrity_check` / `foreign_key_check` / 逐文件 `sha256` / 附件 `sha256 == resources.content_hash` / 清单自洽交叉校验 | 只有**停机或等价全局写入冻结**才成立；脚本无法用它自己的能力补出来 |
| 清单字段 | `integrity.status`、`integrity.bundleDigest`、`files[]`、`resources[]` | `consistency.status`、`consistency.sameRestorePointGuaranteed`、`consistency.restorePointAccepted` |
| 恢复时 | `restore-backup.mjs` 会逐项复核，任何不符直接失败、不动目标目录 | 恢复**不会**也无法把错开的两个库补回同一时刻；恢复报告原样转述备份时的一致性口径 |

一句话：**校验通过 ≠ 同一恢复点。** 前者是文件与哈希层面的证明，后者是时间点层面的承诺。

---

## 3. 三种运行模式（`backup-all.mjs`）

| 模式 | 参数 | 行为 | 清单 `consistency.status` |
|---|---|---|---|
| 正式（推荐） | `--offline`（别名 `--frozen`） | 声明服务已停、写入已冻结。探针若仍观察到写入 → **拒绝**（退出码 2） | `stop-the-world-verified`（`sameRestorePointGuaranteed=true`） |
| 在线（非正式） | `--online` | 明确接受「在线快照、可能跨库混合时点」，不因检测到写入而中断 | `mixed-point-in-time-possible`；窗口内观察到写入则为 `mixed-point-in-time-observed`（`sameRestorePointGuaranteed=false`） |
| 默认（未声明） | 不加参数 | 预检或快照窗口内观察到写入 → **拒绝**（退出码 2），提示改用 `--offline` 或 `--online` | 未观察到写入：`mixed-point-in-time-possible`；观察到：`mixed-point-in-time-observed` 并按拒绝处理 |

退出码：

| 码 | 含义 |
|---|---|
| 0 | 完整备份，且本次没有被一致性拒绝 |
| 1 | 失败或清单不完整（缺件 / 哈希不一致 / 完整性检查失败） |
| 2 | **拒绝**：前提不安全（检测到运行中写入者 / 声明了停机但探针仍看到写入） |
| 3 | **拒绝**：测试隔离越界（路径跑出临时根，或回退到仓库真实数据目录） |

典型命令（Windows / pwsh）：

```powershell
# 1) 先停服务（Ctrl+C 停掉 npm run serve，并确认没有其它写入者）
# 2) 正式口径备份
node scripts/backup-all.mjs --offline `
  --out    D:\backup\shinian-$(Get-Date -Format yyyyMMdd-HHmmss) `
  --control D:\data\db\control.sqlite `
  --tenant  D:\data\db\shinian.sqlite `
  --resource-dir D:\data\resources `
  --key-file D:\keys\master.key
```

`stdout` 只有一行（备份目录绝对路径）；过程日志、停机前提与一致性限制全部走 `stderr`。

---

## 4. 写入活动探针：它证明什么，不证明什么

实现：`backup-all.mjs` 的 `WriteProbe`。对每个源库持一条**只读**长连接，取两个信号：

1. `PRAGMA data_version` —— 只有**别的连接**提交事务时才会变化。备份脚本自身只读、从不提交，
   所以它一变就说明外部确实提交了；
2. `-wal` 文件字节数**增长**（checkpoint 会让 WAL 变小，那不是写入，因此不认收缩）。

采样点：预检（400ms 窗口，可用 `--probe-ms` 调整）、控制库快照后、业务库快照后。
全部结果写进清单 `consistency.detection`（含每个库的 `data_version` 与 WAL 字节数轨迹）。

**局限（必须知道）**：这是证伪式检测。

- 报出变化 = **确证**备份期间发生过提交；
- 没报出 **不等于** 证明了「没有写入者」（例如探针不可用、写入发生在采样间隙之外）。

因此只有当用户**显式声明停机冻结**（`--offline`）并且探针全程未观察到写入时，
清单才给出 `sameRestorePointGuaranteed=true`；这个承诺的强度到不了「数学上证明两个库同刻」。

探针不可用时（例如库文件不可读），清单会记录 `probeUsable=false` 与原因，并**不会**因此谎报同一恢复点。

---

## 5. 主密钥独立保管（不得与密文同处默认打包）

- `backup-all.mjs` **默认不打包主密钥**，只在清单里写指纹（`masterKey.fingerprint`，`mk1:` 前缀，
  `sha256("shinian:master-key:v1:"+keyHex)[0:32]`，不可反推密钥）。
- 主密钥本体请单独复制到另一块离线介质或密码管理器：**它和备份包放在一起，等于没有加密**。
- 恢复时用 `--master-key-file <放回的主密钥>` 提供同一把钥匙，脚本会校验指纹并**实际解密一条凭据**。
- 明确知道风险时才用 `--include-master-key`，此时包内 `key/master.key` 与清单
  `masterKey.includedInBackup=true` 会互相印证，并在 stderr 上给出醒目警告。
- 主密钥缺失或指纹不符：数据仍可恢复（退出码 3），但 `ai_settings.api_key_ciphertext` 与
  `mcp_servers.auth_token_ciphertext` 解不开，需在应用里重新填写。加 `--require-key` 则直接失败（退出码 1）且不创建目标目录。

---

## 6. 旧格式备份的限制

| 旧包类型 | 限制 | 现在怎么处理 |
|---|---|---|
| 旧单库 `.sqlite` 备份（`backup.mjs` 产出，无清单） | 只有业务库；不含控制库、不含附件原件、不含密钥指纹 | `restore-backup.mjs` 明确拒绝（缺 `manifest.json`）；只可用旧的 `restore.mjs` 按「停机整库恢复」口径处理 |
| 旧多库目录备份（早期 `backup-all.mjs`，`manifestFormat=1`） | **没有附件原件**，只有库文件与路径 | 新恢复 CLI 以 `format_unsupported` 拒绝；旧包只能按原停机数据库恢复口径处理，并依赖**另行保留**的附件目录与主密钥 |
| 任何旧包 | 无法证明「包内是否完整」 | 不以「能启动」当作完整；缺附件、缺哈希、缺清单都会以非 0 退出码明确失败 |

结论：**旧包不能升级为完整灾备**。要获得可验证的完整恢复点，必须用当前的 `backup-all.mjs` 重新生成。

---

## 7. 官方停机恢复流程（复验过的路径）

```powershell
# 1) 停服务，确认没有写入者
# 2) 正式口径备份
node scripts/backup-all.mjs --offline --out <备份目录> --control <控制库> --tenant <业务库> `
     --resource-dir <资料目录> --key-file <主密钥>
#    期望：exit 0，清单 consistency.status=stop-the-world-verified

# 3) 先只校验，不落盘（可选）
node scripts/restore-backup.mjs --bundle <备份目录> --verify-only `
     --verify-report <校验报告.json> --master-key-file <主密钥>

# 4) 恢复到全新目录（目标已存在且非空需 --force，原目录会被改名保留而不是删除）
node scripts/restore-backup.mjs --bundle <备份目录> --target <新目录> --master-key-file <主密钥>

# 5) 用恢复目录启动一个实例核对
$env:SHINIAN_CONTROL_DB   = "<新目录>\db\control.sqlite"
$env:SHINIAN_TENANT_DB    = "<新目录>\db\shinian.sqlite"
$env:SHINIAN_RESOURCE_DIR = "<新目录>\resources"
$env:SHINIAN_MASTER_KEY_FILE = "<主密钥>"
npm run serve
```

恢复端顺序（不可调换）：清单与格式 → 路径安全 → 逐文件 `bytes`+`sha256`+`bundleDigest` → 版本兼容 →
双库 `integrity_check`/`foreign_key_check` → 附件一致性 → 主密钥指纹与凭据实解 → 暂存复核 → 切换。
任何一步不通过都**不动目标目录**。恢复报告 `RESTORE-REPORT.json` 里的 `bundleConsistency`
原样转述备份时的一致性口径（`stop-the-world-verified` / `mixed-point-in-time-*`）。

---

## 8. 测试环境的路径隔离（§12）

事故背景：用 `node -e "import(...)"` 做语法自检时，`backup-all.mjs` 末尾无条件的 `main()`
在没有参数的情况下回退到仓库默认 `db/`、`backups/`，对真实库取快照并生成备份目录。

现行约束（两层防护，任一层越界即失败）：

1. **CLI 可被安全 import**：`backup-all.mjs` / `restore-backup.mjs` 都有直接执行判定
   （`isDirectRun()`：`process.argv[1]` 与模块自身路径 realpath 后比较），普通 `import` 只加载定义。
   语法检查请用 `node --check scripts/backup-all.mjs`，**不要**用 `node -e "import(...)"`。
2. **测试模式白名单**：设置 `SHINIAN_TEST_ROOT=<本次唯一临时根>` 后，
   `--out` / `--control` / `--tenant` / `--resource-dir` / `--key-file`（备份）与
   `--bundle` / `--target` / `--master-key-file` / `--verify-report`（恢复）必须：
   - 全部显式给出（缺一个立即失败，不回退默认值）；
   - 经 `realpath` 解析后的**实际位置**落在该临时根内（符号链接与 Windows 目录联接按实际位置判定）；
   - 不得指向仓库默认的 `db/`、`db/shinian.sqlite`、`db/control.sqlite`、`db/resources`、`db/master.key`、`backups/`。
   违反即 **退出码 3**，并且在创建任何目录之前返回。
3. **测试脚本侧**：`scripts/test_backup_restore.py`、`scripts/test_export.py` 用 `tempfile.mkdtemp()`
   新建本次唯一根，显式传控制库/业务库/资料目录/备份目录/恢复目录/测试密钥，
   子进程环境剥掉 `SHINIAN_CONTROL_DB`/`SHINIAN_TENANT_DB`/`DATABASE_URL`/`SHINIAN_RESOURCE_DIR`/
   `SHINIAN_MASTER_KEY_FILE`，并设置 `SHINIAN_TEST_ROOT`；Python 侧对每条路径做同样的 realpath 白名单断言。

生产环境不设置 `SHINIAN_TEST_ROOT`，不受上述测试约束（正常使用仓库 `db/`、`backups/`）。

---

## 9. 已知边界（未验证）

- 只验证过 Windows 单机、单实例、单工作区；跨盘符、POSIX 文件权限与原子切换、大规模附件**未验证**。
- 真实模型、第三方 MCP 服务的副作用**未验证**（与备份无关，列在此处避免误读「319 + 92 项通过」的含义）。
- 探针只覆盖「别的连接提交」与「WAL 增长」两类信号；不检测「存在运行中的服务进程」这种更粗的信号，
  因此它的结论是「观察到/未观察到写入」，而不是「证明没有写入者」。
- 备份不具有「快照一致性保证」的第三方验证：SQLite 在线备份 API 的行为以 SQLite 官方文档为准。
