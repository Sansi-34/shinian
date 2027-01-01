/**
 * 拾念 SHINIAN · 新手体验样本服务（可随时一键加载、可一键彻底清除）
 *
 * 硬约束：
 *  1. 绝不静默向空库写入样本：必须由用户在前端显式触发；
 *  2. 全部样本记录使用固定、隔离的确定 ID（`sample_v1_*`），幂等写入（`INSERT OR IGNORE`）；
 *  3. 成长日记若当天已被用户自己写过，则自动退避到前一天且绝不覆盖用户正文；
 *  4. 长期记忆样本仅以 `status='candidate', enabled=0`（待确认候选）落库，严格遵守不自动激活红线；
 *  5. 一键清除严格按样本 ID 清单精确物理删除，绝不误伤用户自己创建的任何一条真实记录。
 */
import { insertAttempt } from '../db/attemptWrites';
import { z } from 'zod';
import { sqlite } from '../db/db';

export const SAMPLE_SEED_VERSION = 'v1' as const;

export const SAMPLE_IDS = {
  topics: ['sample_v1_topic_focus', 'sample_v1_topic_reading'],
  captures: [
    'sample_v1_cap_1',
    'sample_v1_cap_2',
    'sample_v1_cap_3',
    'sample_v1_cap_exp_1',
  ],
  topicMembers: [
    'sample_v1_tm_1',
    'sample_v1_tm_2',
    'sample_v1_tm_3',
    'sample_v1_tm_4',
  ],
  captureLinks: ['sample_v1_link_1'],
  attempts: ['sample_v1_att_1', 'sample_v1_att_2', 'sample_v1_att_3'],
  experienceNotes: ['sample_v1_cap_exp_1'],
  experienceSources: ['sample_v1_exp_src_1'],
  diaries: ['sample_v1_diary_1'],
  diarySources: ['sample_v1_dsrc_1', 'sample_v1_dsrc_2'],
  diaryRevisions: ['sample_v1_drev_1'],
  memories: ['sample_v1_mem_1'],
  plans: ['sample_v1_plan_1'],
  schedules: ['sample_v1_sched_1'],
} as const;

export const sampleSeedInstallBody = z.strictObject({
  timezone: z.string().trim().min(1).max(64).optional(),
}).optional();

export interface SampleSeedStatus {
  readonly version: typeof SAMPLE_SEED_VERSION;
  readonly installed: boolean;
  readonly counts: {
    readonly topics: number;
    readonly thoughts: number;
    readonly experiences: number;
    readonly attempts: number;
    readonly diaries: number;
    readonly memories: number;
    readonly plans: number;
    readonly schedules: number;
  };
  readonly totalRecords: number;
}

export interface SampleSeedInstallResult {
  readonly alreadyInstalled: boolean;
  readonly insertedCount: number;
  readonly status: SampleSeedStatus;
}

export interface SampleSeedClearResult {
  readonly cleared: true;
  readonly deletedCount: number;
  readonly status: SampleSeedStatus;
}

function tableExists(name: string): boolean {
  return Boolean(
    sqlite.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name),
  );
}

function countByIds(table: string, column: string, ids: readonly string[]): number {
  if (ids.length === 0 || !tableExists(table)) return 0;
  const placeholders = ids.map(() => '?').join(', ');
  const row = sqlite
    .prepare(`SELECT COUNT(*) AS cnt FROM ${table} WHERE ${column} IN (${placeholders})`)
    .get(...ids) as { cnt: number };
  return row?.cnt ?? 0;
}

function deleteByIds(table: string, column: string, ids: readonly string[]): number {
  if (ids.length === 0 || !tableExists(table)) return 0;
  const placeholders = ids.map(() => '?').join(', ');
  const info = sqlite
    .prepare(`DELETE FROM ${table} WHERE ${column} IN (${placeholders})`)
    .run(...ids);
  return info.changes;
}

function dateKeyForOffset(baseMs: number, offsetDays: number, timeZone: string): string {
  const target = new Date(baseMs + offsetDays * 86_400_000);
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(target);
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // 回退本地日期
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${target.getFullYear()}-${pad(target.getMonth() + 1)}-${pad(target.getDate())}`;
}

export function getSampleSeedStatus(): SampleSeedStatus {
  const topics = countByIds('topics', 'id', SAMPLE_IDS.topics);
  const thoughts = countByIds('captures', 'id', SAMPLE_IDS.captures.slice(0, 3));
  const experiences = countByIds('captures', 'id', [SAMPLE_IDS.captures[3]]);
  const attempts = countByIds('attempts', 'id', SAMPLE_IDS.attempts);
  const diaries = countByIds('growth_diaries', 'id', SAMPLE_IDS.diaries);
  const memories = countByIds('memories', 'id', SAMPLE_IDS.memories);
  const plans = countByIds('plans', 'id', SAMPLE_IDS.plans);
  const schedules = countByIds('schedule_blocks', 'id', SAMPLE_IDS.schedules);

  const totalRecords = topics + thoughts + experiences + attempts + diaries + memories + plans + schedules;
  return {
    version: SAMPLE_SEED_VERSION,
    installed: totalRecords > 0,
    counts: { topics, thoughts, experiences, attempts, diaries, memories, plans, schedules },
    totalRecords,
  };
}

/**
 * 幂等写入一套贯穿「念头 → 实践 → 经验 → 主题 → 成长日记 → 计划/日程 → 待确认记忆候选」的体验样本。
 */
export function installSampleSeed(rawTimezone?: string): SampleSeedInstallResult {
  const tz = rawTimezone?.trim() || 'Asia/Shanghai';
  const before = getSampleSeedStatus();
  const now = Date.now();
  const dayAgo = now - 24 * 60 * 60 * 1000;
  const twoDaysAgo = now - 48 * 60 * 60 * 1000;
  const threeHoursAgo = now - 3 * 60 * 60 * 1000;
  const twoHoursLater = now + 2 * 60 * 60 * 1000;

  let insertedCount = 0;

  sqlite.transaction(() => {
    // 1. 两个主题
    const insTopic = sqlite.prepare(
      `INSERT OR IGNORE INTO topics (
        id, title, description, category, exploring_question, continue_note,
        revision, archived_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 1, NULL, ?, ?)`,
    );
    insertedCount += insTopic.run(
      'sample_v1_topic_focus',
      '【示例】深度工作与降低启动阻力',
      '围绕“如何更容易进入专注状态”的个人小实验，保留真实尝试与边界条件。',
      '习惯与专注',
      '什么最小动作能帮我在 5 分钟内绕开刷信息流的惯性？',
      '已完成第一次 25 分钟最小草稿实验，下一步测试晚间 3 行观察复盘。',
      twoDaysAgo,
      threeHoursAgo,
    ).changes;
    insertedCount += insTopic.run(
      'sample_v1_topic_reading',
      '【示例】把读过的书变成可验证实践',
      '探索比“单纯划重点”更能留存理解的阅读拆解方式。',
      '学习方法',
      '每读完一章只提炼 1 个 20 分钟内可验证的小问题，长期留存是否更高？',
      '先拿手头正在看的一本书做一轮对照记录。',
      twoDaysAgo,
      dayAgo,
    ).changes;

    // 2. 三条念头 + 一条沉淀经验实体（captures）
    const insCapture = sqlite.prepare(
      `INSERT OR IGNORE INTO captures (
        id, raw_text, kind, revision, created_at, updated_at
      ) VALUES (?, ?, ?, 1, ?, ?)`,
    );
    insertedCount += insCapture.run(
      'sample_v1_cap_1',
      '【示例念头】每次开始写复杂方案或代码前，总忍不住先刷 15 分钟信息流。也许不是缺自律，而是第一步太重了——试试把第一个 25 分钟明确限定为“只写最丑的最小可运行草稿”，不追求一次写对。',
      'thought',
      twoDaysAgo,
      twoDaysAgo,
    ).changes;
    insertedCount += insCapture.run(
      'sample_v1_cap_2',
      '【示例念头】读完一本厚书常感觉一周后就忘了。与其摘抄几十句金句，不如试试每章只提炼 1 个本周能亲手验证的小实践问题，再把真实结果记下来。',
      'thought',
      dayAgo,
      dayAgo,
    ).changes;
    insertedCount += insCapture.run(
      'sample_v1_cap_3',
      '【示例念头】晚间复盘总坚持不下来，因为一打开空白页就想写长篇总结。改成睡前只写 3 行“今天实际试了什么 + 看到了什么现象”，门槛可能会低很多。',
      'thought',
      threeHoursAgo,
      threeHoursAgo,
    ).changes;
    insertedCount += insCapture.run(
      'sample_v1_cap_exp_1',
      '【示例经验】当面临高启动阻力任务时，把首个 25 分钟目标降级为「只写出能跑/能看的最小草稿，允许写丑」，能明显绕开先刷手机的逃避惯性；一旦进入修改草稿状态，后续推进阻力会大幅下降。',
      'experience',
      dayAgo + 3600_000,
      dayAgo + 3600_000,
    ).changes;

    // 3. 主题成员关联
    const insMember = sqlite.prepare(
      `INSERT OR IGNORE INTO topic_members (id, topic_id, capture_id, member_kind, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    insertedCount += insMember.run('sample_v1_tm_1', 'sample_v1_topic_focus', 'sample_v1_cap_1', 'thought', twoDaysAgo).changes;
    insertedCount += insMember.run('sample_v1_tm_2', 'sample_v1_topic_focus', 'sample_v1_cap_3', 'thought', threeHoursAgo).changes;
    insertedCount += insMember.run('sample_v1_tm_3', 'sample_v1_topic_focus', 'sample_v1_cap_exp_1', 'experience', dayAgo + 3600_000).changes;
    insertedCount += insMember.run('sample_v1_tm_4', 'sample_v1_topic_reading', 'sample_v1_cap_2', 'thought', dayAgo).changes;

    // 4. 手动念头关联（知识大脑可见连线）
    const insLink = sqlite.prepare(
      `INSERT OR IGNORE INTO capture_links (
        id, from_capture_id, to_capture_id, note, revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 1, ?, ?)`,
    );
    insertedCount += insLink.run(
      'sample_v1_link_1',
      'sample_v1_cap_1',
      'sample_v1_cap_3',
      '两者本质一致：把第一步切小、允许不完美，阻力就会下降',
      threeHoursAgo,
      threeHoursAgo,
    ).changes;

    // 5. 三条实践（1 完成成功 / 1 进行中 / 1 完成待观察）
    if (insertAttempt({
      id: 'sample_v1_att_1',
      captureId: 'sample_v1_cap_1',
      step: '【示例实践】计时 25 分钟只写最小可运行草稿，中途关闭聊天与网页',
      state: 'done',
      resultText: '真实观察：前 4 分钟仍有想切窗口的冲动，但因为告诉自己“写丑也没关系”，第 6 分钟进入状态，25 分钟内跑通了第一版骨架，且之后自然续写了 40 分钟。',
      outcome: 'success',
      observedAt: dayAgo,
      createdAt: twoDaysAgo + 3600_000,
      updatedAt: dayAgo,
      actionDescription: '打开编辑器新建草稿文件，写完能跑的最小结构再回头重构。',
      estimatedMinutes: 25,
      topicId: 'sample_v1_topic_focus',
    }, 'if-absent')) insertedCount++;
    if (insertAttempt({
      id: 'sample_v1_att_2',
      captureId: 'sample_v1_cap_3',
      step: '【示例实践】连续 3 晚只用 3 行观察写成长日记，不强制写大道理',
      state: 'in_progress',
      resultText: null,
      outcome: null,
      observedAt: null,
      createdAt: threeHoursAgo,
      updatedAt: threeHoursAgo,
      actionDescription: '每晚在「成长日记」写下 3 行真实发生的动作与感受，观察第 3 天是否还会抗拒。',
      estimatedMinutes: 10,
      topicId: 'sample_v1_topic_focus',
    }, 'if-absent')) insertedCount++;
    if (insertAttempt({
      id: 'sample_v1_att_3',
      captureId: 'sample_v1_cap_2',
      step: '【示例实践】读完一章后合上书，写下 1 个本周可验证的问题',
      state: 'done',
      resultText: '真实观察：提炼问题本身花了 12 分钟，比直接摘抄慢，但第二天回想该章核心逻辑时能直接讲出来；长期效果还需再观察两周。',
      outcome: 'undetermined',
      observedAt: threeHoursAgo,
      createdAt: dayAgo + 7200_000,
      updatedAt: threeHoursAgo,
      actionDescription: '不看目录复述核心主张，并转成 1 个可上手验证的小实验。',
      estimatedMinutes: 20,
      topicId: 'sample_v1_topic_reading',
    }, 'if-absent')) insertedCount++;

    // 6. 经验笔记元信息与来源绑定
    if (tableExists('experience_notes') && tableExists('experience_sources')) {
      insertedCount += sqlite.prepare(
        `INSERT OR IGNORE INTO experience_notes (
          capture_id, title, understanding_origin, origin_kind,
          conditions_text, limitations_text, needs_revision, created_at, updated_at
        ) VALUES (?, ?, 'manual', 'manual', ?, ?, 0, ?, ?)`,
      ).run(
        'sample_v1_cap_exp_1',
        '用“25 分钟最小草稿”绕开启动拖延',
        '适用于思路尚未完全清晰、需要动笔或写代码的开放式任务。',
        '若任务本身依赖外部信息等待或身体极度疲惫，强行计时效果有限，需先休息或拆分前置沟通。',
        dayAgo + 3600_000,
        dayAgo + 3600_000,
      ).changes;

      insertedCount += sqlite.prepare(
        `INSERT OR IGNORE INTO experience_sources (
          id, experience_id, source_key, source_type, source_id, source_capture_id,
          source_title, source_text, source_result_text, outcome, state, observed_at,
          source_revision, source_kind, deleted, created_at, updated_at
        ) VALUES (?, ?, ?, 'attempt', ?, ?, ?, ?, ?, 'success', 'done', ?, 1, 'attempt', 0, ?, ?)`,
      ).run(
        'sample_v1_exp_src_1',
        'sample_v1_cap_exp_1',
        'attempt:sample_v1_att_1',
        'sample_v1_att_1',
        'sample_v1_cap_1',
        '【示例实践】计时 25 分钟只写最小可运行草稿，中途关闭聊天与网页',
        '每次开始写复杂方案或代码前，总忍不住先刷 15 分钟信息流。',
        '25 分钟内跑通了第一版骨架，且之后自然续写了 40 分钟。',
        dayAgo,
        dayAgo + 3600_000,
        dayAgo + 3600_000,
      ).changes;
    }

    // 7. 成长日记（智能避开用户已有日记日期，绝不覆盖用户真实日记）
    if (tableExists('growth_diaries')) {
      const existingSampleDiary = sqlite
        .prepare(`SELECT id FROM growth_diaries WHERE id = ?`)
        .get('sample_v1_diary_1');
      if (!existingSampleDiary) {
        let chosenDateKey: string | null = null;
        for (let offset = 0; offset >= -7; offset -= 1) {
          const candidate = dateKeyForOffset(now, offset, tz);
          const occupied = sqlite
            .prepare(`SELECT id FROM growth_diaries WHERE scope_type = 'daily' AND period_key = ? AND topic_id IS NULL`)
            .get(candidate);
          if (!occupied) {
            chosenDateKey = candidate;
            break;
          }
        }
        if (chosenDateKey !== null) {
          const diaryBody = [
            '### 今日真实记录（体验样本）',
            '',
            '- 完成了「25 分钟最小草稿」实验：把目标从“一次写对”降级为“先跑通最丑骨架”，第 6 分钟自然进入专注。',
            '- 把这次有效观察沉淀成了一条带适用条件与边界限制的经验笔记，方便以后再卡壳时直接复用。',
            '- 准备用接下来的 3 个晚上测试“只写 3 行观察”的轻量化复盘节奏。',
          ].join('\n');
          const reflection = '原来很多时候不是懒，而是给自己设的第一步门槛太高了。把动作切小、如实记下现象，比写空泛计划更有力量。';
          insertedCount += sqlite.prepare(
            `INSERT OR IGNORE INTO growth_diaries (
              id, scope_type, period_key, timezone, topic_id, status, origin,
              body_markdown, user_reflection, has_stale_sources, revision, lock_version,
              confirmed_at, created_at, updated_at
            ) VALUES (?, 'daily', ?, ?, NULL, 'user_confirmed', 'manual', ?, ?, 0, 1, 1, ?, ?, ?)`,
          ).run('sample_v1_diary_1', chosenDateKey, tz, diaryBody, reflection, threeHoursAgo, threeHoursAgo, threeHoursAgo).changes;

          sqlite.prepare(
            `INSERT OR IGNORE INTO growth_diary_sources (
              id, diary_id, source_ref, source_revision, epistemic_kind,
              excerpt_snapshot, title_snapshot, href_snapshot, source_status,
              created_at, updated_at
            ) VALUES (?, ?, ?, 1, 'fact', ?, ?, ?, 'active', ?, ?)`,
          ).run(
            'sample_v1_dsrc_1',
            'sample_v1_diary_1',
            'attempt:sample_v1_att_1',
            '25 分钟内跑通了第一版骨架，且之后自然续写了 40 分钟。',
            '【示例实践】计时 25 分钟只写最小可运行草稿',
            '/attempt/sample_v1_att_1',
            threeHoursAgo,
            threeHoursAgo,
          );
          sqlite.prepare(
            `INSERT OR IGNORE INTO growth_diary_sources (
              id, diary_id, source_ref, source_revision, epistemic_kind,
              excerpt_snapshot, title_snapshot, href_snapshot, source_status,
              created_at, updated_at
            ) VALUES (?, ?, ?, 1, 'fact', ?, ?, ?, 'active', ?, ?)`,
          ).run(
            'sample_v1_dsrc_2',
            'sample_v1_diary_1',
            'experience:sample_v1_cap_exp_1',
            '当面临高启动阻力任务时，把首个 25 分钟目标降级为只写最小草稿。',
            '用“25 分钟最小草稿”绕开启动拖延',
            '/experience/sample_v1_cap_exp_1',
            threeHoursAgo,
            threeHoursAgo,
          );
          const sampleRevisionSources = [
            {
              sourceRef: 'attempt:sample_v1_att_1',
              sourceRevision: 1,
              epistemicKind: 'fact',
              excerptSnapshot: '25 分钟内跑通了第一版骨架，且之后自然续写了 40 分钟。',
              sourceStatus: 'active',
              title: '【示例实践】计时 25 分钟只写最小可运行草稿',
              href: '/attempt/sample_v1_att_1',
              currentRevision: 1,
            },
            {
              sourceRef: 'experience:sample_v1_cap_exp_1',
              sourceRevision: 1,
              epistemicKind: 'fact',
              excerptSnapshot: '当面临高启动阻力任务时，把首个 25 分钟目标降级为只写最小草稿。',
              sourceStatus: 'active',
              title: '用“25 分钟最小草稿”绕开启动拖延',
              href: '/experience/sample_v1_cap_exp_1',
              currentRevision: 1,
            },
          ];
          sqlite.prepare(
            `INSERT OR IGNORE INTO growth_diary_revisions (
              id, diary_id, revision, origin, body_markdown, user_reflection,
              sources_json, note, confirmed_at
            ) VALUES (?, ?, 1, 'manual', ?, ?, ?, ?, ?)`,
          ).run(
            'sample_v1_drev_1',
            'sample_v1_diary_1',
            diaryBody,
            reflection,
            JSON.stringify(sampleRevisionSources),
            '体验样本初始确认版本',
            threeHoursAgo,
          );
        }
      }
    }

    // 8. 一条待确认长期记忆候选（严格遵守：不自动激活，由用户去记忆中心决定确认或拒绝）
    if (tableExists('memories')) {
      insertedCount += sqlite.prepare(
        `INSERT OR IGNORE INTO memories (
          id, kind, title, content, status, scope, topic_id, verification_status,
          source_type, source_ref, enabled, revision, created_at, updated_at
        ) VALUES (?, 'preference', ?, ?, 'candidate', 'topic', ?, 'unverified', 'ai_extracted', ?, 0, 1, ?, ?)`,
      ).run(
        'sample_v1_mem_1',
        '【示例候选】面对复杂任务更适合“最小草稿”启动法',
        '当任务启动阻力较高时，先设定 25 分钟“允许写丑的最小草稿”往往比直接追求完整结构更容易进入状态。（体验样本候选：可在长期记忆页点击确认生效或直接拒绝）',
        'sample_v1_topic_focus',
        'attempt:sample_v1_att_1',
        threeHoursAgo,
        threeHoursAgo,
      ).changes;
    }

    // 9. 一条正式计划（结构严格匹配 planService.planContent）
    if (tableExists('plans') && tableExists('plan_versions')) {
      const planChanges = sqlite.prepare(
        `INSERT OR IGNORE INTO plans (id, topic_id, revision, status, created_at, updated_at)
         VALUES (?, ?, 1, 'active', ?, ?)`,
      ).run('sample_v1_plan_1', 'sample_v1_topic_focus', dayAgo, threeHoursAgo).changes;
      insertedCount += planChanges;
      if (planChanges > 0) {
        const planJson = JSON.stringify({
          title: '【示例计划】建立低阻力的日常深度工作节奏',
          goal: '通过一周 3 次小实验，找到最适合自己的启动动作与轻量化复盘方式。',
          analysis: '核心瓶颈在启动前 5 分钟的心理摩擦，而非执行能力本身。',
          steps: [
            {
              id: 'sample_step_1',
              title: '跑一次 25 分钟最小草稿实验并记录真实观察',
              description: '已通过实践 sample_v1_att_1 完成并沉淀为经验笔记。',
              estimatedMinutes: 25,
            },
            {
              id: 'sample_step_2',
              title: '连续 3 晚用 3 行观察写成长日记',
              description: '观察降低字数预期后是否更容易持续记录。',
              estimatedMinutes: 10,
              dependsOn: ['sample_step_1'],
            },
            {
              id: 'sample_step_3',
              title: '周末做一次阶段回顾，提炼可复用的个人启动清单',
              estimatedMinutes: 20,
              dependsOn: ['sample_step_2'],
              optional: true,
            },
          ],
          rationale: '小步实验 + 如实观察 + 经验沉淀，每一步都可随时修改或放弃。',
        });
        sqlite.prepare(
          `INSERT OR IGNORE INTO plan_versions (plan_id, revision, content_json, status, topic_id, created_at)
           VALUES (?, 1, ?, 'active', ?, ?)`,
        ).run('sample_v1_plan_1', planJson, 'sample_v1_topic_focus', dayAgo);
      }
    }

    // 10. 一条日程块（绑定进行中的示例实践）
    if (tableExists('schedule_blocks')) {
      insertedCount += sqlite.prepare(
        `INSERT OR IGNORE INTO schedule_blocks (
          id, attempt_id, title, description, category, all_day, source,
          topic_id, plan_id, plan_step_id, protected, starts_at, ends_at,
          timezone, note, status, revision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'practice', 0, 'manual', ?, ?, 'sample_step_2', 0, ?, ?, ?, ?, 'active', 1, ?, ?)`,
      ).run(
        'sample_v1_sched_1',
        'sample_v1_att_2',
        '【示例日程】晚间 10 分钟写 3 行成长观察',
        '体验把正在进行的实践安排到具体时间块里，支持随时改期或取消。',
        'sample_v1_topic_focus',
        'sample_v1_plan_1',
        twoHoursLater,
        twoHoursLater + 30 * 60 * 1000,
        tz,
        '体验样本日程，可一键清除',
        threeHoursAgo,
        threeHoursAgo,
      ).changes;
    }
  })();

  const status = getSampleSeedStatus();
  return {
    alreadyInstalled: before.installed && insertedCount === 0,
    insertedCount,
    status,
  };
}

/**
 * 精确物理清除所有体验样本记录，绝不触碰用户自己创建的任何一条真实记录。
 */
export function clearSampleSeed(): SampleSeedClearResult {
  let deletedCount = 0;

  sqlite.transaction(() => {
    deletedCount += deleteByIds('schedule_blocks', 'id', SAMPLE_IDS.schedules);
    deletedCount += deleteByIds('plan_versions', 'plan_id', SAMPLE_IDS.plans);
    deletedCount += deleteByIds('plans', 'id', SAMPLE_IDS.plans);
    deletedCount += deleteByIds('memories', 'id', SAMPLE_IDS.memories);
    deletedCount += deleteByIds('growth_diary_revisions', 'diary_id', SAMPLE_IDS.diaries);
    deletedCount += deleteByIds('growth_diary_sources', 'diary_id', SAMPLE_IDS.diaries);
    deletedCount += deleteByIds('growth_diaries', 'id', SAMPLE_IDS.diaries);
    deletedCount += deleteByIds('experience_sources', 'experience_id', SAMPLE_IDS.experienceNotes);
    deletedCount += deleteByIds('experience_notes', 'capture_id', SAMPLE_IDS.experienceNotes);
    deletedCount += deleteByIds('capture_links', 'id', SAMPLE_IDS.captureLinks);
    deletedCount += deleteByIds('topic_members', 'id', SAMPLE_IDS.topicMembers);
    deletedCount += deleteByIds('attempts', 'id', SAMPLE_IDS.attempts);
    deletedCount += deleteByIds('captures', 'id', SAMPLE_IDS.captures);
    deletedCount += deleteByIds('topics', 'id', SAMPLE_IDS.topics);
  })();

  return {
    cleared: true,
    deletedCount,
    status: getSampleSeedStatus(),
  };
}
