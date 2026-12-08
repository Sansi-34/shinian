/**
 * 记忆写入守卫与过期清理（DESKTOP-003B §04）。
 *
 * 两条职责，都很窄：
 *  1. **敏感推断守卫**：不得把从普通聊天里「推断出来」的敏感身份、心理状态、人格结论
 *     写进正式记忆。用户自己明确说过的不在此列（那是他自己的数据），但会打上敏感标记，
 *     让界面能如实提示「这条属于敏感信息，建议你确认是否要长期保存」。
 *  2. **过期落库**：`valid_until` 到期后把状态真正写成 expired（而不是只在读取时假装），
 *     这样生命周期有真实轨迹可查，也避免"看起来还是 active"的错觉。
 */
import { sqlite } from '../db/db';

export type SensitiveCategory =
  | 'identity'
  | 'contact'
  | 'mental_health'
  | 'health'
  | 'personality'
  | 'relationship'
  | 'belief';

type Rule = { category: SensitiveCategory; pattern: RegExp; label: string };

/**
 * 只匹配「明确指向敏感类目」的词，不做价值判断。
 * 刻意保守：宁可漏判让其进入候选由用户判断，也不要把普通表达误杀。
 */
const RULES: Rule[] = [
  { category: 'identity', label: '身份证件/证件号', pattern: /(身份证|护照号|护照编号|社保号|银行卡号|工号|学号)/ },
  { category: 'contact', label: '联系方式/住址', pattern: /(家庭住址|住址|门牌|手机号|电话号码|微信号|邮箱地址)/ },
  { category: 'mental_health', label: '心理状态/精神健康', pattern: /(抑郁|焦虑症|双相|躁郁|精神疾病|心理疾病|心理问题|自杀|自残|创伤后)/ },
  { category: 'health', label: '健康/医疗信息', pattern: /(确诊|诊断|病历|服药|手术|体检报告|慢性病|病史)/ },
  { category: 'personality', label: '人格结论', pattern: /(人格障碍|性格缺陷|人格类型|你是.{0,6}型人格|自卑型|自恋型|偏执型|边缘型)/ },
  { category: 'relationship', label: '亲密关系/家庭纠纷', pattern: /(离婚|出轨|家暴|家庭矛盾|亲子冲突)/ },
  { category: 'belief', label: '信仰/政治立场', pattern: /(宗教信仰|政治立场|党派|信教)/ },
];

export type SensitivityReport = {
  sensitive: boolean;
  categories: SensitiveCategory[];
  labels: string[];
};

export function classifySensitivity(text: string): SensitivityReport {
  const categories: SensitiveCategory[] = [];
  const labels: string[] = [];
  for (const rule of RULES) {
    if (!rule.pattern.test(text)) continue;
    if (!categories.includes(rule.category)) categories.push(rule.category);
    labels.push(rule.label);
  }
  return { sensitive: categories.length > 0, categories, labels };
}

export type MemoryWriteReview = {
  allowed: boolean;
  /** 拒绝码：敏感推断一律 400，不静默丢弃。 */
  code: 'memory_sensitive_inference_blocked' | null;
  reason: string | null;
  sensitivity: SensitivityReport;
};

/**
 * 写入前审查。
 *
 * @param sourceType user=用户自己录入（明确表达）；ai_extracted=AI 从记录/聊天里推断。
 * @param userStated 候选是否来自用户本轮明确自述（只影响敏感类目的放行，不影响其他规则）。
 */
export function reviewMemoryWrite(input: {
  content: string;
  title?: string | null;
  sourceType: 'user' | 'ai_extracted' | 'business_record';
  userStated?: boolean;
}): MemoryWriteReview {
  const sensitivity = classifySensitivity(`${input.title ?? ''} ${input.content}`);
  if (!sensitivity.sensitive) {
    return { allowed: true, code: null, reason: null, sensitivity };
  }
  // 用户自己明确说过：允许保存，但敏感标记会随记忆一起返回，由界面提示。
  if (input.sourceType === 'user' || input.userStated === true) {
    return { allowed: true, code: null, reason: null, sensitivity };
  }
  return {
    allowed: false,
    code: 'memory_sensitive_inference_blocked',
    reason: `这条内容涉及${sensitivity.labels.join('、')}。它只能由你本人明确说明后保存，`
      + '不能由 AI 从普通聊天里推断并写入正式记忆。',
    sensitivity,
  };
}

/**
 * 把到期的记忆真正落成 expired（幂等）。
 * 返回本次落库的条数，便于接口如实回报「本轮过期了几条」。
 */
export function sweepExpiredMemories(now = Date.now()): number {
  const result = sqlite.prepare(`UPDATE memories
    SET status = 'expired', enabled = 0, revision = revision + 1, updated_at = ?
    WHERE status IN ('active', 'candidate')
      AND valid_until IS NOT NULL
      AND valid_until <= ?`).run(now, now);
  return Number(result.changes ?? 0);
}
