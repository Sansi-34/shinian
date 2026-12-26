/**
 * COMPANION-V2 & DAILY-PLANNER-001 专项测试套件（C01–C09）：
 *  - C01 思考模型 `<think>...</think>` 剥离（流式/非流式 + extractJsonText 免疫）；
 *  - C02 自然 Markdown 伙伴回答解析（`<shinian_refs>`、未闭合截断、纯文本直答、向后兼容旧 JSON）；
 *  - C03 意图路由与伙伴策略（需求拆解/优先级/时段规划直达 Level 2 参谋策略，长句“继续...”不误截胡）；
 *  - C04 今日实况快照（按时段分组、优先级排序、日程关联、includePersonal=false 零个人数据）；
 *  - C05 ContextEngine 融合 FTS5 全文召回 + 今日实况 + P0-01 出站门禁 100% 放行 & 关闭记忆 0 字节泄露；
 *  - C06 今日规划 JSON 容错解析（中文时段别名、小写优先级、思考块 + 代码围栏）；
 *  - C07 今日规划一键事务落盘 + operationId 幂等重放与冲突拒绝；
 *  - C08 日历排期自动避冲突（绝不覆盖已有日程，冲突条目安全写入待办并如实汇报 skippedSchedules）；
 *  - C09 Notion 风格超宽两栏首页与 `@` 实时引用前端护栏校验。
 *
 * 隔离纪律：所有数据库与临时文件位于规范化后的 os.tmpdir() 隔离目录，绝不触碰仓库真实 db/。
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');

const TEST_ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shinian-companion-v2-'));
const CONTROL_DB = path.join(TEST_ROOT, 'control.sqlite');
const TENANT_DB = path.join(TEST_ROOT, 'tenant.sqlite');
const RESOURCE_DIR = path.join(TEST_ROOT, 'resources');
const BACKUP_DIR = path.join(TEST_ROOT, 'backups');
const MASTER_KEY_FILE = path.join(TEST_ROOT, 'master.key');
fs.mkdirSync(RESOURCE_DIR, { recursive: true });
fs.mkdirSync(BACKUP_DIR, { recursive: true });
fs.writeFileSync(MASTER_KEY_FILE, randomBytes(32).toString('hex'), 'utf8');

process.env.SHINIAN_TEST_MODE = '1';
process.env.SHINIAN_TEST_ROOT = TEST_ROOT;
process.env.SHINIAN_CONTROL_DB = CONTROL_DB;
process.env.SHINIAN_TENANT_DB = TENANT_DB;
process.env.DATABASE_URL = TENANT_DB;
process.env.SHINIAN_RESOURCE_DIR = RESOURCE_DIR;
process.env.SHINIAN_BACKUP_DIR = BACKUP_DIR;
process.env.SHINIAN_MASTER_KEY_FILE = MASTER_KEY_FILE;

const dbMod = await import('../../src/db/db.ts');
const aiProvMod = await import('../../src/server/aiProvider.ts');
const companionMod = await import('../../src/server/companion.ts');
const intentMod = await import('../../src/server/intentRouter.ts');
const policyMod = await import('../../src/server/behaviorPolicy.ts');
const partnerMod = await import('../../src/server/partnerMode.ts');
const contextMod = await import('../../src/server/contextEngine.ts');
const outboundMod = await import('../../src/server/outboundGuard.ts');
const todayMod = await import('../../src/server/todaySnapshotService.ts');
const dailyMod = await import('../../src/server/dailyPlannerService.ts');
const scheduleMod = await import('../../src/server/scheduleService.ts');
const workspaceAiMod = await import('../../src/server/workspaceAi.ts');
const planServiceMod = await import('../../src/server/planService.ts');

const { sqlite, defaultTenant, runWithTenant, closeAllDatabases } = dbMod;
const withDb = <T>(fn: () => T): T => runWithTenant(defaultTenant, fn);

after(() => {
  try {
    closeAllDatabases();
  } catch {
    // ignore
  }
  try {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  } catch {
    // ignore Windows cleanup race
  }
});

test('C01 思考模型 <think> 标签安全剥离（流式/非流式与 extractJsonText 全免疫）', () => {
  assert.equal(
    aiProvMod.stripThinkTags('<think>先分析用户的三个任务\n排个优先级</think>\n\n### 核心建议\n先做登录修复。'),
    '### 核心建议\n先做登录修复。',
  );
  // 流式未闭合思考块期间不泄露推理草稿
  assert.equal(aiProvMod.stripThinkTagsStreaming('<think>正在深度思考...'), '');
  // 思考结束后立即吐出真实正文
  assert.equal(
    aiProvMod.stripThinkTagsStreaming('<think>推理完</think>\n上午先完成接口联调'),
    '上午先完成接口联调',
  );
  // extractJsonText 遇到思考块 + JSON 围栏稳定提取
  const extracted = aiProvMod.extractJsonText(
    '<think>组织 JSON 结构</think>\n```json\n{"summary":"先聚焦主线","items":[{"title":"修 bug"}]}\n```',
  );
  assert.deepEqual(JSON.parse(extracted), { summary: '先聚焦主线', items: [{ title: '修 bug' }] });
});

test('只有思考块时不返回隐藏内容，也不能把其中的 JSON 或清单作为正式规划', () => {
  const meta = { dateKey: '2026-12-26', weekday: '周六', timezone: 'Asia/Shanghai', modelId: 'test', durationMs: 1 };
  const plan = JSON.stringify({ items: [{ title: '未确认的计划' }] });
  for (const raw of [
    '<think>' + plan + '</think>', '<think>' + plan,
    '<THINK mode="slow">\n- 未确认的计划\n</THINK >',
    '<think>隐藏<think>内部</think>仍隐藏</think>',
  ]) {
    assert.equal(aiProvMod.stripThinkTags(raw), '');
    assert.equal(aiProvMod.stripThinkTagsStreaming(raw), '');
    assert.equal(aiProvMod.parseJsonLoose(raw), null);
    assert.throws(() => aiProvMod.extractJsonText(raw));
    assert.throws(() => aiProvMod.parseAssistCaptureOutput(raw));
    assert.throws(() => companionMod.parseCompanionOutput(raw), /empty_companion_response/);
    assert.throws(() => dailyMod.parseDailyPlanOutput(raw, meta), { error: 'daily_plan_invalid_json' });
  }
});

test('分块、带属性、嵌套和截断时只展示标签外的正文', () => {
  const raw = '开始<Think data-x="a">隐藏<think>内部</think>仍隐藏</THINK >结束<think>截断';
  for (let i = 0; i <= raw.length; i += 1) {
    const prefix = raw.slice(0, i);
    for (const visible of [aiProvMod.stripThinkTagsStreaming(prefix), aiProvMod.visibleReplyPrefix(prefix), companionMod.partialAnswerText(prefix)]) {
      assert.ok('开始结束'.startsWith(visible), '流式展示应始终为最终正文的前缀');
    }
  }
  assert.equal(aiProvMod.stripThinkTags(raw), '开始结束');
  assert.equal(aiProvMod.stripThinkTags('普通比较 2 < 3，保留 <thinking>'), '普通比较 2 < 3，保留 <thinking>');
  assert.equal(aiProvMod.stripThinkTags('<think/>正文'), '正文');
  assert.equal(aiProvMod.stripThinkTags('  正文  <think mode="unfinished"'), '正文');
  assert.equal(aiProvMod.stripThinkTagsStreaming('正文  <thi'), '正文  ');
});

test('C02 自然 Markdown 伙伴回答解析（绝不因无 JSON 壳而丢弃回答，并兼容旧 JSON）', () => {
  // 1) 自然 Markdown + 末尾引用标记
  const res1 = companionMod.parseCompanionOutput(
    '<think>思考</think>\n## 今日重点\n- **上午必做**：先解决登录鉴权问题\n- **下午推进**：整理周报\n\n<shinian_refs>["capture:cap_1","attempt:att_2"]</shinian_refs>',
  );
  assert.match(res1.answer, /## 今日重点/);
  assert.match(res1.answer, /上午必做/);
  assert.deepEqual(res1.sourceRefs, ['capture:cap_1', 'attempt:att_2']);

  // 2) 纯自然文本（完全没有 JSON 或标记）也 100% 完整保留
  const res2 = companionMod.parseCompanionOutput('建议你把最难的模块拆成 3 个 25 分钟的小任务，上午先啃核心接口。');
  assert.equal(res2.answer, '建议你把最难的模块拆成 3 个 25 分钟的小任务，上午先啃核心接口。');
  assert.deepEqual(res2.sourceRefs, []);

  // 3) 流式半截 <shinian_refs> 自动隐藏，不向前端泄露源码标签
  assert.equal(
    companionMod.partialAnswerText('这是完整的回复内容\n<shinian_re'),
    '这是完整的回复内容',
  );
  assert.equal(
    companionMod.partialAnswerText('这是完整的回复内容\n<shinian_refs>["capture:1"]'),
    '这是完整的回复内容',
  );

  // 4) 向后兼容旧版 JSON 协议
  const res3 = companionMod.parseCompanionOutput('{"answer":"旧协议兼容回复","sourceRefs":["capture:old"]}');
  assert.equal(res3.answer, '旧协议兼容回复');
  assert.deepEqual(res3.sourceRefs, ['capture:old']);
  assert.equal(companionMod.partialAnswerText('{"answer":"正在流式输出\\n第二行'), '正在流式输出\n第二行');
});

test('C03 意图路由与伙伴策略升级：需求拆解与时段规划保持 Level 2 参谋能力且不误截胡', () =>
  withDb(() => {
    const now = Date.now();
    sqlite
      .prepare('INSERT INTO topics (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('topic_c03_1', '串口通讯调试', now, now);
    sqlite
      .prepare('INSERT INTO topics (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('topic_c03_2', '前端性能优化', now, now);

    // 1) 需求拆解与优先级规划直达 plan，叠加 partnerMode 后 maxInitiative 仍为 2（不再被压回 1）
    const rPlan = intentMod.resolveIntent({
      input: '今天有一堆事：写周报、修登录报错、梳理新需求，帮我拆解需求并按上午下午排个优先级清单',
    });
    assert.equal(rPlan.intent, 'plan');
    assert.equal(rPlan.needsConfirmation, false);
    const partner = partnerMod.resolvePartnerMode({ intent: rPlan.intent });
    const policy = partnerMod.applyPartnerMode(policyMod.clampInitiative(policyMod.policyFor(rPlan.intent)), partner);
    assert.equal(policy.maxInitiative, 2, '规划参谋模式必须保留 Level 2 主动提草案权限');

    // 2) 长句以「继续」开头但自带明确新需求，不得被多主题确认截胡
    const rContinueLong = intentMod.resolveIntent({
      input: '继续帮我分析今天下午的新需求：怎么把首页改得更像 Notion 一样简洁宽敞？',
    });
    assert.equal(rContinueLong.needsConfirmation, false);

    // 3) 很短的纯「继续」口令仍温和询问想接着哪个主题
    const rContinueShort = intentMod.resolveIntent({ input: '继续' });
    assert.equal(rContinueShort.needsConfirmation, true);
    assert.ok(rContinueShort.candidates.length >= 2);
  }));

test('C04 今日实况快照：时段归桶、P0 优先排序与非个人数据时钟模式隔离', () =>
  withDb(() => {
    const now = Date.now();
    sqlite
      .prepare(`INSERT INTO captures (id, kind, raw_text, revision, created_at, updated_at) VALUES (?, 'thought', ?, 1, ?, ?)`)
      .run('cap_c04', '今日推进清单测试念头', now, now);
    sqlite
      .prepare(`INSERT INTO attempts (id, capture_id, step, state, revision, created_at, updated_at) VALUES (?, ?, ?, 'todo', 1, ?, ?)`)
      .run('att_c04_p2', 'cap_c04', '[上午 · P2] 整理文档配色', now, now);
    sqlite
      .prepare(`INSERT INTO attempts (id, capture_id, step, state, revision, created_at, updated_at) VALUES (?, ?, ?, 'todo', 1, ?, ?)`)
      .run('att_c04_p0', 'cap_c04', '[上午 · P0] 修复登录态失效问题', now + 1, now + 1);
    sqlite
      .prepare(`INSERT INTO attempts (id, capture_id, step, state, revision, created_at, updated_at) VALUES (?, ?, ?, 'todo', 1, ?, ?)`)
      .run('att_c04_pm', 'cap_c04', '[下午 · P1] 完成需求评审稿', now + 2, now + 2);

    const overview = todayMod.getTodayOverview({ timezone: 'Asia/Shanghai' });
    assert.match(overview.dateKey, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(overview.buckets.morning.length >= 2);
    // 同在上午桶内，P0 排在 P2 前面
    const idxP0 = overview.buckets.morning.findIndex((t) => t.id === 'att_c04_p0');
    const idxP2 = overview.buckets.morning.findIndex((t) => t.id === 'att_c04_p2');
    assert.ok(idxP0 >= 0 && idxP2 >= 0 && idxP0 < idxP2, '同属上午时段内 P0 必须排在 P2 之前');
    assert.ok(overview.buckets.afternoon.some((t) => t.id === 'att_c04_pm'));

    // 今日完成划去：标记为 done 后仍保留在今日时段安排中呈现 completed=true（支持删除线划去与点击撤销），且不计入未完成 todos
    sqlite
      .prepare(`UPDATE attempts SET state = 'done', revision = revision + 1, updated_at = ? WHERE id = ?`)
      .run(now + 10, 'att_c04_p0');
    const afterDone = todayMod.getTodayOverview({ timezone: 'Asia/Shanghai', nowMs: now + 20 });
    const doneItem = afterDone.buckets.morning.find((t) => t.id === 'att_c04_p0');
    assert.ok(doneItem && doneItem.completed === true, '今日内勾选完成的事项应保留在今日清单中呈现划去态');
    assert.ok(afterDone.counts.completedToday >= 1, 'completedToday 应准确累计今日已完成项');
    const aiBriefAfterDone = todayMod.buildTodayBriefForAi({
      timezone: 'Asia/Shanghai',
      includePersonal: true,
      nowMs: now + 20,
    });
    assert.equal(
      aiBriefAfterDone.openTodos.some((line) => line.includes('修复登录态失效问题')),
      false,
      '已划去完成的事项不应再作为未完成待办注入 AI 上下文',
    );

    // includePersonal=false 时绝不携带任何日程或待办
    const clockOnly = todayMod.buildTodayBriefForAi({ timezone: 'Asia/Shanghai', includePersonal: false });
    assert.equal(clockOnly.hasPersonalData, false);
    assert.deepEqual(clockOnly.todaySchedules, []);
    assert.deepEqual(clockOnly.openTodos, []);
  }));

test('C05 ContextEngine 接入 FTS5 召回 + 今日实况并通过 P0-01 出站门禁（关记忆零泄露）', () =>
  withDb(() => {
    const now = Date.now();
    sqlite
      .prepare(`INSERT INTO captures (id, kind, raw_text, revision, created_at, updated_at) VALUES (?, 'thought', ?, 1, ?, ?)`)
      .run('cap_c05_fts', '串口波特率调到 115200 后蓝牙模块通信立刻稳定，不再丢包', now, now);
    sqlite
      .prepare(
        `INSERT INTO memories (id, kind, title, content, source_ref, status, enabled, verification_status, scope, revision, created_at, updated_at)
         VALUES (?, 'preference', ?, ?, 'capture:cap_c05_fts', 'active', 1, 'user_confirmed', 'global', 1, ?, ?)`,
      )
      .run('mem_c05_secret', '串口工作习惯', '串口波特率默认偏好夜间安静环境调试', now, now);

    // 1) 关闭长期记忆（useMemory=false），场景 discussion：FTS5 命中念头 + 今日实况进入载荷，且长期记忆 0 字节出站
    const bundle = contextMod.buildContext({
      query: '帮我分析串口波特率问题和今天怎么安排',
      mode: 'discuss',
      scene: 'discussion',
      useMemory: false,
      timezone: 'Asia/Shanghai',
    });
    assert.ok(bundle.items.some((item) => item.ref === 'capture:cap_c05_fts'), 'FTS5 应精准召回波特率念头');
    assert.equal(bundle.items.some((item) => item.ref.startsWith('memory:')), false, '关闭记忆不得发送长期记忆');
    assert.equal(bundle.ledger.memorySent, false);

    const payloadObj = contextMod.contextPayload(bundle);
    assert.ok(typeof payloadObj.currentTime === 'string' && payloadObj.currentTime.includes('Asia/Shanghai'));
    assert.ok(payloadObj.today && payloadObj.today.openTodos.length > 0, 'discussion 场景应注入今日待办视野');

    const promptStr = JSON.stringify({ context: payloadObj, request: '帮我分析串口波特率问题和今天怎么安排' });
    assert.equal(promptStr.includes('夜间安静环境调试'), false, '关闭记忆时载荷字节不得包含任何记忆正文');
    const attestation = contextMod.attestContext({
      bundle,
      system: 'system',
      prompt: promptStr,
      channel: 'companion.chat',
    });
    // 通过传输层 P0-01 出站门禁核验（含声明/封条/授权一致性）
    const ledger = outboundMod.assertOutboundGrant({ system: 'system', prompt: promptStr, outbound: attestation });
    assert.ok(ledger);
    assert.equal(ledger.memorySent, false);

    // 2) scene='general' 普通隔离场景：只提供纯时钟 currentTime，绝不泄露今日业务待办
    const generalBundle = contextMod.buildContext({
      query: '你好呀',
      mode: 'general',
      scene: 'general',
      useMemory: false,
      timezone: 'Asia/Shanghai',
    });
    const generalPayload = contextMod.contextPayload(generalBundle) as Record<string, unknown>;
    assert.ok(typeof generalPayload.currentTime === 'string');
    assert.equal('today' in generalPayload, false, 'general 场景不得注入今日个人待办');
  }));

test('C06 今日规划解析容错（parseDailyPlanOutput 支持中文时段与大小写容忍）', () => {
  const raw = `<think>先分出上午和下午</think>
\`\`\`json
{
  "summary": "今天先解决阻断上线的鉴权 Bug，再稳步推进周报与新界面整理。",
  "requirements": [
    {"title": "登录态稳定性", "detail": "修复刷新后偶发 401 的问题", "priority": "p0"},
    {"title": "周报输出", "detail": "汇总本周核心进展", "priority": "P1"}
  ],
  "items": [
    {"title": "排查鉴权中间件并补单测", "bucket": "上午", "priority": "p0", "estimatedMinutes": 45, "why": "最高优阻断项", "suggestedStartTime": "10:00", "suggestedEndTime": "10:45"},
    {"title": "整理本周开发周报", "bucket": "下午", "priority": "P1", "estimatedMinutes": 30, "why": "下午统一输出", "suggestedStartTime": null, "suggestedEndTime": null},
    {"title": "调研图标库", "bucket": "暂缓", "priority": "低", "estimatedMinutes": 20, "why": "有空再看", "suggestedStartTime": null, "suggestedEndTime": null}
  ]
}
\`\`\``;
  const parsed = dailyMod.parseDailyPlanOutput(raw, {
    dateKey: '2026-12-09',
    weekday: '周三',
    timezone: 'Asia/Shanghai',
    modelId: 'deepseek-chat',
    durationMs: 820,
  });
  assert.equal(parsed.requirements.length, 2);
  assert.equal(parsed.requirements[0]?.priority, 'P0');
  assert.equal(parsed.items.length, 3);
  assert.equal(parsed.items[0]?.bucket, 'morning');
  assert.equal(parsed.items[0]?.priority, 'P0');
  assert.equal(parsed.items[0]?.suggestedStartTime, '10:00');
  assert.equal(parsed.items[1]?.bucket, 'afternoon');
  assert.equal(parsed.items[2]?.bucket, 'later');
  assert.equal(parsed.items[2]?.priority, 'P2');
});

test('C07 今日规划一键事务落盘与 operationId 幂等防重', () =>
  withDb(() => {
    const payload = {
      operationId: 'op-c07-idempotent-1',
      dateKey: '2026-12-09',
      timezone: 'Asia/Shanghai',
      summary: '聚焦核心功能开发与体验收口。',
      requirements: [{ title: '需求拆解闭环', detail: '支持聊完直接生成时段清单', priority: 'P0' as const }],
      items: [
        { title: '实现时段规划卡片', bucket: 'morning' as const, priority: 'P0' as const, estimatedMinutes: 45, why: '核心交付' },
        { title: '验证桌面双主题视觉', bucket: 'afternoon' as const, priority: 'P1' as const, estimatedMinutes: 30, why: '收尾把关' },
      ],
    };

    const first = dailyMod.commitDailyPlan(payload);
    assert.equal(first.replayed, undefined);
    assert.equal(first.attempts.length, 2);
    assert.match(first.attempts[0]!.step, /^\[上午 · P0\] 实现时段规划卡片$/);
    assert.match(first.attempts[1]!.step, /^\[下午 · P1\] 验证桌面双主题视觉$/);

    // 同一 operationId + 相同载荷再次提交 → 幂等重放，绝不双写
    const second = dailyMod.commitDailyPlan(payload);
    assert.equal(second.replayed, true);
    assert.equal(second.captureId, first.captureId);
    const countRow = sqlite
      .prepare('SELECT COUNT(*) AS c FROM attempts WHERE capture_id = ?')
      .get(first.captureId) as { c: number };
    assert.equal(countRow.c, 2, '幂等重放不得重复插入 attempts');

    // 同一 operationId 改载荷 → 409 operation_key_conflict
    assert.throws(
      () => dailyMod.commitDailyPlan({ ...payload, summary: '被篡改的摘要' }),
      (err: unknown) => (err as { error?: string; status?: number })?.error === 'operation_key_conflict',
    );
  }));

test('C08 日历排期自动避冲突：已有日程零覆盖，满档时段仅落待办并如实回报', () =>
  withDb(() => {
    const now = Date.now();
    const dateKey = '2026-12-10';
    // 先把 2026-12-10 整个下午 14:00-18:00 全部占满
    sqlite
      .prepare(`INSERT INTO captures (id, kind, raw_text, revision, created_at, updated_at) VALUES (?, 'thought', ?, 1, ?, ?)`)
      .run('cap_c08_busy', '已有重要会议', now, now);
    sqlite
      .prepare(`INSERT INTO attempts (id, capture_id, step, state, revision, created_at, updated_at) VALUES (?, ?, ?, 'todo', 1, ?, ?)`)
      .run('att_c08_busy', 'cap_c08_busy', '全下午架构评审', now, now);
    scheduleMod.createSchedule('att_c08_busy', {
      date: dateKey,
      startTime: '14:00',
      endTime: '18:00',
      timezone: 'Asia/Shanghai',
      operationId: 'op-c08-pre-occupy',
    });

    const result = dailyMod.commitDailyPlan({
      operationId: 'op-c08-commit-1',
      dateKey,
      timezone: 'Asia/Shanghai',
      summary: '冲突保护测试',
      requirements: [],
      items: [
        {
          title: '上午核心开发',
          bucket: 'morning',
          priority: 'P0',
          estimatedMinutes: 45,
          addToSchedule: true,
        },
        {
          title: '下午冲突测试项',
          bucket: 'afternoon',
          priority: 'P1',
          estimatedMinutes: 60,
          addToSchedule: true,
        },
      ],
    });

    assert.equal(result.attempts.length, 2, '两条都应成功写入待办清单');
    assert.equal(result.scheduledCount, 1, '仅有空档的上午项写入日历');
    assert.equal(result.attempts[0]?.scheduled, true);
    assert.equal(result.attempts[1]?.scheduled, false);
    assert.equal(result.skippedSchedules.length, 1);
    assert.equal(result.skippedSchedules[0]?.title, '下午冲突测试项');
  }));

test('C09 Notion 风格超宽两栏首页与 @ 实时引用前端护栏校验', () => {
  const desktopCtx = fs.readFileSync(
    path.join(REPO_ROOT, 'src', 'client', 'v2', 'desktop', 'DesktopContext.tsx'),
    'utf8',
  );
  assert.match(desktopCtx, /rightPanelOpen:\s*false/, '默认应为 Notion 两栏收起右栏');

  const tokensCss = fs.readFileSync(path.join(REPO_ROOT, 'src', 'client', 'v2', 'tokens.css'), 'utf8');
  assert.match(tokensCss, /--content-measure:\s*880px;/, '画布行宽应拓宽至 880px 以上');

  const homeSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'client', 'v2', 'HomeV2Page.tsx'), 'utf8');
  assert.match(homeSrc, /home-mention-popover/, '首页应包含 @ 实时引用笔记浮层');
  assert.match(homeSrc, /home-today-drawer-toggle/, '首页应包含右上角今日清单抽屉开关');
  assert.match(homeSrc, /proposeDailyPlanForTurn/, '首页应接入聊完一键提炼今日时段规划闭环');
});

test('C10 生成规划方案 AI 输出宽容归一化（多余字段/null/中文ID/字符串耗时/环依赖全免疫 + 无步骤仍 fail-closed）', () => {
  // 1) 模拟 GLM/DeepSeek 常见“不规矩”但语义完整的规划输出（allowClarify=true 却忘了包 kind:"plan"）
  const messy = {
    title: '  一周完成 Hob 外脑接入  ',
    objective: '让 Hob 能安全读写拾念笔记',
    analysis: null,
    priority: 'P0', // 多余字段
    resources: [
      { title: 'MCP 规范', url: 'https://modelcontextprotocol.io' },
      '本地脚本 scripts/shinian-mcp-stdio.mjs',
    ],
    steps: [
      {
        id: '步骤 1',
        title: '在拾念设置页创建 Token',
        description: null,
        estimatedMinutes: '15分钟',
        dependsOn: ['不存在的步骤'],
        extraField: true,
      },
      {
        id: 2,
        title: '把配置写入 Hob 并联调',
        detail: '验证创建和修改笔记',
        duration: '1.5小时',
        dependsOn: '步骤 1',
      },
      {
        id: 'step_3',
        title: '验证环依赖被安全破除',
        dependsOn: ['2', 'step_3'],
        estimatedMinutes: 0, // <=0 应被自动忽略而非炸校验
      },
    ],
  };

  const normalizedWrap = workspaceAiMod.normalizeAiPlanDraftPayload(messy, true, '帮我做接入计划') as {
    kind: string;
    plan: unknown;
  };
  assert.equal(normalizedWrap.kind, 'plan');
  const validated = planServiceMod.planContent.parse(normalizedWrap.plan);
  assert.equal(validated.title, '一周完成 Hob 外脑接入');
  assert.equal(validated.goal, '让 Hob 能安全读写拾念笔记');
  assert.equal(validated.steps.length, 3);
  assert.equal(validated.steps[0]?.estimatedMinutes, 15);
  assert.equal(validated.steps[1]?.estimatedMinutes, 90);
  assert.deepEqual(validated.steps[1]?.dependsOn, [validated.steps[0]!.id]);
  assert.equal(validated.steps[2]?.estimatedMinutes, undefined);
  assert.equal(validated.resources?.length, 2);

  // 2) clarify 反问漏写 kind 字段也自动兼容
  const clarifyNormalized = workspaceAiMod.normalizeAiPlanDraftPayload(
    { questions: ['你每天预计投入多少分钟？', ''] },
    true,
  ) as { kind: string; questions: string[] };
  assert.equal(clarifyNormalized.kind, 'clarify');
  assert.deepEqual(clarifyNormalized.questions, ['你每天预计投入多少分钟？']);

  // 3) 完全没有步骤的垃圾对象绝不凭空编造，必须 fail-closed 被 Zod 拒绝
  const invalidNormalized = workspaceAiMod.normalizeAiPlanDraftPayload({ title: '空壳', steps: [] }, false);
  assert.throws(() => planServiceMod.planContent.parse(invalidNormalized));
});

test('C11 Markdown 规划零编造兜底解析（规划草案 + 今日时段规划均免疫非 JSON 输出，纯废话仍 fail-closed）', () => {
  // 1) 模型直接输出 Markdown 规划而非 JSON 时，应准确提取出真实标题、目标与步骤
  const mdPlan = [
    '<think>先按三步拆分学习计划</think>',
    '## 一周掌握 Rust 所有权计划',
    '目标：独立写出无编译警告的命令行工具',
    '1. 精读所有权与借用章节（45分钟）：完成官方书第 4 章练习',
    '2. 动手写一个 CLI 文件搜索器（1.5小时）：实践 Result 与生命周期',
    '3. 复盘常见借用检查报错（30分钟）：沉淀为拾念经验笔记',
  ].join('\n');

  const extracted = workspaceAiMod.parseMarkdownPlanFallback(mdPlan, false, '帮我做 Rust 计划');
  assert.ok(extracted);
  const validPlan = planServiceMod.planContent.parse(extracted);
  assert.equal(validPlan.title, '一周掌握 Rust 所有权计划');
  assert.equal(validPlan.goal, '独立写出无编译警告的命令行工具');
  assert.equal(validPlan.steps.length, 3);
  assert.equal(validPlan.steps[0]?.estimatedMinutes, 45);
  assert.equal(validPlan.steps[1]?.estimatedMinutes, 90);

  // 2) 模型只回了普通闲聊/拒绝说明（不足 2 条步骤）绝不编造，返回 null
  assert.equal(workspaceAiMod.parseMarkdownPlanFallback('抱歉，请告诉我你想规划什么主题。', false), null);

  // 3) 今日时段规划同时免疫尾逗号 + 字符串耗时 + Markdown 兜底
  const dailyMeta = {
    dateKey: '2026-12-09',
    weekday: '星期三',
    timezone: 'Asia/Shanghai',
    modelId: 'glm-4.1-flash',
    durationMs: 420,
  };
  const trailingCommaJson = '{"summary":"聚焦核心","tasks":[{"title":"联调同步接口","bucket":"上午","priority":"P0","duration":"45分钟",},],}';
  const dailyFromJson = dailyMod.parseDailyPlanOutput(trailingCommaJson, dailyMeta);
  assert.equal(dailyFromJson.items.length, 1);
  assert.equal(dailyFromJson.items[0]?.bucket, 'morning');
  assert.equal(dailyFromJson.items[0]?.estimatedMinutes, 45);

  const dailyMd = '### 上午必做\n- [ ] P0 修复规划草案返回格式\n### 下午推进\n- 联调 Hob MCP 外脑';
  const dailyFromMd = dailyMod.parseDailyPlanOutput(dailyMd, dailyMeta);
  assert.equal(dailyFromMd.items.length, 2);
  assert.equal(dailyFromMd.items[0]?.bucket, 'morning');
  assert.equal(dailyFromMd.items[0]?.priority, 'P0');
  assert.equal(dailyFromMd.items[1]?.bucket, 'afternoon');
});

test('C12 今日规划增强解析（多围栏/注释/裸换行/分桶对象/截断抢救/GFM 表格 + 废话仍 fail-closed）', () => {
  const meta = {
    dateKey: '2026-12-24',
    weekday: '周四',
    timezone: 'Asia/Shanghai',
    modelId: 'cn:deepseek-v4.1-flash',
    durationMs: 650,
  };

  // 1) 前面出现非 JSON 代码块 + 杂文含花括号 + JSON 含注释与网址 + 字符串内裸换行
  const noisy = [
    '<think>先看下用户提到的 {vmhgfs-fuse} 配置</think>',
    '参考命令（非规划）：',
    '```bash',
    'echo "{hello}"',
    '```',
    '根据 {today} 安排，规划如下：',
    '```json',
    '{',
    '  // 核心判断（注意保留 URL 中的双斜杠）',
    '  "summary": "先打通 SSH 与挂载配置，\n再整理三份笔记并参考 https://example.com/docs",',
    '  "plan": {',
    '    "morning": [{"title": "打通 VMware 共享目录与 SSH", "priority": "P0", "estimatedMinutes": 30}],',
    '    "afternoon": [{"title": "创建三份核心笔记模板", "priority": "P1", "estimatedMinutes": 45}]',
    '  }',
    '}',
    '```',
  ].join('\n');
  const parsedNoisy = dailyMod.parseDailyPlanOutput(noisy, meta);
  assert.equal(parsedNoisy.items.length, 2);
  assert.match(parsedNoisy.summary, /https:\/\/example\.com\/docs/);
  assert.equal(parsedNoisy.items[0]?.bucket, 'morning');
  assert.equal(parsedNoisy.items[0]?.priority, 'P0');
  assert.equal(parsedNoisy.items[1]?.bucket, 'afternoon');

  // 2) 被 maxOutputTokens 截断的半截 JSON：无损抢救已完整闭合的条目，绝不编造残缺条目
  const truncated = [
    '```json',
    '{',
    '  "summary": "聚焦两个核心动作。",',
    '  "requirements": [{"title": "环境联通", "detail": "完成挂载", "priority": "P0"}],',
    '  "items": [',
    '    {"title": "配置 fstab 自动挂载", "bucket": "afternoon", "priority": "P0", "estimatedMinutes": 20, "why": "基础依赖", "suggestedStartTime": "14:00", "suggestedEndTime": "14:20"},',
    '    {"title": "建立三份本地笔记", "bucket": "evening", "priority": "P1", "estimatedMinutes": 30, "why": "晚间收尾"},',
    '    {"title": "写到一半被截断的任务',
  ].join('\n');
  const parsedTrunc = dailyMod.parseDailyPlanOutput(truncated, meta);
  assert.equal(parsedTrunc.summary, '聚焦两个核心动作。');
  assert.equal(parsedTrunc.requirements.length, 1);
  assert.equal(parsedTrunc.items.length, 2);
  assert.equal(parsedTrunc.items[0]?.suggestedStartTime, '14:00');
  assert.equal(parsedTrunc.items[1]?.bucket, 'evening');

  // 3) GFM Markdown 表格输出兜底
  const mdTable = [
    '| 时段 | 优先级 | 事项 | 耗时 | 说明 |',
    '| --- | --- | --- | --- | --- |',
    '| 下午推进 | P0 | 打通虚拟机 SSH 与共享目录 | 30分钟 | 先通环境再干活 |',
    '| 晚上收尾 | P1 | 新建三个主题笔记并整理目录 | 45分钟 | 收口沉淀 |',
  ].join('\n');
  const parsedTable = dailyMod.parseDailyPlanOutput(mdTable, meta);
  assert.equal(parsedTable.items.length, 2);
  assert.equal(parsedTable.items[0]?.bucket, 'afternoon');
  assert.equal(parsedTable.items[0]?.priority, 'P0');
  assert.equal(parsedTable.items[0]?.estimatedMinutes, 30);
  assert.equal(parsedTable.items[1]?.bucket, 'evening');
  assert.equal(parsedTable.items[1]?.estimatedMinutes, 45);

  // 4) 纯废话无任何真实行动项仍严格 fail-closed
  assert.throws(
    () => dailyMod.parseDailyPlanOutput('好的，我理解你的想法了，随时可以开始聊。', meta),
    (err: unknown) => (err as { error?: string })?.error === 'daily_plan_invalid_json',
  );
});

test('C13 会话僵死状态自愈与暗黑模式代码块防污染护栏', async () => {
  const convSvc = await import('../../src/server/conversationService.ts');
  const convStore = await import('../../src/client/v2/home/conversationStore.ts');

  // 1) 服务端无在途任务但 SQLite 残留 streaming 消息时，cancelTurn 保持返回 cancelled=false 并自愈为 interrupted（保留已落库内容）
  withDb(() => {
    const conv = convSvc.createConversation({ title: '自愈回归测试会话' });
    convSvc.appendUserMessage(conv.id, '帮我看看 SSH 配置');
    const asst = convSvc.beginAssistantMessage({
      conversationId: conv.id,
      partnerMode: 'free',
      intent: 'chat',
      modelId: 'cn:deepseek-v4.1-flash',
      promptVersion: 'companion/v2',
      requestId: 'req-stale-c13',
      policy: null,
    });
    convSvc.saveAssistantStreamProgress(asst.id, '建好那三个笔记文件就能开工了。');

    const res = convSvc.cancelTurn(conv.id);
    assert.equal(res.cancelled, false);
    const healed = convSvc.getMessage(asst.id);
    assert.equal(healed?.status, 'interrupted');
    assert.equal(healed?.content, '建好那三个笔记文件就能开工了。');
  });

  // 2) 前端 mergePersistedMessagesToTurns 在 liveStatus.generating=false 时，绝不被残留 streaming 行或幽灵乐观轮次锁死 loading=true
  const fakeConv = {
    id: 'conv_c13',
    title: '测试会话',
    titleSource: 'auto' as const,
    status: 'active' as const,
    topicId: null,
    partnerMode: 'auto' as const,
    modelId: 'cn:deepseek-v4.1-flash',
    messageCount: 2,
    lastMessageAt: Date.now(),
    archivedAt: null,
    revision: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const merged = convStore.mergePersistedMessagesToTurns(
    fakeConv,
    [
      {
        id: 'm_u1', conversationId: 'conv_c13', seq: 1, role: 'user', content: '问题',
        status: 'complete', intent: null, partnerMode: 'auto', policy: null, disclosure: null,
        sentRefs: [], citedRefs: [], memoryDerived: false, allowMemory: true, sentItems: 0,
        modelId: null, promptVersion: null, requestId: null, degraded: null, errorCode: null,
        createdAt: 1, updatedAt: 1,
      },
      {
        id: 'm_a1', conversationId: 'conv_c13', seq: 2, role: 'assistant', content: '已完成文本',
        status: 'streaming', intent: 'chat', partnerMode: 'free', policy: null, disclosure: null,
        sentRefs: [], citedRefs: [], memoryDerived: false, allowMemory: true, sentItems: 0,
        modelId: 'cn:deepseek-v4.1-flash', promptVersion: 'companion/v2', requestId: null,
        degraded: null, errorCode: null, createdAt: 2, updatedAt: 2,
      },
    ],
    [
      convStore.createBaseCompanionTurn({
        id: 'ghost_optimistic',
        conversationId: 'conv_c13',
        userText: '幽灵占位',
      }),
    ],
    {
      conversationId: 'conv_c13',
      generating: false,
      activeMessageId: null,
      userMessageId: null,
      status: 'idle',
      content: '已完成文本',
      startedAt: null,
      errorCode: null,
      degraded: null,
      lastMessage: null,
      summary: null,
    },
    { keepOptimisticLoading: false },
  );
  assert.equal(merged.length, 1, '不应保留僵死的本地乐观 loading 占位');
  assert.equal(merged[0]?.loading, false, '服务端已非生成态时不应继续卡在 loading=true');
  assert.equal(merged[0]?.answer, '已完成文本');

  // 3) 暗黑模式代码块防污染 CSS 护栏（使用 :where 保持 (0,0,1) 特异性并排除旧版研究页 .legacy-with-rail）
  const gzTokens = fs.readFileSync(path.join(REPO_ROOT, 'src', 'client', 'gz-tokens.css'), 'utf8');
  assert.match(
    gzTokens,
    /pre:where\(:not\(\.v2-root \*\):not\(\.v2-chrome \*\):not\(\.legacy-with-rail \*\)\)/,
    '全局 pre 必须使用 :where 低特异性排除 V2 与旧版暗色研究页，避免压扁 .source-excerpt',
  );
  assert.match(gzTokens, /pre code\s*\{[\s\S]*background:\s*transparent;/, 'pre code 必须清除行内 code 背景块');
  const legacyCss = fs.readFileSync(path.join(REPO_ROOT, 'src', 'client', 'styles.css'), 'utf8');
  assert.match(legacyCss, /\.source-excerpt\s*\{[^}]*color:\s*var\(--text-primary\);/, '.source-excerpt 必须显式声明文字色');

  const richCss = fs.readFileSync(
    path.join(REPO_ROOT, 'src', 'client', 'v2', 'ui', 'RichReplyText.module.css'),
    'utf8',
  );
  assert.match(richCss, /\.codePre\s*\{[\s\S]*background:\s*transparent;/, '.codePre 必须显式透明承接 .codeBlock 背景');
  assert.match(richCss, /\.codePre code\s*\{[\s\S]*background:\s*transparent;/, '.codePre code 必须显式清除内层背景块');

  // 4) MCP 设置卡片与速记浮窗防布局回归护栏
  const mcpSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'src', 'client', 'v2', 'companion', 'ToolsMcpSettingsSection.tsx'),
    'utf8',
  );
  assert.doesNotMatch(mcpSrc, /className="section info-section"/, 'MCP 设置卡片不得复用无左右内边距的 legacy info-section');

  const quickCaptureSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'src', 'client', 'v2', 'QuickCapturePage.tsx'),
    'utf8',
  );
  assert.match(quickCaptureSrc, /className=\{`v2-root \$\{styles\.shell\}`\}/, '速记浮窗根节点必须携带 v2-root 避免被旧版粗白 focus 框污染');
  const quickCaptureCss = fs.readFileSync(
    path.join(REPO_ROOT, 'src', 'client', 'v2', 'QuickCapturePage.module.css'),
    'utf8',
  );
  assert.match(quickCaptureCss, /\.shell\s*\{[\s\S]*position:\s*fixed;/, '速记浮窗外层必须 fixed 满屏确保底栏不溢出');
});

test('C14 严审回归：jsonLoose 线性扫描/防篡改字符串/不误抽 requirements，Markdown 兜底防拒答误造与优先级防误判', async () => {
  const jsonLoose = await import('../../src/core/jsonLoose.ts');
  const dailyMod = await import('../../src/server/dailyPlannerService.ts');
  const meta = { dateKey: '2026-12-26', weekday: '周六', timezone: 'Asia/Shanghai', modelId: 'test', durationMs: 80 };

  // 1) 带礼貌前导语的截断 JSON：绝不把 requirements 数组冒充为 items，而是完整抢救真实 items 与 summary
  const prefixedTruncated = [
    '好的，以下是今日规划：',
    '{"summary":"聚焦核心工作","requirements":[{"title":"环境联通","detail":"完成挂载","priority":"P0"}],'
      + '"items":[{"title":"打通环境","bucket":"afternoon","priority":"P0","estimatedMinutes":30},{"title":"被截断',
  ].join('\n');
  assert.equal(jsonLoose.parseJsonLoose(prefixedTruncated), null, '未闭合顶层容器不得向内误抽子数组 requirements');
  const recovered = dailyMod.parseDailyPlanOutput(prefixedTruncated, meta);
  assert.equal(recovered.summary, '聚焦核心工作');
  assert.equal(recovered.requirements.length, 1);
  assert.equal(recovered.items.length, 1);
  assert.equal(recovered.items[0]?.title, '打通环境');

  // 2) 连续 40,000 个未闭合 `{` 保持 O(N) 线性完成，绝不阻塞事件循环
  const t0 = Date.now();
  assert.equal(jsonLoose.parseJsonLoose('{'.repeat(40_000)), null);
  assert.ok(Date.now() - t0 < 500, 'scanBalancedJsonSlices 必须保持线性时间复杂度');

  // 3) 注释含引号/右括号且字符串值内含真实尾逗号（"arr = [1, ]"），清理后绝不篡改字符串内容
  const commentedWithCommaInStr = [
    '{',
    '  // 注意不要漏掉 } 或 " 引号',
    '  "code": "arr = [1, ]",',
    '  "items": [{ "title": "保持原样", "bucket": "morning", },],',
    '}',
  ].join('\n');
  const parsedCommented = jsonLoose.parseJsonLoose(commentedWithCommaInStr) as { code: string; items: Array<{ title: string }> };
  assert.equal(parsedCommented.code, 'arr = [1, ]', 'sanitizeJsonCandidate 绝不得篡改字符串字面量内的逗号');
  assert.equal(parsedCommented.items[0]?.title, '保持原样');

  // 4) 引用块拒答、无匹配表头的任意表格、显式空 items:[] 均不误构造成虚假排期
  assert.throws(
    () => dailyMod.parseDailyPlanOutput('> 提示：请先告诉我今天具体要做哪些事项', meta),
    (err: unknown) => (err as { error?: string })?.error === 'daily_plan_invalid_json',
  );
  assert.throws(
    () => dailyMod.parseDailyPlanOutput('| 指标 | 数值 | 备注 |\n| --- | --- | --- |\n| CPU | 12% | 正常 |', meta),
    (err: unknown) => (err as { error?: string })?.error === 'daily_plan_invalid_json',
  );
  assert.throws(
    () => dailyMod.parseDailyPlanOutput('{"summary":"信息不足","items":[]}\n- 请补充今天具体目标', meta),
    (err: unknown) => (err as { error?: string })?.error === 'daily_plan_empty_items',
  );

  // 5) 字符串任务含「高」「低」「缓」普通词时保持 P1 不误判为 P0/P2
  const normalWords = dailyMod.parseDailyPlanOutput(
    JSON.stringify({ summary: '常规优化', items: ['优化高并发接口', '清理缓存目录', '低耦合重构'] }),
    meta,
  );
  assert.deepEqual(normalWords.items.map((i) => i.priority), ['P1', 'P1', 'P1']);
});

test('C15 严审回归：停止按钮同步中止 SSE + 切会话零串台 + 跨分片 CRLF SSE + QuickCapture IME/同步锁护栏', async () => {
  const { consumeSseEventStream } = await import('../../src/client/api/transport/index.ts');
  const apiMod = (await import('../../src/client/api.ts')).default;
  const convStore = await import('../../src/client/v2/home/conversationStore.ts');

  // 1) consumeSseEventStream 跨 chunk 拆分 \r 与 \n 仍正确派发事件
  const enc = new TextEncoder();
  const events: Array<{ event: string; data: Record<string, unknown> }> = [];
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(enc.encode('event: delta\r'));
      ctrl.enqueue(enc.encode('\ndata: {"text":"你好"}\r'));
      ctrl.enqueue(enc.encode('\n\r'));
      ctrl.enqueue(enc.encode('\nevent: done\r\ndata: {"ok":true}\r\n\r\n'));
      ctrl.close();
    },
  });
  await consumeSseEventStream(stream, (event, data) => events.push({ event, data }));
  assert.equal(events.length, 2);
  assert.equal(events[0]?.event, 'delta');
  assert.equal(events[0]?.data.text, '你好');
  assert.equal(events[1]?.event, 'done');

  // 2) cancelPersistedTurn 同步中止前端 SSE AbortSignal 并立即复位 generating=false，切会话不串台
  const vault = `vault-c15-${Date.now()}`;
  const makeConv = (id: string) => ({
    id, title: id, titleSource: 'auto' as const, status: 'active' as const, topicId: null,
    partnerMode: 'auto' as const, modelId: 'test', messageCount: 0, lastMessageAt: Date.now(),
    archivedAt: null, revision: 1, createdAt: Date.now(), updatedAt: Date.now(),
  });
  const origSetActive = apiMod.setActiveConversation;
  const origGetConv = apiMod.getConversation;
  const origStreamMsg = apiMod.streamConversationMessage;
  const origCancel = apiMod.cancelConversationTurn;
  const origList = apiMod.listConversations;
  let capturedSignal: AbortSignal | undefined;
  let requestOp: string | undefined;
  let cancelledOp: string | undefined;
  let resolveCancelReq!: () => void;
  let pushLateDelta: ((text: string) => void) | null = null;
  try {
    apiMod.setActiveConversation = async () => ({ activeConversationId: 'conv-a' });
    apiMod.listConversations = async () => ({ conversations: [makeConv('conv-a'), makeConv('conv-b')] });
    apiMod.getConversation = async (id: string) => ({
      conversation: makeConv(id),
      messages: { items: [], nextBeforeSeq: null },
      summary: null,
      status: {
        conversationId: id,
        generating: id === 'conv-a', // 模拟服务端尚未落完库仍报 generating=true
        activeMessageId: null, userMessageId: null, status: id === 'conv-a' ? 'streaming' : 'idle',
        content: '', startedAt: null, errorCode: null, degraded: null, lastMessage: null, summary: null,
      },
    });
    apiMod.streamConversationMessage = async (_id, _input, handlers, signal) => {
      capturedSignal = signal;
      requestOp = _input.operationId;
      pushLateDelta = handlers.onDelta ?? null;
      await new Promise<void>((resolve, reject) => {
        signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
        void resolve;
      });
    };
    apiMod.cancelConversationTurn = async (_id, _signal, operationId) => {
      cancelledOp = operationId;
      await new Promise<void>((r) => { resolveCancelReq = r; });
      return { cancelled: true, messageId: 'm1' };
    };

    await convStore.selectVaultConversation(vault, 'conv-a');
    const sendPromise = convStore.sendPersistedTurn(vault, {
      turnId: 'turn-c15',
      input: { input: '测试停止' },
      topicId: null, topicTitle: null, modelId: 'test',
      longTermMemoryEnabled: false, allowLongTermMemory: false, allowHistoryRetrieval: false,
      selectedResourceCount: 0,
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(convStore.getVaultConversationSnapshot(vault).generating, true);
    assert.equal(capturedSignal?.aborted, false);

    // 点击停止：在 /cancel 尚未返回前就已同步中止 SSE 并复位 generating=false
    const cancelPromise = convStore.cancelPersistedTurn(vault, 'conv-a');
    assert.ok(requestOp);
    assert.equal(cancelledOp, requestOp);
    assert.equal(capturedSignal?.aborted, true, '停止按钮必须立即中止前端 SSE AbortController');
    assert.equal(convStore.getVaultConversationSnapshot(vault).generating, false, '停止按钮必须同步乐观复位 generating=false');
    // 迟到的 delta 帧绝不可把已停止轮次重新写回 loading=true
    pushLateDelta?.('迟到的残片');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(convStore.getVaultConversationSnapshot(vault).turns.some((t) => t.loading), false);

    resolveCancelReq();
    await Promise.allSettled([cancelPromise, sendPromise]);
    // 即使后端对账仍短暂报 generating=true，已取消会话绝不被反向拉回生成态
    assert.equal(convStore.getVaultConversationSnapshot(vault).generating, false);
  } finally {
    apiMod.setActiveConversation = origSetActive;
    apiMod.getConversation = origGetConv;
    apiMod.streamConversationMessage = origStreamMsg;
    apiMod.cancelConversationTurn = origCancel;
    apiMod.listConversations = origList;
  }

  // 3) QuickCapturePage 中文 IME、同步锁与定时关窗清理 + HomeV2Page 前置取消护栏
  const qcSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'client', 'v2', 'QuickCapturePage.tsx'), 'utf8');
  assert.match(qcSrc, /e\.isComposing \|\| e\.keyCode === 229/);
  assert.match(qcSrc, /e\.nativeEvent\.isComposing \|\| e\.keyCode === 229/);
  assert.match(qcSrc, /savingRef\.current = true/);
  assert.match(qcSrc, /closeTimerRef\.current/);

  const homeSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'client', 'v2', 'HomeV2Page.tsx'), 'utf8');
  assert.match(homeSrc, /preStreamAbortRef\.current\?\.abort\(\)/);
  assert.match(homeSrc, /preStreamSignal:\s*preStreamController\.signal/);
});

// 「继续」配合本地多个主题会走澄清分支，不需要模型、外部服务或密钥。
async function localTurns() {
  const svc = await import('../../src/server/conversationService.ts');
  const turn = await import('../../src/server/conversationTurn.ts');
  const conv = svc.createConversation({ title: '离线并发对话' });
  sqlite.prepare('INSERT INTO topics (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run('topic_' + conv.id, '本地澄清', Date.now(), Date.now());
  const input = { input: '继续', resolveHistory: false, useWeb: false, useMcp: false, useMemory: false };
  assert.equal(intentMod.resolveIntent(input).needsConfirmation, true);
  const send = (id: string, hooks = {}) =>
    turn.sendTurn('isolated', conv.id, { ...input, operationId: id }, new AbortController().signal, hooks);
  return { svc, turn, conv, send };
}

test('同一会话的同步重发共用一轮，另一条操作不会插入孤立的用户消息', () => withDb(async () => {
  const { svc, conv, send } = await localTurns();
  const [one, two, extra] = await Promise.allSettled([send('first'), send('first'), send('second')]);
  assert.equal(one.status, 'fulfilled');
  assert.equal(two.status, 'fulfilled');
  assert.equal(extra.status, 'rejected');
  assert.equal(extra.reason?.error, 'conversation_turn_in_progress');
  assert.equal(one.value.assistantMessage.id, two.value.assistantMessage.id);
  assert.equal(svc.getConversation(conv.id).messageCount, 2);
  assert.equal(svc.getInflightRecord(conv.id), null);
}));

test('点击停止后即使本地答复恰好返回，也要落成 interrupted，不能伪装为完成', () => withDb(async () => {
  const { svc, turn, conv, send } = await localTurns();
  let cancelled = false;
  const result = await Promise.allSettled([send('cut', {
    onStatus(status: string) {
      if (status === 'streaming') queueMicrotask(() => { cancelled = turn.cancelConversationTurn(conv.id, 'cut').cancelled; });
    },
  })]);
  assert.equal(cancelled, true);
  assert.equal(result[0].status, 'rejected');
  const message = svc.findTurnByOperationId(conv.id, 'cut')?.assistantMessage;
  assert.equal(message?.status, 'interrupted');
  assert.equal(message?.content, '');
  assert.equal(message?.errorCode, 'cancelled');
  assert.equal(svc.getInflightRecord(conv.id), null);
}));

test('上一轮的迟到停止请求不能中止新一轮', () => withDb(async () => {
  const { turn, conv, send } = await localTurns();
  let cancellation;
  const resolved = await send('next', {
    onStatus(status: string) {
      if (status === 'streaming') cancellation = turn.cancelConversationTurn(conv.id, 'previous');
    },
  });
  assert.deepEqual(cancellation, { cancelled: false, messageId: null });
  assert.equal(resolved.assistantMessage.status, 'complete');
}));

test('规划清单按完整优先级标签分类，发送前核对目标会话并响应取消', () => {
  const meta = { dateKey: '2026-12-26', weekday: '周六', timezone: 'Asia/Shanghai', modelId: 'test', durationMs: 50 };
  const mdPlan = dailyMod.parseDailyPlanOutput(
    '- 完成 step0 环境检查 20分钟\n- 排查 http2 代理超时 30分钟\n- [P0] 修复核心登录接口 40分钟\n- P2 清理旧截图',
    meta,
  );
  assert.deepEqual(mdPlan.items.map((i) => i.priority), ['P1', 'P1', 'P0', 'P2']);

  const homeSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'client', 'v2', 'HomeV2Page.tsx'), 'utf8');
  assert.match(homeSrc, /api\.previewAiContext\(\{[\s\S]*?\},\s*preStreamController\.signal\)/);
  assert.match(homeSrc, /targetConversationId:\s*originConvId/);
  assert.match(homeSrc, /expectedSelectionSeq:\s*originSelectionSeq/);
  assert.match(homeSrc, /setSubmitting\(false\);[\s\S]*?selectVaultConversation\(vaultId,\s*conv\.id\)/);
});
