# 归档：ARCH-001A…001F 阶段报告（历史记录）

> ⚠️ **这里的文件是历史阶段的工作记录，不代表当前实现。**
> 想看"现在到底什么样"，请看：
> - [`../architecture/OVERVIEW.md`](../architecture/OVERVIEW.md)（东西在哪、怎么跑）
> - [`../architecture/FINAL-AUDIT.md`](../architecture/FINAL-AUDIT.md)（当前审计结论、剩余技术债）
> - [`../architecture/reports/DELIVERY-REPORT-001A-F.md`](../architecture/reports/DELIVERY-REPORT-001A-F.md)（当前交付报告，**仍在 `reports/`**）
> - [`../architecture/INDEPENDENT-AUDIT-001A-F.md`](../architecture/INDEPENDENT-AUDIT-001A-F.md)（独立审计，**仍在 `architecture/`**）
>
> 为什么归档：`FINAL-AUDIT.md` §12 的 F-FU-1 与 `ARCH-001F.md` §4.3 都记录过 ——
> 这些报告**当时已经变成历史**，却平铺在 `reports/` 里，读起来像"当前实现"，属于误导。
> 归档时**未修改任何正文**，只移动了位置。

## 1. 这里面是什么

| 文件 | 阶段主题 | 该报告自称的全量结果（**历史值**） |
| --- | --- | --- |
| [`ARCH-001A.md`](./ARCH-001A.md) | 架构基线与回归验证体系（只建护栏，不修缺陷） | 424 项测试基线；4 份机器基线 + 6 脚本 + 4 测试套件 |
| [`ARCH-001B.md`](./ARCH-001B.md) | P0 数据一致性与隐私授权修复 | `test:unit` 457 pass / 0 fail |
| [`ARCH-001C.md`](./ARCH-001C.md) | 桌面生命周期与写入资格治理 | `test:unit` 485 pass / 0 fail |
| [`ARCH-001D.md`](./ARCH-001D.md) | 服务端模块化单体治理 | `test:unit` 494 pass / 0 fail |
| [`ARCH-001E.md`](./ARCH-001E.md) | 前端内部架构重构 | `test:unit` 518 pass / `test:arch001` 140 pass |
| [`ARCH-001E-css-analysis.md`](./ARCH-001E-css-analysis.md) | 客户端样式层叠分析（"要求五"的前置调查） | 只做分析、不替换（导入顺序即优先级） |
| [`ARCH-001F.md`](./ARCH-001F.md) | 架构治理收口 | `test:unit` 520 pass / `test:arch001` 142 pass；自述"未达收口标准" |

## 2. 这些数字为什么**不能**直接拿去引用

1. **它们是"当时那一刻"的快照**。用例数从 424 → 457 → 485 → 494 → 518 → 520 一路变化，
   任何"当前有多少测试"的说法都必须重新跑 `npm run test:unit`。
2. **报告里的完成度表述有已知不实之处**（不是我说的，是独立审计核过的）：
   - `ARCH-001B.md` 把 P0-04 / P0-05 / P0-06 列入本阶段范围，**实际未交付且未标注** ——
     见 `INDEPENDENT-AUDIT-001A-F.md` §三-4（审计称其为"最严重"的一条）；
   - `ARCH-001E.md` 写 HomeV2Page "8,036 → 7,927"，实测基线是 8,035（差 1 行，审计判定"可接受"）；
   - `ARCH-001F.md` §5.2 提到 `npm run backup:offline` 与 `npm run restore:*`，
     但 `package.json` 里**没有** `backup:offline`（实际是 `backup` / `backup:all` / `restore`，已核对）。
3. **路径引用已失效**：归档前的报告正文里写的是 `docs/architecture/reports/ARCH-00X.md`，
   现在实际在 `docs/archive/`。为保留历史真实性，**正文未改**，从而这些自引用现在是旧路径。
4. **`docs/architecture/reports/` 里仍然留着的两份是"当前"产物**：
   `DELIVERY-REPORT-001A-F.md`（交付报告）与 `docs/architecture/INDEPENDENT-AUDIT-001A-F.md`（独立审计）。
   **不要把它们也当成历史归档**。

## 3. 当前能被信任的来源（优先级从高到低）

| 优先级 | 来源 | 为什么可信 |
| --- | --- | --- |
| 1 | **命令输出**（`npm run arch:db` / `arch:contract` / `test:unit` / `test:arch001` / `test:arch001:pending`） | 可复跑、可验证 |
| 2 | `docs/architecture/baseline/*.json`（`arch-map` / `arch-ratchet` / `db-invariants` / `migrations` / `api-contract`） | 由脚本生成，CI 会比对 |
| 3 | `docs/architecture/FINAL-AUDIT.md`、`INDEPENDENT-AUDIT-001A-F.md`、`reports/DELIVERY-REPORT-001A-F.md` | 当前（2026-12-14）审计产物 |
| 4 | `docs/architecture/{OVERVIEW,DATABASE,RUNTIME,AI-SECURITY,AGENT-INTEGRATION,SYNC,TESTING}.md`、`decisions/` | 面向当前代码写的贡献者文档 |
| 5 | **本目录（archive/）** | 历史记录，仅用于追溯"当时怎么想的" |

## 4. 归档清单（本次移动的文件）

移动时间：2026-12-14 ｜ 移动方式：直接移动文件（这些文件在原仓库中**未被 Git 跟踪**，
因此 `git mv` 不适用）。

```
docs/architecture/reports/ARCH-001A.md              → docs/archive/ARCH-001A.md
docs/architecture/reports/ARCH-001B.md              → docs/archive/ARCH-001B.md
docs/architecture/reports/ARCH-001C.md              → docs/archive/ARCH-001C.md
docs/architecture/reports/ARCH-001D.md              → docs/archive/ARCH-001D.md
docs/architecture/reports/ARCH-001E.md              → docs/archive/ARCH-001E.md
docs/architecture/reports/ARCH-001E-css-analysis.md → docs/archive/ARCH-001E-css-analysis.md
docs/architecture/reports/ARCH-001F.md              → docs/archive/ARCH-001F.md

保留在 docs/architecture/reports/：
  DELIVERY-REPORT-001A-F.md        （当前交付报告）
保留在 docs/architecture/：
  INDEPENDENT-AUDIT-001A-F.md      （当前独立审计）
```

## 5. 若你要复活其中某条结论

先做两件事，再引用：

```powershell
# 1. 该结论涉及的具体文件/表/命令现在还在不在
Test-Path drizzle/migrations/0032_diary_derived_privacy_scrub.sql
Select-String -Path package.json -Pattern '"arch:db"'

# 2. 结论是否已被后续阶段推翻（以闸门输出为准）
npm run test:arch001
npm run test:arch001:pending
```

历史上已经出现过"报告说已修、实际未修"的事（P0-04/05/06）。**别做第二次。**
