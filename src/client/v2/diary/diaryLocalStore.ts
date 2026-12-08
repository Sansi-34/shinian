/**
 * src/client/v2/diary/diaryLocalStore.ts
 * 每日成长日记正文、用户反思、不可变修订历史与来源删除清洗管理。
 *
 * 诚实架构边界说明：
 *  - 当前后端尚未新增独立 `growth_diaries` / `growth_diary_revisions` 表与 `/api/diaries` 接口；
 *  - 本模块按工作空间 `vaultId` 严格隔离保存在本机存储，用于承载手写正文、反思与历史修订；
 *  - 每次读取均使用后端实时实体索引执行「来源变动检测」与「删除来源 AI 派生摘录清洗」，
 *    确保原始记录一旦删除，任何已失效的 AI 派生摘录立即置空且永不再显示。
 */
import type {
  DailyAiDraft,
  DailyDiaryRecord,
  DailyDiaryRevisionSnapshot,
  GrowthDiarySourceRef,
  LiveSourceIndexEntry,
} from './contracts';

const STORE_PREFIX = 'shinian.growth-diary.entries.v1:';
const MIGRATED_PREFIX = 'shinian.growth-diary.migrated.v1:';
const MAX_DAYS_STORED = 365;

function storageKey(vaultId: string | null | undefined): string {
  const safe = (vaultId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
  return `${STORE_PREFIX}${safe}`;
}

function migratedKey(vaultId: string | null | undefined): string {
  const safe = (vaultId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
  return `${MIGRATED_PREFIX}${safe}`;
}

export function isLegacyDiariesMigrated(vaultId: string | null | undefined): boolean {
  try {
    return localStorage.getItem(migratedKey(vaultId)) === '1';
  } catch {
    return false;
  }
}

export function markLegacyDiariesMigrated(vaultId: string | null | undefined): void {
  try {
    localStorage.setItem(migratedKey(vaultId), '1');
  } catch {
    /* ignore */
  }
}

export function clearLegacyLocalDiaries(vaultId: string | null | undefined): void {
  try {
    localStorage.removeItem(storageKey(vaultId));
  } catch {
    /* ignore */
  }
}

export function loadDiaryMap(vaultId: string | null | undefined): Record<string, DailyDiaryRecord> {
  try {
    const raw = localStorage.getItem(storageKey(vaultId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, DailyDiaryRecord>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function saveDiaryMap(
  vaultId: string | null | undefined,
  map: Record<string, DailyDiaryRecord>
): void {
  try {
    const keys = Object.keys(map);
    if (keys.length > MAX_DAYS_STORED) {
      keys
        .sort((a, b) => (map[a]?.updatedAt ?? 0) - (map[b]?.updatedAt ?? 0))
        .slice(0, keys.length - MAX_DAYS_STORED)
        .forEach((k) => {
          delete map[k];
        });
    }
    localStorage.setItem(storageKey(vaultId), JSON.stringify(map));
  } catch {
    /* localStorage 受限时静默降级 */
  }
}

export function upsertDailyDiary(
  vaultId: string | null | undefined,
  record: DailyDiaryRecord
): Record<string, DailyDiaryRecord> {
  const map = loadDiaryMap(vaultId);
  const next = { ...map, [record.dateKey]: record };
  saveDiaryMap(vaultId, next);
  return next;
}

export function removeDailyDiary(
  vaultId: string | null | undefined,
  dateKey: string
): Record<string, DailyDiaryRecord> {
  const map = loadDiaryMap(vaultId);
  if (!(dateKey in map)) return map;
  const next = { ...map };
  delete next[dateKey];
  saveDiaryMap(vaultId, next);
  return next;
}

/**
 * 核对单条来源引用相对于当前真实后端实体的最新状态：
 *  - 若源记录已从后端删除：立刻标记 `deleted` 并将 `excerptSnapshot` 清洗置空（防隐私复活）；
 *  - 若源记录 `revision` 递增：标记 `updated` 并附带 `currentRevision`，不静默篡改用户历史正文。
 */
export function reconcileSourceRef(
  ref: GrowthDiarySourceRef,
  liveIndex: Map<string, LiveSourceIndexEntry>,
  indexReady: boolean
): GrowthDiarySourceRef {
  // 后端数据未加载完成时不做误判删除
  if (!indexReady) return ref;

  const live = liveIndex.get(ref.sourceRef);
  if (!live) {
    return {
      ...ref,
      sourceStatus: 'deleted',
      // 铁律：来源已删除时必须清洗摘录，严禁残留已删记录文本
      excerptSnapshot: null,
      currentRevision: null,
    };
  }

  const changed =
    ref.sourceRevision !== null &&
    live.revision !== null &&
    live.revision !== ref.sourceRevision;

  return {
    ...ref,
    title: live.title || ref.title,
    href: live.href ?? ref.href ?? null,
    currentRevision: live.revision,
    sourceStatus: changed ? 'updated' : 'active',
  };
}

/**
 * 对单篇日记（含 AI 草稿与所有历史修订快照）执行完整的来源状态核验与删除清洗。
 * 若发生清洗变更，返回 `changed = true` 以便立即回写覆盖本地缓存，彻底消除已删 AI 摘录。
 */
export function reconcileDailyDiaryRecord(
  record: DailyDiaryRecord,
  liveIndex: Map<string, LiveSourceIndexEntry>,
  indexReady: boolean
): { record: DailyDiaryRecord; scrubbed: boolean } {
  if (!indexReady) return { record, scrubbed: false };

  let scrubbed = false;

  const nextSources = record.sources.map((src) => {
    const updated = reconcileSourceRef(src, liveIndex, indexReady);
    if (
      updated.sourceStatus !== src.sourceStatus ||
      updated.excerptSnapshot !== src.excerptSnapshot
    ) {
      scrubbed = true;
    }
    return updated;
  });

  // 清洗历史修订快照中的来源摘录（保证任何历史版本里都不再展示已删来源摘录）
  const nextRevisions: DailyDiaryRevisionSnapshot[] = record.revisions.map((rev) => ({
    ...rev,
    sources: rev.sources.map((src) => {
      const updated = reconcileSourceRef(src, liveIndex, indexReady);
      if (
        updated.sourceStatus !== src.sourceStatus ||
        updated.excerptSnapshot !== src.excerptSnapshot
      ) {
        scrubbed = true;
      }
      return updated;
    }),
  }));

  // 铁律：若 AI 草稿引用的任一原始来源被删除，必须立即失效并清除所有 AI 派生摘录正文
  let nextAiDraft: DailyAiDraft | null = record.aiDraft;
  if (record.aiDraft) {
    const draftSources = record.aiDraft.sourceRefs.map((src) =>
      reconcileSourceRef(src, liveIndex, indexReady)
    );
    const hasDeletedDraftSource = draftSources.some((s) => s.sourceStatus === 'deleted');
    if (hasDeletedDraftSource && !record.aiDraft.invalidated) {
      scrubbed = true;
      nextAiDraft = {
        ...record.aiDraft,
        sourceRefs: draftSources,
        summaryText: '',
        bullets: [],
        uncertainties: [],
        invalidated: true,
        invalidReason: '所依据的部分原始记录已被删除，为防止已删内容通过派生文本残留，AI 草稿摘录已自动撤下并清空。',
      };
    } else if (hasDeletedDraftSource && (record.aiDraft.summaryText || record.aiDraft.bullets.length > 0)) {
      scrubbed = true;
      nextAiDraft = {
        ...record.aiDraft,
        sourceRefs: draftSources,
        summaryText: '',
        bullets: [],
        uncertainties: [],
        invalidated: true,
        invalidReason:
          record.aiDraft.invalidReason ||
          '所依据的原始记录已被删除，已失效的 AI 派生摘录已清空。',
      };
    } else {
      const draftSourceChanged = draftSources.some(
        (s, idx) =>
          s.sourceStatus !== record.aiDraft!.sourceRefs[idx]?.sourceStatus ||
          s.excerptSnapshot !== record.aiDraft!.sourceRefs[idx]?.excerptSnapshot
      );
      if (draftSourceChanged) {
        scrubbed = true;
        nextAiDraft = {
          ...record.aiDraft,
          sourceRefs: draftSources,
        };
      }
    }
  }

  // 若正文仍为未经用户编辑的纯 AI 草稿且关联源已删，一并清空纯 AI 派生正文
  let nextBody = record.bodyMarkdown;
  if (
    record.origin === 'ai_draft' &&
    record.status === 'draft_generated' &&
    nextSources.some((s) => s.sourceStatus === 'deleted') &&
    nextBody.trim().length > 0
  ) {
    scrubbed = true;
    nextBody = '';
  }

  if (!scrubbed) return { record, scrubbed: false };

  return {
    record: {
      ...record,
      bodyMarkdown: nextBody,
      sources: nextSources,
      revisions: nextRevisions,
      aiDraft: nextAiDraft,
    },
    scrubbed: true,
  };
}

/** 创建一条新的手写或 AI 辅助日记记录，并在用户确认时写入不可变修订快照 */
export function buildConfirmedRevision(
  existing: DailyDiaryRecord | null,
  input: {
    dateKey: string;
    timezone: string;
    bodyMarkdown: string;
    userReflection: string;
    origin: 'manual' | 'ai_assisted_edited';
    sources: GrowthDiarySourceRef[];
    aiDraft: DailyAiDraft | null;
    note?: string | null;
    syncedCaptureId?: string | null;
  }
): DailyDiaryRecord {
  const now = Date.now();
  const nextRevision = (existing?.revision ?? 0) + 1;
  const snapshot: DailyDiaryRevisionSnapshot = {
    revision: nextRevision,
    confirmedAt: now,
    origin: input.origin,
    bodyMarkdown: input.bodyMarkdown,
    userReflection: input.userReflection,
    sources: input.sources,
    note: input.note?.trim() || null,
  };

  return {
    id: existing?.id ?? `diary-${input.dateKey}-${now.toString(36)}`,
    dateKey: input.dateKey,
    timezone: input.timezone,
    status: 'user_confirmed',
    origin: input.origin,
    bodyMarkdown: input.bodyMarkdown,
    userReflection: input.userReflection,
    sources: input.sources,
    aiDraft: input.aiDraft,
    revision: nextRevision,
    revisions: [snapshot, ...(existing?.revisions ?? [])],
    confirmedAt: now,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    syncedCaptureId: input.syncedCaptureId ?? existing?.syncedCaptureId ?? null,
  };
}
