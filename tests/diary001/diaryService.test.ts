/**
 * GROWTH-DIARY-001 成长日记持久化、来源删除清洗、本地迁移与 P0-01 AI 草稿专项测试。
 *
 * 隔离纪律：全部数据库、密钥与临时文件位于系统 os.tmpdir() 下唯一目录，
 * 绝不触碰仓库 db/ 或 backups/；AI 测试使用本机 127.0.0.1:0 临时合成 HTTP 模型桩，零公网请求。
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { listenFixture } from '../loopbackHttp.ts';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

// 必须在 import db.ts 之前设置唯一临时根与路径，确保 100% 隔离（零触碰仓库 db/）
const TEST_ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shinian-diary001-'));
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
const diaryMod = await import('../../src/server/diaryService.ts');
const exportMod = await import('../../src/server/workspaceExport.ts');
const aiSettingsMod = await import('../../src/server/aiSettings.ts');
const wsSettingsMod = await import('../../src/server/workspaceSettings.ts');
const tzMod = await import('../../src/server/timezone.ts');
const wsApiMod = await import('../../src/server/workspaceApi.ts');

const { sqlite, defaultTenant, runWithTenant, closeAllDatabases } = dbMod;
const withDb = <T>(fn: () => T): T => runWithTenant(defaultTenant, fn);
const {
  confirmDailyDiary,
  deleteDailyDiary,
  dismissDailyAiDraft,
  generateDailyAiDraft,
  getDailyDiary,
  importLocalDiaries,
  linkDiarySyncedCapture,
  listDiaries,
  refreshDailyDiarySources,
  saveDailyDiaryDraft,
} = diaryMod;

after(() => {
  try {
    closeAllDatabases();
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

function insertCapture(id: string, rawText: string, createdAt: number, revision = 1): void {
  sqlite
    .prepare(
      `INSERT INTO captures (id, kind, raw_text, revision, created_at, updated_at, archived_at)
       VALUES (?, 'thought', ?, ?, ?, ?, NULL)`,
    )
    .run(id, rawText, revision, createdAt, createdAt);
}

function insertAttempt(id: string, captureId: string | null, step: string, resultText: string, observedAt: number): void {
  sqlite
    .prepare(
      `INSERT INTO attempts (id, capture_id, step, state, result_text, observed_at, revision, created_at, updated_at)
       VALUES (?, ?, ?, 'done', ?, ?, 1, ?, ?)`,
    )
    .run(id, captureId, step, resultText, observedAt, observedAt, observedAt);
}

function insertMemory(id: string, content: string, sourceRef: string, updatedAt: number): void {
  sqlite
    .prepare(
      `INSERT INTO memories (id, kind, content, source_ref, enabled, status, verification_status, source_type, revision, created_at, updated_at)
       VALUES (?, 'preference', ?, ?, 1, 'active', 'user_confirmed', 'user', 1, ?, ?)`,
    )
    .run(id, content, sourceRef, updatedAt, updatedAt);
}

test('D01 0028 迁移正确创建三张成长日记表与 8 个删除清洗触发器', () => withDb(() => {
  const tables = (
    sqlite
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'growth_diar%' ORDER BY name`)
      .all() as Array<{ name: string }>
  ).map((r) => r.name);
  assert.deepEqual(tables, ['growth_diaries', 'growth_diary_revisions', 'growth_diary_sources']);

  const triggers = (
    sqlite
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'scrub_diary_sources_%' ORDER BY name`)
      .all() as Array<{ name: string }>
  ).map((r) => r.name);
  assert.equal(triggers.length, 8);
}));

test('D02 暂存草稿与幂等重放：不递增正式 revision，空内容拒绝', () => withDb(() => {
  assert.throws(
    () => saveDailyDiaryDraft('2026-12-01', { bodyMarkdown: '   ', userReflection: '' }),
    (err: unknown) => err instanceof wsApiMod.WorkspaceError && err.error === 'diary_empty',
  );

  const d1 = saveDailyDiaryDraft('2026-12-01', {
    timezone: 'Asia/Shanghai',
    bodyMarkdown: '今天开始梳理本地架构。',
    userReflection: '节奏很舒服。',
    operationId: 'op-draft-1',
  });
  assert.equal(d1.status, 'user_editing');
  assert.equal(d1.revision, 0);
  assert.equal(d1.lockVersion, 1);
  assert.equal(d1.revisions.length, 0);

  // 同 operationId 幂等重放，不重复递增 lockVersion
  const replay = saveDailyDiaryDraft('2026-12-01', {
    timezone: 'Asia/Shanghai',
    bodyMarkdown: '今天开始梳理本地架构。',
    userReflection: '节奏很舒服。',
    operationId: 'op-draft-1',
  });
  assert.equal(replay.id, d1.id);
  assert.equal(replay.lockVersion, 1);
}));

test('D03 确认正式版本生成不可变 v1/v2 历史修订，并强制乐观锁校验', () => withDb(() => {
  const dayMs = tzMod.zonedDayStart(tzMod.parseLocalDate('2026-12-02')!, 'Asia/Shanghai') + 3600_000;
  insertCapture('cap-d03', '写下第一条测试念头', dayMs);

  const v1 = confirmDailyDiary('2026-12-02', {
    timezone: 'Asia/Shanghai',
    bodyMarkdown: '第一版正式正文',
    userReflection: '第一版反思',
    sources: [{ sourceRef: 'capture:cap-d03', sourceRevision: 1, epistemicKind: 'fact' }],
    note: '初次确认',
    operationId: 'op-confirm-v1',
  });
  assert.equal(v1.status, 'user_confirmed');
  assert.equal(v1.revision, 1);
  assert.equal(v1.revisions.length, 1);
  assert.equal(v1.revisions[0]!.revision, 1);
  assert.equal(v1.revisions[0]!.bodyMarkdown, '第一版正式正文');
  assert.equal(v1.revisions[0]!.note, '初次确认');

  // 错误的 lockVersion 触发 409 revision_conflict
  assert.throws(
    () =>
      confirmDailyDiary('2026-12-02', {
        bodyMarkdown: '冲突写入',
        expectedLockVersion: v1.lockVersion + 99,
      }),
    (err: unknown) => err instanceof wsApiMod.WorkspaceError && err.status === 409 && err.error === 'revision_conflict',
  );

  // 正常二次修订生成 v2，v1 不可变快照完好保留
  const v2 = confirmDailyDiary('2026-12-02', {
    timezone: 'Asia/Shanghai',
    bodyMarkdown: '第二版补充后的正式正文',
    userReflection: '第二版更新反思',
    sources: [{ sourceRef: 'capture:cap-d03', sourceRevision: 1, epistemicKind: 'fact' }],
    note: '晚间补充',
    expectedLockVersion: v1.lockVersion,
  });
  assert.equal(v2.revision, 2);
  assert.equal(v2.revisions.length, 2);
  assert.equal(v2.revisions[0]!.revision, 2);
  assert.equal(v2.revisions[0]!.bodyMarkdown, '第二版补充后的正式正文');
  assert.equal(v2.revisions[1]!.revision, 1);
  assert.equal(v2.revisions[1]!.bodyMarkdown, '第一版正式正文');
}));

test('D04 原记录修订触发 updated 标记且不静默覆盖正文；主动刷新仅更新来源摘录', () => withDb(() => {
  const dayMs = tzMod.zonedDayStart(tzMod.parseLocalDate('2026-12-03')!, 'Asia/Shanghai') + 3600_000;
  insertCapture('cap-d04', '原始文本 v1', dayMs, 1);

  confirmDailyDiary('2026-12-03', {
    bodyMarkdown: '我亲手写下的日记正文',
    userReflection: '我的主观感受',
    sources: [{ sourceRef: 'capture:cap-d04', sourceRevision: 1, epistemicKind: 'fact' }],
  });

  // 模拟原念头修订为 v2
  sqlite
    .prepare(`UPDATE captures SET raw_text = ?, revision = 2, updated_at = ? WHERE id = ?`)
    .run('修改后的最新文本 v2', dayMs + 5000, 'cap-d04');

  const afterEdit = getDailyDiary('2026-12-03')!;
  assert.equal(afterEdit.bodyMarkdown, '我亲手写下的日记正文');
  assert.equal(afterEdit.hasStaleSources, true);
  assert.equal(afterEdit.sources[0]!.sourceStatus, 'updated');
  assert.equal(afterEdit.sources[0]!.sourceRevision, 1);
  assert.equal(afterEdit.sources[0]!.currentRevision, 2);

  // 主动刷新来源后，来源恢复 active 且摘录更新，但手写正文与反思原样保留
  const refreshed = refreshDailyDiarySources('2026-12-03');
  assert.equal(refreshed.bodyMarkdown, '我亲手写下的日记正文');
  assert.equal(refreshed.userReflection, '我的主观感受');
  assert.equal(refreshed.hasStaleSources, false);
  assert.equal(refreshed.sources[0]!.sourceStatus, 'active');
  assert.equal(refreshed.sources[0]!.sourceRevision, 2);
  assert.ok(refreshed.sources[0]!.excerptSnapshot?.includes('修改后的最新文本 v2'));
}));

test('D05 删除清洗铁律：删除原记录后触发器即时置空摘录，历史修订与 AI 草稿摘录一并彻底清洗', () => withDb(() => {
  const dayMs = tzMod.zonedDayStart(tzMod.parseLocalDate('2026-12-04')!, 'Asia/Shanghai') + 3600_000;
  insertCapture('cap-secret-d05', '高度私密的原始念头文字SECRET_TOKEN_999', dayMs, 1);

  const confirmed = confirmDailyDiary('2026-12-04', {
    bodyMarkdown: '用户手写正文保留',
    userReflection: '反思保留',
    sources: [{ sourceRef: 'capture:cap-secret-d05', sourceRevision: 1, epistemicKind: 'fact' }],
  });

  // 写入一份引用该原记录的 AI 草稿到库中模拟真实场景
  sqlite
    .prepare(`UPDATE growth_diaries SET ai_draft_json = ? WHERE id = ?`)
    .run(
      JSON.stringify({
        reviewId: null,
        modelLabel: 'fake-model',
        generatedAt: dayMs,
        summaryText: 'AI 派生总结引用了 SECRET_TOKEN_999',
        bullets: [{ text: '摘录 SECRET_TOKEN_999', basis: 'observation', sourceRefs: ['capture:cap-secret-d05'] }],
        uncertainties: ['待确认'],
        sourceRefs: [
          {
            sourceRef: 'capture:cap-secret-d05',
            sourceRevision: 1,
            epistemicKind: 'fact',
            excerptSnapshot: 'SECRET_TOKEN_999',
            sourceStatus: 'active',
          },
        ],
        invalidated: false,
        invalidReason: null,
        dismissed: false,
      }),
      confirmed.id,
    );

  // 删除原记录 → 触发 SQLite AFTER DELETE 触发器
  sqlite.prepare(`DELETE FROM captures WHERE id = ?`).run('cap-secret-d05');

  // 直接查库核验触发器效果（甚至在应用层读取前，growth_diary_sources 就已置空）
  const rawSrc = sqlite
    .prepare(`SELECT source_status, excerpt_snapshot, title_snapshot FROM growth_diary_sources WHERE diary_id = ?`)
    .get(confirmed.id) as { source_status: string; excerpt_snapshot: string | null; title_snapshot: string | null };
  assert.equal(rawSrc.source_status, 'deleted');
  assert.equal(rawSrc.excerpt_snapshot, null);
  assert.equal(rawSrc.title_snapshot, null);

  // 读取日记触发服务层全量核验与历史修订/AI 草稿清洗
  const scrubbed = getDailyDiary('2026-12-04')!;
  assert.equal(scrubbed.hasStaleSources, true);
  assert.equal(scrubbed.sources[0]!.sourceStatus, 'deleted');
  assert.equal(scrubbed.sources[0]!.excerptSnapshot, null);
  assert.equal(scrubbed.revisions[0]!.sources[0]!.sourceStatus, 'deleted');
  assert.equal(scrubbed.revisions[0]!.sources[0]!.excerptSnapshot, null);
  assert.equal(scrubbed.aiDraft?.invalidated, true);
  assert.equal(scrubbed.aiDraft?.summaryText, '');
  assert.deepEqual(scrubbed.aiDraft?.bullets, []);
  assert.deepEqual(scrubbed.aiDraft?.uncertainties, []);
  assert.equal(scrubbed.aiDraft?.sourceRefs[0]!.excerptSnapshot, null);

  // 确认落盘数据中不再包含任何已删秘文
  const dbCheck = sqlite
    .prepare(`SELECT ai_draft_json FROM growth_diaries WHERE id = ?`)
    .get(confirmed.id) as { ai_draft_json: string };
  assert.equal(dbCheck.ai_draft_json.includes('SECRET_TOKEN_999'), false);
}));

test('D06 删除日记绝不影响原始业务记录，且支持 syncedCaptureId 回链与忽略草稿', () => withDb(() => {
  const dayMs = tzMod.zonedDayStart(tzMod.parseLocalDate('2026-12-05')!, 'Asia/Shanghai') + 3600_000;
  insertCapture('cap-keep-d06', '不可被删除的原始念头', dayMs);

  confirmDailyDiary('2026-12-05', {
    bodyMarkdown: '待删除的日记',
    sources: [{ sourceRef: 'capture:cap-keep-d06', sourceRevision: 1 }],
  });
  const linked = linkDiarySyncedCapture('2026-12-05', 'cap-keep-d06');
  assert.equal(linked.syncedCaptureId, 'cap-keep-d06');

  const del = deleteDailyDiary('2026-12-05', { expectedLockVersion: linked.lockVersion });
  assert.equal(del.deleted, true);
  assert.equal(getDailyDiary('2026-12-05'), null);

  // 原始 capture 必须完好存在
  const stillThere = sqlite.prepare(`SELECT id FROM captures WHERE id = ?`).get('cap-keep-d06');
  assert.ok(stillThere);
}));

test('D07 存量 localStorage 日记幂等迁入 SQLite（不覆盖已有服务端记录，且自动清洗已删来源）', () => withDb(() => {
  const dayMs = tzMod.zonedDayStart(tzMod.parseLocalDate('2026-12-06')!, 'Asia/Shanghai') + 3600_000;
  insertCapture('cap-mig-live', '仍然存在的来源', dayMs);

  const res1 = importLocalDiaries({
    items: [
      {
        dateKey: '2026-12-06',
        timezone: 'Asia/Shanghai',
        status: 'user_confirmed',
        origin: 'manual',
        bodyMarkdown: '从旧 localStorage 迁入的日记',
        userReflection: '迁入反思',
        sources: [
          { sourceRef: 'capture:cap-mig-live', sourceRevision: 1, excerptSnapshot: '仍然存在的来源' },
          { sourceRef: 'capture:cap-mig-gone', sourceRevision: 1, excerptSnapshot: '已删脏摘录SHOULD_BE_SCRUBBED' },
        ],
        revision: 1,
        revisions: [
          {
            revision: 1,
            confirmedAt: dayMs,
            origin: 'manual',
            bodyMarkdown: '从旧 localStorage 迁入的日记',
            userReflection: '迁入反思',
            sources: [
              { sourceRef: 'capture:cap-mig-gone', sourceRevision: 1, excerptSnapshot: '已删脏摘录SHOULD_BE_SCRUBBED' },
            ],
            note: null,
          },
        ],
        confirmedAt: dayMs,
        createdAt: dayMs,
        updatedAt: dayMs,
      },
      // 已存在的 2026-12-02 必须跳过，绝不覆盖
      {
        dateKey: '2026-12-02',
        status: 'user_confirmed',
        origin: 'manual',
        bodyMarkdown: '试图覆盖服务端已有记录的旧文本',
        revision: 1,
      },
    ],
  });
  assert.equal(res1.imported, 1);
  assert.equal(res1.skipped, 1);
  assert.deepEqual(res1.dateKeys, ['2026-12-06']);

  const migrated = getDailyDiary('2026-12-06')!;
  assert.equal(migrated.bodyMarkdown, '从旧 localStorage 迁入的日记');
  const goneSrc = migrated.sources.find((s) => s.sourceRef === 'capture:cap-mig-gone')!;
  assert.equal(goneSrc.sourceStatus, 'deleted');
  assert.equal(goneSrc.excerptSnapshot, null);
  assert.equal(migrated.revisions[0]!.sources[0]!.excerptSnapshot, null);

  // 确认 2026-12-02 未被覆盖
  assert.equal(getDailyDiary('2026-12-02')!.bodyMarkdown, '第二版补充后的正式正文');

  // 二次迁移完全幂等跳过
  const res2 = importLocalDiaries({
    items: [
      {
        dateKey: '2026-12-06',
        status: 'user_confirmed',
        origin: 'manual',
        bodyMarkdown: '二次重复导入',
        revision: 1,
      },
    ],
  });
  assert.equal(res2.imported, 0);
  assert.equal(res2.skipped, 1);
}));

test('D08 AI 每日草稿：无记录拒绝编造；严格走 P0-01 显式 grant、剔除编造引用、关闭记忆零出站、不覆写正式正文', () => withDb(async () => {
  const receivedPayloads: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      receivedPayloads.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-diary-test',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'fake-diary-model',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  summary: '今天记录了一条关于状态机的念头并完成了一次实验尝试。',
                  bullets: [
                    {
                      text: '记录了状态机拆分思路并验证了迁移流程。',
                      basis: 'observation',
                      sourceRefs: ['capture:cap-ai-d08', 'attempt:att-ai-d08', 'capture:hallucinated-999'],
                    },
                    {
                      text: '从实践反馈看，数据边界正在收敛。',
                      basis: 'inference',
                      sourceRefs: ['attempt:att-ai-d08'],
                    },
                  ],
                  uncertainties: ['后续边界表现仍待进一步观察。'],
                }),
              },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 80, total_tokens: 180 },
        }),
      );
    });
  });

  await listenFixture(server);
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

  try {
    // 写入隔离库中的测试模型配置（本机回环桩）
    await aiSettingsMod.saveAiSettings({
      name: 'LocalFake',
      baseUrl,
      modelId: 'fake-diary-model',
      apiKey: 'sk-synthetic-diary-test-key',
      enabled: true,
      allowLocal: true,
    });
    wsSettingsMod.setLongTermMemoryEnabled(true);

    // 1. 空白日（无任何真实记录）必须拒绝，绝不编造
    await assert.rejects(
      () => generateDailyAiDraft('acc-1', '2026-11-15', { timezone: 'Asia/Shanghai' }),
      (err: unknown) => err instanceof wsApiMod.WorkspaceError && err.status === 409 && err.error === 'diary_no_day_sources',
    );
    assert.equal(receivedPayloads.length, 0);

    // 2. 准备 2026-12-07 的真实记录 + 一条长期记忆
    const dayMs = tzMod.zonedDayStart(tzMod.parseLocalDate('2026-12-07')!, 'Asia/Shanghai') + 7200_000;
    insertCapture('cap-ai-d08', '状态机拆分笔记', dayMs);
    insertAttempt('att-ai-d08', 'cap-ai-d08', '跑一次本地迁移测试', '全部通过', dayMs + 600_000);
    insertMemory('mem-ai-d08', 'PRIVATE_MEMORY_SECRET_XYZ', 'capture:cap-ai-d08', dayMs + 1200_000);

    // 先由用户写一篇已确认正式日记，验证后续生成 AI 草稿绝不覆写正式正文
    confirmDailyDiary('2026-12-07', {
      timezone: 'Asia/Shanghai',
      bodyMarkdown: '我亲自写下的正式正文（绝不可被覆盖）',
      userReflection: '我自己的反思（绝不可被覆盖）',
    });

    // 关闭本轮 useMemory=false 生成 AI 草稿：记忆必须被扣留且发包字节中 0 出现
    const generated = await generateDailyAiDraft('acc-1', '2026-12-07', {
      timezone: 'Asia/Shanghai',
      useMemory: false,
    });

    assert.equal(receivedPayloads.length, 1);
    assert.equal(receivedPayloads[0]!.includes('PRIVATE_MEMORY_SECRET_XYZ'), false, '关闭记忆后载荷不得出现记忆正文');

    // 验证正式正文与反思丝毫未动
    assert.equal(generated.diary.status, 'user_confirmed');
    assert.equal(generated.diary.revision, 1);
    assert.equal(generated.diary.bodyMarkdown, '我亲自写下的正式正文（绝不可被覆盖）');
    assert.equal(generated.diary.userReflection, '我自己的反思（绝不可被覆盖）');

    // 验证 AI 草稿落库、编造引用被强制剥离进 rejectedCitations、未授权记忆如实扣留
    assert.ok(generated.diary.aiDraft);
    assert.equal(generated.diary.aiDraft.bullets.length, 2);
    assert.deepEqual(generated.diary.aiDraft.bullets[0]!.sourceRefs, ['capture:cap-ai-d08', 'attempt:att-ai-d08']);
    assert.deepEqual(generated.disclosure.rejectedCitations, ['capture:hallucinated-999']);
    assert.equal(generated.disclosure.allowMemory, false);
    assert.equal(generated.disclosure.memorySent, false);
    assert.equal(generated.disclosure.withheld.length, 1);
    assert.equal(generated.disclosure.withheld[0]!.ref, 'memory:mem-ai-d08');

    // 忽略 AI 草稿不改正式正文
    const dismissed = dismissDailyAiDraft('2026-12-07');
    assert.equal(dismissed.aiDraft?.dismissed, true);
    assert.equal(dismissed.status, 'user_confirmed');
    assert.equal(dismissed.bodyMarkdown, '我亲自写下的正式正文（绝不可被覆盖）');

    // 开启 useMemory=true 生成 AI 草稿：记忆获显式授权发出；随后删除该记忆，AI 草稿立即失效并彻底清空摘录
    const withMem = await generateDailyAiDraft('acc-1', '2026-12-07', {
      timezone: 'Asia/Shanghai',
      useMemory: true,
    });
    assert.equal(receivedPayloads.length, 2);
    assert.equal(receivedPayloads[1]!.includes('PRIVATE_MEMORY_SECRET_XYZ'), true);
    assert.equal(withMem.disclosure.allowMemory, true);
    assert.equal(withMem.disclosure.memorySent, true);
    assert.equal(withMem.disclosure.withheld.length, 0);

    // 删除该记忆 → 触发器置空 + 读取自动清洗 AI 草稿
    sqlite.prepare(`DELETE FROM memories WHERE id = ?`).run('mem-ai-d08');
    const afterMemDelete = getDailyDiary('2026-12-07')!;
    assert.equal(afterMemDelete.aiDraft?.invalidated, true);
    assert.equal(afterMemDelete.aiDraft?.summaryText, '');
    assert.deepEqual(afterMemDelete.aiDraft?.bullets, []);
    // 用户的正式手写正文依然原样完好
    assert.equal(afterMemDelete.bodyMarkdown, '我亲自写下的正式正文（绝不可被覆盖）');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}));

test('D09 列表分页与全量文本导出包含成长日记且绝不泄露已删来源摘录', () => withDb(() => {
  const listed = listDiaries({ scopeType: 'daily', limit: 20 });
  assert.ok(listed.items.length >= 4);

  const exported = exportMod.getWorkspaceExportRows();
  assert.ok(Array.isArray(exported.growthDiaries));
  assert.ok(Array.isArray(exported.growthDiarySources));
  assert.ok(Array.isArray(exported.growthDiaryRevisions));
  assert.ok(exported.growthDiaries.some((d: Record<string, unknown>) => d.dateKey === '2026-12-02'));
  assert.ok(exported.growthDiaryRevisions.length >= 2);

  // 已删来源在导出中摘录必须为 null
  const deletedExported = (exported.growthDiarySources as Array<Record<string, unknown>>).filter(
    (s) => s.sourceStatus === 'deleted',
  );
  assert.ok(deletedExported.length >= 1);
  for (const s of deletedExported) {
    assert.equal(s.excerptSnapshot, null);
  }
}));

test('D10 全 9 类来源实时核验回归（防止 experience 等表列名漂移导致 /api/diaries 500）', () => withDb(() => {
  const now = Date.now();
  sqlite.prepare(`INSERT INTO captures (id, kind, raw_text, revision, created_at, updated_at) VALUES (?, 'thought', ?, 1, ?, ?)`).run('cap-d10', '全源回归念头', now, now);
  sqlite.prepare(`INSERT INTO captures (id, kind, raw_text, revision, created_at, updated_at) VALUES (?, 'experience', ?, 2, ?, ?)`).run('exp-d10', '全源回归经验正文', now, now);
  sqlite.prepare(`INSERT INTO experience_notes (capture_id, title, origin_kind, created_at, updated_at) VALUES (?, ?, 'manual', ?, ?)`).run('exp-d10', '全源回归经验标题', now, now);
  sqlite.prepare(`INSERT INTO attempts (id, capture_id, step, state, result_text, revision, created_at, updated_at) VALUES (?, ?, ?, 'done', ?, 1, ?, ?)`).run('att-d10', 'cap-d10', '全源回归实践', '实践观察', now, now);
  sqlite.prepare(`INSERT INTO topics (id, title, exploring_question, revision, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)`).run('top-d10', '全源回归主题', '验证什么问题？', now, now);
  sqlite.prepare(`INSERT INTO plans (id, topic_id, revision, status, created_at, updated_at) VALUES (?, ?, 1, 'active', ?, ?)`).run('plan-d10', 'top-d10', now, now);
  sqlite.prepare(`INSERT INTO plan_versions (plan_id, revision, content_json, status, topic_id, created_at) VALUES (?, 1, ?, 'active', ?, ?)`).run('plan-d10', JSON.stringify({ title: '全源回归计划', goal: '计划目标', steps: [] }), 'top-d10', now);
  sqlite.prepare(`INSERT INTO resources (id, title, description, resource_type, extraction_status, revision, created_at, updated_at) VALUES (?, ?, ?, 'text', 'completed', 1, ?, ?)`).run('res-d10', '全源回归资料', '资料摘要', now, now);
  sqlite.prepare(`INSERT INTO memories (id, kind, title, content, status, scope, verification_status, source_type, source_ref, enabled, revision, created_at, updated_at) VALUES (?, 'preference', ?, ?, 'active', 'global', 'user_confirmed', 'user', 'capture:cap-d10', 1, 1, ?, ?)`).run('mem-d10', '偏好', '全源回归记忆', now, now);
  sqlite.prepare(`INSERT INTO schedule_blocks (id, attempt_id, title, starts_at, ends_at, timezone, note, status, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'Asia/Shanghai', ?, 'active', 1, ?, ?)`).run('sch-d10', 'att-d10', '全源回归日程', now, now + 1800_000, '日程备注', now, now);
  sqlite.prepare(`INSERT INTO stage_reviews (id, status, range_from, range_to, timezone, range_preset, created_at, updated_at) VALUES (?, 'done', ?, ?, 'Asia/Shanghai', '7d', ?, ?)`).run('rev-d10', now - 86400_000, now, now, now);

  const refs = [
    'capture:cap-d10',
    'experience:exp-d10',
    'attempt:att-d10',
    'topic:top-d10',
    'plan:plan-d10',
    'resource:res-d10',
    'memory:mem-d10',
    'schedule:sch-d10',
    'review:rev-d10',
  ];

  for (const ref of refs) {
    const live = diaryMod.inspectLiveSource(ref);
    assert.equal(live.exists, true, `inspectLiveSource(${ref}) 应命中真实记录`);
    assert.ok(live.title.length > 0, `inspectLiveSource(${ref}) 应返回非空标题`);
  }

  const confirmed = confirmDailyDiary('2026-12-09', {
    bodyMarkdown: '绑定全部 9 类业务来源的成长日记。',
    timezone: 'Asia/Shanghai',
    sources: refs.map((sourceRef) => ({ sourceRef, epistemicKind: 'fact' as const })),
  });
  assert.equal(confirmed.sources.length, 9);
  for (const s of confirmed.sources) {
    assert.equal(s.sourceStatus, 'active', `来源 ${s.sourceRef} 应为 active`);
  }

  // 模拟 /api/diaries 与 /api/diaries/:dateKey 完整水合路径
  const fetched = getDailyDiary('2026-12-09');
  assert.ok(fetched);
  assert.equal(fetched.sources.length, 9);
  const listed = listDiaries({ scopeType: 'daily', limit: 50 });
  assert.ok(listed.items.some((d) => d.dateKey === '2026-12-09'));
}));
