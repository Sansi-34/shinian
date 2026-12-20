/**
 * SHINIAN-ARCH-001B · B1：成长日记的「自然业务键冲突」保全。
 *
 * 为什么单独成一个模块：
 *  - 冲突保全有明确职责（识别同日不同 id、保全双方、登记冲突、幂等重试），
 *    与同步引擎的「表级 UPSERT/游标」是两件事；
 *  - 放在 syncEngineService（已 1,300+ 行）里会让上帝文件继续膨胀，
 *    违反 ARCH-001A 的棘轮约束（AC-05a 会真实拦住）。
 *
 * 依赖边界：使用数据库、日记投影与同步策略，不反向依赖同步引擎，
 * 因此不引入任何循环依赖。
 */

import { createHash } from 'node:crypto';
import { sqlite } from '../db/db';
import { VISIBLE_DIARY_BODY } from '../db/diaryProjection';
import { isGeneratedDiary } from '../core/syncEchoPolicy';

/** 同日同范围同主题、但 id 不同的那条日记（自然业务键冲突的对手方）。 */
export type SameDayDiary = {
  id: string;
  lock_version: number;
  status: string;
  body_markdown: string;
  user_reflection: string;
};

export function findSameDayDiary(data: Record<string, unknown>): SameDayDiary | null {
  const scope = typeof data.scope_type === 'string' ? data.scope_type : '';
  const period = typeof data.period_key === 'string' ? data.period_key : '';
  if (!scope || !period) return null;
  const topic = data.topic_id === null || data.topic_id === undefined ? null : String(data.topic_id);
  const row = sqlite
    .prepare(
      `SELECT id, lock_version, status, ${VISIBLE_DIARY_BODY} AS body_markdown, user_reflection
         FROM growth_diaries
        WHERE scope_type = ? AND period_key = ? AND COALESCE(topic_id, '') = COALESCE(?, '')
        LIMIT 1`,
    )
    .get(scope, period, topic) as SameDayDiary | undefined;
  return row ?? null;
}

/**
 * 保全日记自然业务键冲突：本机那条原样不动，远端那条另存为冲突副本并登记 sync_conflicts。
 *
 * 幂等：副本 id 与冲突 id 都由「实体 + 业务键 + 双方版本」确定性派生，
 * 因此重复推送 / 断线重试只会命中同一条记录，不会越积越多。
 */
export function preserveDiaryBusinessKeyConflict(
  incoming: Record<string, unknown>,
  existing: SameDayDiary,
): { conflictId: string; copyId: string | null; created: boolean } {
  const seed = createHash('sha256')
    .update([
      String(incoming.id ?? ''),
      String(incoming.scope_type ?? ''),
      String(incoming.period_key ?? ''),
      String(incoming.topic_id ?? ''),
      existing.id,
      String(incoming.lock_version ?? 1),
    ].join('|'))
    .digest('hex');
  const conflictId = `cnf_${seed.slice(0, 18)}`;
  const generated = isGeneratedDiary(incoming);
  const incomingReflection = String(incoming.user_reflection ?? '').trim();
  const copyId = generated && !incomingReflection ? null : `cap-diary-conflict-${seed.slice(0, 16)}`;

  const already = sqlite.prepare('SELECT id FROM sync_conflicts WHERE id = ?').get(conflictId) as
    { id: string } | undefined;
  if (already) return { conflictId, copyId, created: false };

  const now = Date.now();
  const periodKey = String(incoming.period_key ?? '');
  const incomingBody = generated ? '' : String(incoming.body_markdown ?? '').trim();
  const incomingStatus = String(incoming.status ?? '');
  const incomingOrigin = String(incoming.origin ?? '');
  const incomingRevision = Number(incoming.lock_version ?? incoming.revision ?? 1) || 1;

  const body =
    `# [同步冲突副本] 成长日记 ${periodKey}\n\n`
    + `> 说明：另一台设备为同一天（${periodKey}）独立创建了另一条日记（id=${String(incoming.id ?? '')}，`
    + `v${incomingRevision}），与本机已有日记（id=${existing.id}，v${existing.lock_version}）业务键相同但 id 不同。\n`
    + '> 系统**没有**删除任何一方：本机原日记完整保留，云端那条已完整另存于此（含个人反思）。\n'
    + '> 请在成长日记页确认保留哪一版，或把需要的内容合并过去。\n\n'
    + `- 远端状态：${incomingStatus || '未知'}　远端来源：${incomingOrigin || '未知'}\n\n`
    + '---\n\n'
    + (incomingBody || '（远端日记正文为空）')
    + (incomingReflection ? `\n\n## 远端个人反思\n\n${incomingReflection}` : '');

  if (copyId) sqlite
    .prepare(
      `INSERT INTO captures (id, raw_text, kind, revision, archived_at, created_at, updated_at)
       VALUES (?, ?, 'thought', 1, NULL, ?, ?)`,
    )
    .run(copyId, body, now, now);

  sqlite
    .prepare(
      `INSERT INTO sync_conflicts
         (id, entity_type, entity_id, conflict_copy_id, local_revision, remote_revision, summary, resolved, created_at)
       VALUES (?, 'diary', ?, ?, ?, ?, ?, 0, ?)`,
    )
    .run(
      conflictId,
      String(incoming.id ?? ''),
      copyId,
      existing.lock_version,
      incomingRevision,
      `成长日记 ${periodKey}：两台设备同日独立创建（本机 ${existing.id} / 远端 ${String(incoming.id ?? '')}），`
        + (copyId ? `双方均完整保留，远端版已另存为 ${copyId}` : '本机版保留，未复制未确认的 AI 草稿'),
      now,
    );

  return { conflictId, copyId, created: true };
}

/**
 * 只登记冲突、不产生副本（推送方视角）。
 *
 * 场景：本机推送的日记因「同日不同 id」被云端拒绝。本机那条是完好的，
 * 不需要再复制一份，但必须让用户知道「这条没同步上去」。
 */
export function recordConflictOnly(params: {
  entityType: string;
  entityId: string;
  localRevision: number;
  remoteRevision: number;
  reason: string;
}): void {
  const seed = createHash('sha256')
    .update(['push', params.entityType, params.entityId, params.localRevision, params.remoteRevision].join('|'))
    .digest('hex')
    .slice(0, 18);
  const id = `cnf_${seed}`;
  const exists = sqlite.prepare('SELECT id FROM sync_conflicts WHERE id = ?').get(id) as { id: string } | undefined;
  if (exists) return;
  sqlite
    .prepare(
      `INSERT INTO sync_conflicts
         (id, entity_type, entity_id, conflict_copy_id, local_revision, remote_revision, summary, resolved, created_at)
       VALUES (?, ?, ?, NULL, ?, ?, ?, 0, ?)`,
    )
    .run(
      id,
      params.entityType,
      params.entityId,
      params.localRevision,
      params.remoteRevision,
      params.reason.slice(0, 300),
      Date.now(),
    );
}
