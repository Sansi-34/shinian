# 拾念 SHINIAN · 架构治理（SHINIAN-ARCH-001）

本目录是架构治理的唯一入口。所有架构纪律都必须能被执行、被验证、被回滚，
不接受「写在文档里靠人记」的约定。

```
docs/architecture/
├── README.md                    ← 本文件：命令 + 刷新流程
├── ARCHITECTURE-BASELINE.md     架构清单（模块数/依赖矩阵/孤立模块/循环/数据结构摘要）
├── DEPENDENCY-RULES.md          依赖规则（分层/六条约束/棘轮/红线）
├── baseline/                    机器可读基线（可执行断言的输入）
│   ├── arch-map.json            全量图谱：359 模块 / 1363 依赖边（四类依赖）
│   ├── arch-ratchet.json        棘轮基线：违规/循环/上帝文件/领域边/例外/入口
│   ├── db-invariants.json       数据库结构：控制库+业务库/49 触发器/Drizzle 漂移/同步白名单/导出面
│   └── migrations.json          已发布迁移的内容与编号冻结（sha256）
└── reports/
    └── ARCH-001A.md             ARCH-001A 阶段报告
```

## 一、命令

| 命令 | 作用 | 何时跑 |
| --- | --- | --- |
| `npm run check:architecture` | 六条架构约束（AC-01…AC-06），检出倒退即 exit 1 | 任何时候，CI 友好 |
| `npm run check:architecture -- --json` | 同上，机器可读输出 | CI 采集 |
| `npm run arch:map` | 重新生成 `arch-map.json` 与 `arch-ratchet.json` | **仅在有意收紧基线时**（见第三节） |
| `npm run arch:db` | 在合成 Vault 上回放全部迁移，重算结构基线 | 仅在新增表/触发器/列后 |
| `npm run arch:migrations` | 重新冻结已发布迁移 sha256 | 仅在**新增**迁移后 |
| `npm run test:arch001` | 架构守卫 + 安全不变量 + 场景回归（46 项，必须全绿） | 每阶段必跑（已并入 `test:unit`） |
| `npm run test:arch001:pending` | 已知缺陷红名单闸门 | 每阶段必跑（已并入 `test:unit`） |

## 二、六条约束

| 规则 | 内容 |
| --- | --- |
| AC-01 | client 不得直接依赖 server / db / Electron 主进程实现 |
| AC-02 | 共享协议层（`src/contracts/` 等）不得引入数据库或 Electron 运行时依赖 |
| AC-03 | 禁止新增运行时循环依赖（type-only 环单列） |
| AC-04 | 限定 AI SDK 的正式调用入口（白名单 + 理由，且白名单不得过期） |
| AC-05 | 检测新增巨石文件（≥1000 行棘轮）与异常跨领域依赖（含领域方向禁令） |
| AC-06 | 检测兼容例外是否被扩大（分层例外 / 领域禁令 / 产品入口 / 未声明入口） |

细则见 [DEPENDENCY-RULES.md](./DEPENDENCY-RULES.md)。

## 三、三套测试各自守护什么

### 1. `tests/arch001/architectureGuard.test.ts`（AG-01…AG-10，11 项）

棘轮语义：**只允许债变少**。新增跨层违规 / 新增循环 / 上帝文件上涨 / 反向依赖 /
未声明入口候选 → 红。登记的例外若在代码中消失 → 也红（防例外清单腐烂）。

### 2. `tests/arch001/safetyInvariants.test.ts`（SI-01…SI-09，21 项）

守护「铁律里禁止削弱的安全机制」与数据结构基线本身：

- SI-01/02/03 已发布迁移不得修改、删除、重编号；新增只能前向追加
- SI-04 测试隔离门禁：拒绝把测试数据写进仓库 `db/`、`backups/` 或文件系统根
- SI-05 隐私清洗 / FTS 清理 / 同步日志触发器与同步表结构不得回退，且不得被改成空壳
- SI-06 控制库与业务库的迁移执行记录必须与迁移目录一致
- SI-07 Drizzle 声明与真实 SQLite 结构不得出现新的漂移
- SI-08 同步实体白名单不得扩大；敏感表绝不允许进入同步
- SI-09 导出面缺口不得扩大（JSON / Markdown 的覆盖差异必须被显式记录）

### 3. `tests/arch001/scenarios/` 与 `tests/arch001/pending/`

`scenarios/` 放**已通过**的关键场景回归（隔离临时库 + 合成数据 + 租户上下文）。
`pending/` 放**已确认但尚未修复**的缺陷复现用例，由 `expected-failures.json` 逐条登记
（缺陷、严重度、修复阶段）。

`npm run test:arch001:pending` 的判定：

- 出现未登记的新失败 → exit 1（禁止悄悄新增缺陷）
- 登记过的用例开始通过 → exit 1（强制把它移出 pending、升级为正式回归）
- 与清单完全一致 → exit 0（红名单被如实承认，且没有扩大）

## 四、棘轮基线怎么刷新（重要）

`arch-ratchet.json` 记录的是**当前存量债**，不是目标。刷新流程：

1. 确认本次改动**确实降低了**债务（检查输出会提示「已消除 N 条」）；
2. 运行 `npm run arch:map`；
3. 在阶段报告的「修改清单」里说明基线变化的原因；
4. 与代码同一个提交，便于独立审查与回滚。

**禁止**为了让测试变绿而刷新基线。上帝文件因业务需要合法增长时，
必须在阶段报告中逐条解释，再显式刷新。

## 五、不可逾越的纪律

1. 不修改历史已发布迁移 SQL 的内容、编号、文件名。改结构只能新增前向迁移。
2. 不削弱 Electron sandbox / contextIsolation / IPC 来源与参数校验 / Vault 排他锁 /
   Core 停机确认 / P0-01 出站授权门禁 / AI 零正式写入权 / 用户撤权 / 隐私清洗触发器 /
   同步墓碑与防回声 / 主密钥保护与指纹校验 / 测试隔离门禁。
3. 不用放宽安全策略的方式让测试通过；不通过跳过或削弱断言制造通过。
4. 不把复杂度转移进 `utils` / `helpers` / `manager` 万能模块。
5. 不为目录整齐而批量移动文件，不为减少行数而做无意义拆分。
6. 新增同步实体 / 敏感表 / 导出字段必须显式评审（SI-08、SI-09 强制）。

## 六、相关文档

- [ARCHITECTURE-BASELINE.md](./ARCHITECTURE-BASELINE.md)：架构现状的客观清单
- [DEPENDENCY-RULES.md](./DEPENDENCY-RULES.md)：依赖规则与判定细则
- [reports/ARCH-001A.md](./reports/ARCH-001A.md)：本阶段执行报告
- `docs/SHINIAN-LOCAL-FIRST-ARCHITECTURE.md`：产品级 Local-first 架构总览
- `docs/DESKTOP-001A-VAULT-CONTRACT.md`：Vault 生命周期契约
- `docs/memory-handoff.md`：P0-01 出站授权门禁的实现与口径
