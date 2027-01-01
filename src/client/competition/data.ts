import { initialAttemptState, type AttemptRow, type CaptureRow, type StandaloneDb } from '../standalone/store';
import type { PersonalMemory } from '../types';

export const TOPIC_ID = 'campus-water';
export const FIRST_CAPTURE = 'campus-question';
export const SECOND_CAPTURE = 'campus-light';
export const FIRST_ATTEMPT = 'campus-test';
export const SECOND_ATTEMPT = 'campus-repeat';
export const EXPERIENCE_ID = 'campus-experience';
export const SAMPLE_TOPIC = '校园河道水质观察';
export const RECORD_KEY = 'shinian.qoder-competition.records.v1';
export const MEMORY_KEY = 'shinian.qoder-competition.memories.v1';
export const MEMORY_ENABLED_KEY = 'shinian.qoder-competition.memory-enabled.v1';

function sampleTime(daysAgo: number) {
  return Date.now() - daysAgo * 86_400_000;
}

export function readLocal<T>(key: string, fallback: T): T {
  try {
    const saved = localStorage.getItem(key);
    return saved === null ? fallback : JSON.parse(saved) as T;
  } catch {
    return fallback;
  }
}

export function seedRecords(): Partial<StandaloneDb> {
  const first = sampleTime(4);
  const latest = sampleTime(1);
  const capture = (id: string, rawText: string, time: number): CaptureRow => ({
    id, rawText, kind: 'thought', revision: 1, createdAt: time, updatedAt: time, archivedAt: null,
  });
  const attempt = (id: string, captureId: string, step: string, resultText: string, time: number): AttemptRow => ({
    id, captureId, step, resultText, state: initialAttemptState('done'), outcome: 'undetermined', sourceUrl: null,
    observedAt: time, revision: 1, createdAt: time, updatedAt: time, origin: 'manual',
    actionDescription: null, estimatedMinutes: null, sourceExperienceId: null,
    sourceReviewId: null, sourceAttemptId: null, sourceAttemptRevision: null,
  });
  return {
    captures: [
      capture(FIRST_CAPTURE, '同一段校园河道，雨前和雨后看起来不一样。怎样让两次观察可比较？', first),
      capture(SECOND_CAPTURE, '光照会影响我对水色的判断。下次先固定观察点、时间和取景方向。', latest),
    ],
    attempts: [
      attempt(FIRST_ATTEMPT, FIRST_CAPTURE, '在东桥记录一次雨后水色', '桥面反光明显，第一次照片与步道旁照片的取景方向不同，暂时无法比较。', first),
      attempt(SECOND_ATTEMPT, SECOND_CAPTURE, '在同一点位复拍，记录天气和时间', '位置信息和天气能补足照片的上下文。光照差异仍然存在，需要下一次同一时段复测。', latest),
    ],
    topics: [{
      id: TOPIC_ID, name: SAMPLE_TOPIC, exploringQuestion: '怎样做一组可以复查的校园河道观察？',
      continueNote: '在东桥用同一机位继续记录，观察现象和判断分开写。', revision: 1,
      createdAt: first, updatedAt: latest, archivedAt: null, nextAttemptId: null, nextAttemptClearedReason: null,
    }],
    topicMembers: [FIRST_CAPTURE, SECOND_CAPTURE].map((captureId) => ({ topicId: TOPIC_ID, captureId, addedAt: latest })),
    links: [{ id: 'campus-link', fromCaptureId: SECOND_CAPTURE, toCaptureId: FIRST_CAPTURE, note: '两条记录探索同一个问题。', revision: 1, createdAt: latest, updatedAt: latest }],
    experiences: [{
      id: EXPERIENCE_ID, title: '先让观察可比较，再解释变化',
      understanding: '复测前固定点位、时段和取景方向，补记天气。有疑问时保留原始现象和解释的区别。',
      conditions: '适用于以目视和照片记录的校园河道观察练习。',
      limitations: '这些记录只能描述观察条件和水色，水质结论需要规范检测。',
      revision: 1, createdAt: latest, updatedAt: latest, archivedAt: null, needsRevision: false, revisionReason: null,
      derivation: {
        by: 'user', modelBasis: null, originKind: 'manual', originQueryId: null,
        originPointIndex: null, originAttemptId: SECOND_ATTEMPT, contextCaptureId: SECOND_CAPTURE, confirmNote: '合成示例中的人工归纳。',
      },
      sources: [FIRST_ATTEMPT, SECOND_ATTEMPT].map((id) => ({ sourceKey: `attempt:${id}`, type: 'attempt', id, addedAt: latest })),
    }],
  };
}

export function seedMemories(): PersonalMemory[] {
  const createdAt = sampleTime(1);
  const shared = {
    scope: 'topic', topicId: TOPIC_ID, validFrom: null, validUntil: null, supersedesId: null,
    revision: 1, createdAt, updatedAt: createdAt,
  } as const;
  return [
    {
      ...shared, id: 'campus-memory-active', kind: 'preference', title: '先做可以复查的小实验',
      content: '我倾向于先固定观察条件，再用一条短记录写清楚现象与局限。',
      status: 'active', verificationStatus: 'user_confirmed', sourceType: 'business_record', enabled: true,
      sourceRef: `capture:${SECOND_CAPTURE}`,
      sources: [{ sourceEntityType: 'capture', sourceEntityId: SECOND_CAPTURE, sourceVersion: 1, sourceExcerpt: '下次先固定观察点、时间和取景方向。', createdAt }],
    },
    {
      ...shared, id: 'campus-memory-candidate', kind: 'goal', title: '同一时段做一次复测',
      content: '下次观察时，尝试在相同点位和时段复拍。先按一次实践验证可行性。',
      status: 'candidate', verificationStatus: 'unverified', sourceType: 'business_record', enabled: false,
      sourceRef: `attempt:${SECOND_ATTEMPT}`,
      sources: [{ sourceEntityType: 'attempt', sourceEntityId: SECOND_ATTEMPT, sourceVersion: 1, sourceExcerpt: '光照差异仍然存在，需要下一次同一时段复测。', createdAt }],
    },
  ];
}
