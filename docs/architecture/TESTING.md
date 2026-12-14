# 拾念 SHINIAN · 测试体系（TESTING）

> 目标：任何人 3 分钟内能跑到**可信**的结果，且知道哪些数字是真的。

## 1. 最快的可信检查

```bash
npm run typecheck:all      # 三工程类型检查（client / desktop / core）
npm run test:unit          # 全部 Node 测试（当前基线 520 项）
npm run check:architecture # 六条架构规则（AC-01…AC-06）
```

三条全绿才算"没坏"。**构建通过不等于没坏**，反之亦然。

## 2. 完整验证序列（提交前）

```bash
npm run typecheck:all
npm run test:unit
npm run check:architecture
npm run test:arch001            # 架构专项 142 项
npm run test:arch001:pending    # 已知缺陷红名单（必须与清单完全一致）
npm run build:release-candidate # 候选构建（含 Core 指纹校验）
npm run verify:core             # Core 产物与源指纹一致性
```

## 3. 测试目录与门禁

| 目录 | 内容 | 门禁 |
| --- | --- | --- |
| `tests/arch001/scenarios/` | 架构专项（安全不变量、B1–B5、C、D、E 各阶段） | 必须全绿 |
| `tests/arch001/pending/` | **已确认但未修复**的缺陷复现 | 必须**失败**，且集合与 `expected-failures.json` 完全一致 |
| `tests/sync001/` | 同步引擎（多端、冲突、墓碑） | 必须全绿 |
| `tests/diary001/` | 成长日记（含删除清洗铁律） | 必须全绿 |
| `tests/agent001/` | Agent / MCP / REST / OpenAPI | 必须全绿 |
| `tests/boot003d/` | 桌面启动、锁、Core 停机 | 必须全绿（需要 `--experimental-test-module-mocks`，用 `npm run test:boot003d`） |
| `tests/diary001` 等 | 业务服务 | 必须全绿 |

### pending 红名单的机制（重要）

`tests/arch001/pending/` 里的用例**故意失败**，代表真实缺陷。闸门双向严格：

- 出现**未登记**的新失败 → 失败（防止偷偷引入新问题）；
- 登记过的用例**开始通过** → 也失败（强制你把它移到正式套件并更新清单）。

这不是麻烦，而是防「把未修复的当已修复」的唯一可靠手段。

## 4. 测试隔离（不可破坏）

- 所有动态测试使用 `os.tmpdir()` 下的**唯一临时目录** + 合成主密钥 + 合成数据库；
- **绝不**触碰真实 Vault / `db/` / `backups/`；
- 设置 `SHINIAN_TEST_MODE=1` 后，数据路径**必须显式给出**，否则拒绝启动
  （`TestIsolationError`）。这条门禁不允许为了"跑通"而解除。

## 5. 常用单文件调试

```bash
node --import tsx --test tests/arch001/scenarios/e-home-turns.test.ts
```

需要 module mock 的套件（`tests/boot003d/coreRunner`）**必须**用 npm 脚本跑，
否则会报 `mock.module is not a function`（缺 `--experimental-test-module-mocks`）。

## 6. 已知不可信的验证方式

| 方式 | 为什么不可信 |
| --- | --- |
| 只看 `build` 通过 | 类型/逻辑错误、样式问题都不会被发现 |
| 只跑单文件 | 可能破坏其它套件（尤其改了共享类型或同步引擎时） |
| 手工点界面代替测试 | 无法覆盖乱序同步、冲突、锁竞争等 |
| 把 pending 用例删掉"让 CI 变绿" | 等于隐藏缺陷；闸门会因"登记过却未失败"而报错 |

## 7. 尚未自动化的部分

**视觉回归没有自动化**：仓库只有 `puppeteer-core`，没有自带浏览器，
`npm run test:unit` 不覆盖任何渲染/截图对比。界面改动必须人工核对
（深/浅主题 × 窄屏/宽屏）。
