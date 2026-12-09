/**
 * SEARCH-FTS5-001 本地 SQLite FTS5 全文检索专项测试套件（F01–F10）：
 *  - 0029 迁移建表与 10 个数据库级 AFTER DELETE 原子清理触发器；
 *  - 中英文全字长（1 字 / 2 字 / 多字顺序短语 / 全角半角 / 英文前缀）与跨句防误连；
 *  - 多词空格 AND 组合检索、8 类全库联合命中与按 types 过滤；
 *  - BM25 标题加权排序（标题 3.0x > 正文 1.0x）；
 *  - 隐私防复活铁律（硬删除任意主表/子表后原子零残留；绝不索引凭据/已删日记摘录/已忽略草稿）；
 *  - FTS5 语法注入与特殊标点免疫；增量更新同步、全量重建与千条性能基准。
 *
 * 隔离纪律：所有数据库与临时文件位于规范化后的 os.tmpdir() 隔离目录，绝不触碰仓库 db/ 或 backups/。
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const TEST_ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shinian-fts5-'));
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
const ftsMod = await import('../../src/server/ftsSearchService.ts');
const diaryMod = await import('../../src/server/diaryService.ts');

const { sqlite, defaultTenant, runWithTenant, closeAllDatabases } = dbMod;
const {
  buildFtsMatchQuery,
  ensureFtsSynced,
  getFtsIndexStats,
  isFtsAvailable,
  rebuildFtsIndex,
  runFullTextSearch,
  tokenizeForFtsIndex,
} = ftsMod;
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

test('F01 0029 迁移正确创建 FTS5 虚拟表、元数据表与 10 个原子删除清理触发器', () =>
  withDb(() => {
    assert.equal(isFtsAvailable(), true, 'search_fts_index 与 search_fts_docs 必须已创建');
    const triggers = (
      sqlite
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'fts_cleanup_on_%' ORDER BY name`)
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    assert.equal(triggers.length, 10, `应有 10 个 fts_cleanup_on_* 触发器，实际：${triggers.join(', ')}`);
  }));

test('F02 中英文混合分词准确度：单字、双字、多字顺序短语、全角归一化、英文前缀与跨句防误连', () =>
  withDb(() => {
    const now = Date.now();
    // 跨句防误连测试：前句尾字「波」、后句首字「特率」之间被逗号隔开，绝不能被「波特率」误命中
    sqlite
      .prepare(`INSERT INTO captures (id, kind, raw_text, revision, created_at, updated_at) VALUES (?, 'thought', ?, 1, ?, ?)`)
      .run('cap_f02_real', '串口波特率不匹配会导致乱码，检查 PWM 占空比与 reconnect 机制', now, now);
    sqlite
      .prepare(`INSERT INTO captures (id, kind, raw_text, revision, created_at, updated_at) VALUES (?, 'thought', ?, 1, ?, ?)`)
      .run('cap_f02_scrambled', '记录一次率波特实验，以及水波，特率分别观察', now, now);

    // 1) 三字顺序短语精确命中，排除乱序和跨句标点拼接
    const res3 = runFullTextSearch('波特率');
    assert.equal(res3.engine, 'fts5');
    assert.deepEqual(res3.captures.map((c) => c.id), ['cap_f02_real']);

    // 2) 两字中文精准命中
    const res2 = runFullTextSearch('乱码');
    assert.ok(res2.captures.some((c) => c.id === 'cap_f02_real'));

    // 3) 单字中文命中
    const res1 = runFullTextSearch('码');
    assert.ok(res1.captures.some((c) => c.id === 'cap_f02_real'));

    // 4) 全角字母与大小写归一化
    const resFullWidth = runFullTextSearch('ＰＷＭ');
    assert.ok(resFullWidth.captures.some((c) => c.id === 'cap_f02_real'));

    // 5) 英文前缀匹配（recon -> reconnect）
    const resPrefix = runFullTextSearch('recon');
    assert.ok(resPrefix.captures.some((c) => c.id === 'cap_f02_real'));

    // 分词函数单测核验哨兵存在
    const tok = tokenizeForFtsIndex('水波，特率');
    assert.ok(tok.includes('zsep'), '不同中文片段间必须存在哨兵隔离');
  }));

test('F03 多词空格组合 AND 检索：同时命中跨位置多关键词，排除仅含单侧词的干扰项', () =>
  withDb(() => {
    const now = Date.now();
    sqlite
      .prepare(`INSERT INTO captures (id, kind, raw_text, revision, created_at, updated_at) VALUES (?, 'thought', ?, 1, ?, ?)`)
      .run('cap_f03_both', '用 25 分钟最小草稿方法彻底克服高阻力任务的启动拖延', now, now);
    sqlite
      .prepare(`INSERT INTO captures (id, kind, raw_text, revision, created_at, updated_at) VALUES (?, 'thought', ?, 1, ?, ?)`)
      .run('cap_f03_only_a', '今天只聊了启动拖延的原因，没提具体办法', now, now);
    sqlite
      .prepare(`INSERT INTO captures (id, kind, raw_text, revision, created_at, updated_at) VALUES (?, 'thought', ?, 1, ?, ?)`)
      .run('cap_f03_only_b', '先画一个最小草稿原型看看效果', now, now);

    const res = runFullTextSearch('拖延 草稿');
    assert.equal(res.engine, 'fts5');
    assert.deepEqual(res.terms, ['拖延', '草稿']);
    assert.deepEqual(res.captures.map((c) => c.id), ['cap_f03_both']);
  }));

test('F04 全 8 类资产联合全文命中（含资料正文切片与伙伴对话消息）及 types 精确过滤', () =>
  withDb(() => {
    const now = Date.now();
    const kw = '星际导航校准';

    sqlite
      .prepare(`INSERT INTO captures (id, kind, raw_text, revision, created_at, updated_at) VALUES (?, 'thought', ?, 1, ?, ?)`)
      .run('cap_f04', `念头记录：思考${kw}的核心指标`, now, now);
    sqlite
      .prepare(`INSERT INTO attempts (id, capture_id, step, state, result_text, revision, created_at, updated_at) VALUES (?, ?, ?, 'done', ?, 1, ?, ?)`)
      .run('att_f04', 'cap_f04', '做一次定向验证', `实测${kw}误差收敛到 0.2 度`, now, now);
    sqlite
      .prepare(`INSERT INTO captures (id, kind, raw_text, revision, created_at, updated_at) VALUES (?, 'experience', ?, 1, ?, ?)`)
      .run('exp_f04', `经验正文：${kw}前要先排除磁干扰`, now, now);
    sqlite
      .prepare(`INSERT INTO experience_notes (capture_id, title, origin_kind, conditions_text, created_at, updated_at) VALUES (?, ?, 'manual', ?, ?, ?)`)
      .run('exp_f04', `${kw}排查清单`, '强磁环境适用', now, now);
    diaryMod.confirmDailyDiary('2026-12-10', {
      bodyMarkdown: `今天在日记里复盘了${kw}的实验收获。`,
      userReflection: '节奏很稳。',
      timezone: 'Asia/Shanghai',
    });
    sqlite
      .prepare(`INSERT INTO topics (id, title, description, exploring_question, revision, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)`)
      .run('top_f04', `${kw}专题`, '围绕校准精度整理', '如何降低温漂？', now, now);
    sqlite
      .prepare(`INSERT INTO resources (id, title, description, resource_type, extraction_status, revision, created_at, updated_at) VALUES (?, ?, ?, 'pdf', 'completed', 1, ?, ?)`)
      .run('res_f04', '陀螺仪手册', '硬件参考文档', now, now);
    // 关键词仅藏在 resource_chunks 切片正文里，验证正文切片同样可检索！
    sqlite
      .prepare(`INSERT INTO resource_chunks (id, resource_id, ordinal, text, created_at) VALUES (?, ?, 0, ?, ?)`)
      .run('chk_f04', 'res_f04', `第三章附录：${kw}在低温下的补偿公式说明。`, now);
    sqlite
      .prepare(`INSERT INTO memories (id, kind, title, content, status, scope, verification_status, source_type, source_ref, enabled, revision, created_at, updated_at) VALUES (?, 'preference', ?, ?, 'active', 'global', 'user_confirmed', 'user', 'capture:cap_f04', 1, 1, ?, ?)`)
      .run('mem_f04', '实验习惯', `做${kw}时习惯先记录基线日志`, now, now);
    sqlite
      .prepare(`INSERT INTO conversations (id, title, status, message_count, revision, created_at, updated_at) VALUES (?, ?, 'active', 1, 1, ?, ?)`)
      .run('conv_f04', '与伙伴讨论传感误差', now, now);
    sqlite
      .prepare(`INSERT INTO conversation_messages (id, conversation_id, seq, role, content, status, created_at, updated_at) VALUES (?, ?, 1, 'user', ?, 'complete', ?, ?)`)
      .run('cmsg_f04', 'conv_f04', `帮我梳理一下${kw}的三个主要误差来源`, now, now);

    const all = runFullTextSearch(kw);
    assert.equal(all.engine, 'fts5');
    assert.ok(all.captures.some((x) => x.id === 'cap_f04'), '应命中念头');
    assert.ok(all.attempts.some((x) => x.id === 'att_f04'), '应命中实践结果');
    assert.ok(all.experiences.some((x) => x.id === 'exp_f04'), '应命中经验');
    assert.ok(all.diaries.some((x) => x.dateKey === '2026-12-10'), '应命中成长日记');
    assert.ok(all.topics.some((x) => x.id === 'top_f04'), '应命中主题');
    assert.ok(all.resources.some((x) => x.id === 'res_f04' && x.matchField === 'resource.content'), '应命中资料正文切片');
    assert.ok(all.memories.some((x) => x.id === 'mem_f04'), '应命中长期记忆');
    assert.ok(all.conversations.some((x) => x.id === 'conv_f04'), '应命中伙伴对话消息');
    assert.ok(all.unified.length >= 8, 'unified 应聚合全部 8 类命中');

    // 验证 types 过滤精确生效
    const onlyDiaryAndRes = runFullTextSearch(kw, { types: ['diary', 'resource'] });
    assert.equal(onlyDiaryAndRes.captures.length, 0);
    assert.equal(onlyDiaryAndRes.attempts.length, 0);
    assert.equal(onlyDiaryAndRes.diaries.length, 1);
    assert.equal(onlyDiaryAndRes.resources.length, 1);
  }));

test('F05 BM25 标题加权排序：标题直接命中应排在仅长正文顺带提及之上', () =>
  withDb(() => {
    const now = Date.now();
    const filler = '这是一段用于拉长正文长度的普通记录内容，讨论日常工作节奏和项目进度安排。'.repeat(12);
    // 先插入长正文低频顺带提及（updated_at 甚至更新一些）
    sqlite
      .prepare(`INSERT INTO topics (id, title, description, revision, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)`)
      .run('top_bm25_body', '年度日常杂记', `${filler} 偶尔提到一次量子退火思路。`, now + 5000, now + 5000);
    // 再插入标题直击核心词的记录
    sqlite
      .prepare(`INSERT INTO topics (id, title, description, revision, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)`)
      .run('top_bm25_title', '量子退火专项研究', '聚焦量子退火的收敛策略', now, now);

    const res = runFullTextSearch('量子退火', { types: ['topic'] });
    assert.equal(res.topics.length, 2);
    assert.equal(res.topics[0]!.id, 'top_bm25_title', '标题直击记录 BM25 得分应显著高于长文顺带提及');
    assert.ok(res.topics[0]!.score > res.topics[1]!.score);
  }));

test('F06 防隐私复活铁律：硬删除源表记录后，触发器即时原子清空 FTS5 索引零残留', () =>
  withDb(() => {
    const now = Date.now();
    const secret = '绝密代号红杉林七号';
    sqlite
      .prepare(`INSERT INTO captures (id, kind, raw_text, revision, created_at, updated_at) VALUES (?, 'thought', ?, 1, ?, ?)`)
      .run('cap_f06_del', `私密念头：${secret}`, now, now);
    sqlite
      .prepare(`INSERT INTO conversations (id, title, status, message_count, revision, created_at, updated_at) VALUES (?, '私密会话', 'active', 1, 1, ?, ?)`)
      .run('conv_f06_del', now, now);
    sqlite
      .prepare(`INSERT INTO conversation_messages (id, conversation_id, seq, role, content, status, created_at, updated_at) VALUES (?, 'conv_f06_del', 1, 'user', ?, 'complete', ?, ?)`)
      .run('cmsg_f06_del', `对话内私密句：${secret}`, now, now);

    // 先触发索引建立，确认两者均在 FTS5 中命中
    const before = runFullTextSearch(secret);
    assert.ok(before.captures.some((c) => c.id === 'cap_f06_del'));
    assert.ok(before.conversations.some((cv) => cv.id === 'conv_f06_del'));

    // 硬删除念头与该条敏感消息（不显式调用 ensureFtsSynced，直接验证触发器原子清理！）
    sqlite.prepare(`DELETE FROM captures WHERE id = 'cap_f06_del'`).run();
    sqlite.prepare(`DELETE FROM conversation_messages WHERE id = 'cmsg_f06_del'`).run();

    const rawFtsRemain = sqlite
      .prepare(`SELECT doc_key FROM search_fts_index WHERE doc_key IN ('capture:cap_f06_del', 'conversation:conv_f06_del')`)
      .all();
    assert.equal(rawFtsRemain.length, 0, 'AFTER DELETE 触发器必须在同一事务内即时彻底清除 FTS5 索引行');

    // 再次全文搜索必须 0 命中，绝不复活
    const after = runFullTextSearch(secret);
    assert.equal(after.totalHits, 0, '硬删除后搜索绝不能复活已删原文');
  }));

test('F07 敏感边界隔离：绝不索引 ai_settings 密文、已删日记来源摘录、已忽略日记或停用记忆', () =>
  withDb(() => {
    const now = Date.now();
    const secretApi = 'AI_SECRET_KEY_TOKEN_NEVER_INDEX_9988';
    const secretDiaryExcerpt = '已删念头私密摘录绝不入检索索引';
    const dismissedText = '被用户忽略的草稿不应被搜到';
    const disabledMemText = '已停用废弃记忆词组不应默认命中';

    sqlite
      .prepare(
        `INSERT OR REPLACE INTO ai_settings (
          id, name, base_url, model_id, api_key_ciphertext, api_key_fingerprint,
          enabled, allow_local, config_version, created_at, updated_at
        ) VALUES ('default', 'secret_cfg', 'https://api.example.com/v1', 'gpt-secret', ?, 'fp_fts_01', 1, 0, 1, ?, ?)`,
      )
      .run(secretApi, now, now);

    sqlite
      .prepare(`INSERT INTO captures (id, kind, raw_text, revision, created_at, updated_at) VALUES (?, 'thought', ?, 1, ?, ?)`)
      .run('cap_f07_src', secretDiaryExcerpt, now, now);
    diaryMod.confirmDailyDiary('2026-12-11', {
      bodyMarkdown: '正常公开日记正文。',
      timezone: 'Asia/Shanghai',
      sources: [{ sourceRef: 'capture:cap_f07_src', epistemicKind: 'fact', excerptSnapshot: secretDiaryExcerpt }],
    });
    sqlite.prepare(`DELETE FROM captures WHERE id = 'cap_f07_src'`).run();

    sqlite
      .prepare(
        `INSERT INTO growth_diaries (
          id, scope_type, period_key, timezone, status, origin, body_markdown, user_reflection,
          revision, lock_version, created_at, updated_at
        ) VALUES ('diary_f07_dismissed', 'daily', '2026-12-12', 'Asia/Shanghai', 'dismissed', 'manual', ?, '', 0, 1, ?, ?)`,
      )
      .run(dismissedText, now, now);

    sqlite
      .prepare(
        `INSERT INTO memories (
          id, kind, title, content, status, scope, verification_status, source_type, source_ref,
          enabled, revision, created_at, updated_at
        ) VALUES ('mem_f07_disabled', 'preference', '旧偏好', ?, 'disabled', 'global', 'user_confirmed', 'user', 'capture:none', 0, 1, ?, ?)`,
      )
      .run(disabledMemText, now, now);

    rebuildFtsIndex();
    assert.equal(runFullTextSearch(secretApi).totalHits, 0);
    assert.equal(runFullTextSearch(secretDiaryExcerpt).totalHits, 0);
    assert.equal(runFullTextSearch(dismissedText).totalHits, 0);
    assert.equal(runFullTextSearch(disabledMemText).totalHits, 0);
  }));

test('F08 FTS5 语法注入与特殊标点免疫：任意奇异查询永不抛 500 语法异常', () =>
  withDb(() => {
    const weirdQueries = [
      'AND OR NOT NEAR',
      '"未闭合引号',
      '*** (a + b) - [c]',
      'C++ ??? !!! @@@',
      "'; DROP TABLE captures; --",
      'title_tokens:secret^10',
      '   ...   ',
    ];
    for (const q of weirdQueries) {
      assert.doesNotThrow(() => {
        const res = runFullTextSearch(q);
        assert.equal(typeof res.totalHits, 'number');
        assert.ok(Array.isArray(res.unified));
      }, `奇异查询不应抛错：${q}`);
    }
    const { matchExpr } = buildFtsMatchQuery('AND OR NOT');
    assert.ok(matchExpr && matchExpr.includes('"and"*'), 'FTS5 保留字必须加双引号安全转义');
  }));

test('F09 增量修改实时同步与全量 rebuildFtsIndex 幂等统计一致', () =>
  withDb(() => {
    const now = Date.now();
    sqlite
      .prepare(`INSERT INTO captures (id, kind, raw_text, revision, created_at, updated_at) VALUES (?, 'thought', ?, 1, ?, ?)`)
      .run('cap_f09_upd', '初版关键字蓝鲸算法', now, now);

    assert.ok(runFullTextSearch('蓝鲸算法').captures.some((c) => c.id === 'cap_f09_upd'));

    // 修订原记录：改为新词并递增 revision 与 updated_at
    sqlite
      .prepare(`UPDATE captures SET raw_text = ?, revision = revision + 1, updated_at = ? WHERE id = 'cap_f09_upd'`)
      .run('修订后关键字白鹤模型', now + 1000);

    assert.equal(runFullTextSearch('蓝鲸算法').captures.some((c) => c.id === 'cap_f09_upd'), false, '旧词修改后不应再命中');
    assert.ok(runFullTextSearch('白鹤模型').captures.some((c) => c.id === 'cap_f09_upd'), '新词应自动增量同步并命中');

    // 二次查询无表改动应零增量写入
    assert.equal(ensureFtsSynced(), 0, '无改动时 ensureFtsSynced 应快速跳过');

    const rebuilt = rebuildFtsIndex();
    const stats = getFtsIndexStats();
    assert.equal(rebuilt.ready, true);
    assert.equal(rebuilt.totalDocs, stats.totalDocs);
    assert.ok(stats.totalDocs >= 10);
  }));

test('F10 千条中英混合记录规模性能验证：稳态 FTS5 检索毫秒级响应', () =>
  withDb(() => {
    const now = Date.now();
    const insertStmt = sqlite.prepare(
      `INSERT INTO captures (id, kind, raw_text, revision, created_at, updated_at) VALUES (?, 'thought', ?, 1, ?, ?)`,
    );
    sqlite.transaction(() => {
      for (let i = 0; i < 1000; i += 1) {
        const marker = i === 777 ? '玄武架构极速定位目标 hyper_speed_needle' : `常规笔记条目编号 ${i} 记录日常工作与观察思考`;
        insertStmt.run(`cap_perf_${i}`, marker, now + i, now + i);
      }
    })();

    // 先完成索引同步
    ensureFtsSynced();

    // 测稳态查询耗时（中英混合多词）
    const res = runFullTextSearch('玄武架构 hyper_speed');
    assert.equal(res.engine, 'fts5');
    assert.deepEqual(res.captures.map((c) => c.id), ['cap_perf_777']);
    assert.ok(res.elapsedMs < 200, `1000 条规模稳态 FTS5 检索应极快（实测 ${res.elapsedMs} ms）`);
  }));
