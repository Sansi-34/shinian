/**
 * 拾念 · AI 文本与容错 JSON 提取基座工具（零外部依赖）
 *
 * 负责剥离思考模型 `<think>...</think>` 推理标签，以及对带注释、代码围栏、
 * 外围杂文、字符串内裸换行、尾逗号的非标准 JSON 进行安全提取与解析。
 */

/**
 * 流式与最终结果共用一套可见性规则。思考块可以嵌套，缺少结束标签时丢弃余下内容。
 * 正文为空也不把思考内容送回调用方，避免从中解析出看似有效的计划或来源。
 */
function visibleModelText(raw: string, streaming: boolean): string {
  if (!raw.includes('<')) return streaming ? raw.trimStart() : raw.trim();
  const tags = /<(\/?)think(?=[\s/>]|$)/gi;
  const visible: string[] = [];
  let depth = 0;
  let cursor = 0;
  for (let match = tags.exec(raw); match; match = tags.exec(raw)) {
    if (depth === 0) visible.push(raw.slice(cursor, match.index));
    // 引号中的 > 属于标签属性，不结束当前标签。
    let quote = '';
    let end = tags.lastIndex;
    for (; end < raw.length; end += 1) {
      const ch = raw[end]!;
      if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '>') break;
    }
    if (end === raw.length) {
      cursor = end;
      break;
    }
    const tail = raw.slice(tags.lastIndex, end).trim();
    if (match[1]) {
      if (!tail && depth > 0) depth -= 1;
    } else if (!tail.endsWith('/')) depth += 1;
    cursor = tags.lastIndex = end + 1;
  }
  if (depth === 0) {
    let rest = raw.slice(cursor);
    if (streaming) {
      const lt = rest.lastIndexOf('<');
      if (lt >= 0 && rest.length - lt < 8) {
        const fragment = rest.slice(lt).toLowerCase();
        if ('<think>'.startsWith(fragment) || '</think>'.startsWith(fragment)) rest = rest.slice(0, lt);
      }
    }
    visible.push(rest);
  }
  const text = visible.join('');
  return streaming ? text.trimStart() : text.trim();
}

export function stripThinkTags(raw: string): string {
  return visibleModelText(raw, false);
}

export function stripThinkTagsStreaming(raw: string): string {
  return visibleModelText(raw, true);
}

/** 从非字符串位置起跳过空白与 `//` / `/* *\/` 注释，返回下一个有效字符索引。 */
function skipTrivia(raw: string, start: number): number {
  let i = start;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '/' && raw[i + 1] === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && raw[i + 1] === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1;
      i = i < raw.length ? i + 2 : raw.length;
      continue;
    }
    break;
  }
  return i;
}

/** 安全清理非标准 JSON 语法（去 `//` 与块注释、转义字符串内裸换行/制表符、仅在字符串外去尾逗号；绝不篡改字符串内内容）。 */
export function sanitizeJsonCandidate(raw: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (inString) {
      if (escaped) { out += ch; escaped = false; continue; }
      if (ch === '\\') { out += ch; escaped = true; continue; }
      if (ch === '"') { out += ch; inString = false; continue; }
      if (ch === '\n') { out += '\\n'; continue; }
      if (ch === '\r') { out += '\\r'; continue; }
      if (ch === '\t') { out += '\\t'; continue; }
      out += ch;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; continue; }
    if (ch === '/' && raw[i + 1] === '/') {
      while (i + 1 < raw.length && raw[i + 1] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && raw[i + 1] === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    if (ch === ',') {
      const nextIdx = skipTrivia(raw, i + 1);
      const nextCh = nextIdx < raw.length ? raw[nextIdx] : '';
      if (nextCh === '}' || nextCh === ']') {
        // 仅在字符串外部剥离尾逗号
        continue;
      }
    }
    out += ch;
  }
  return out.trim();
}

/**
 * 线性预算内扫描顶层平衡 JSON 切片（跳过字符串与 `//` / `/* *\/` 注释）：
 * - 遇到顶层容器扫到末尾仍未闭合（典型 maxOutputTokens 截断），停止向其内部深入切取子数组/子对象，
 *   既避免将 `requirements` 误抽为顶层数组，也防止连续未闭合 `{` 引发 O(N^2) 退化。
 */
function scanBalancedJsonSlices(text: string, allowArray: boolean): string[] {
  const slices: string[] = [];
  const stepBudget = Math.max(text.length * 4, 200_000);
  let steps = 0;

  for (let i = 0; i < text.length && steps < stepBudget; i += 1) {
    steps += 1;
    const startCh = text[i];
    if (startCh !== '{' && (!allowArray || startCh !== '[')) continue;

    const stack: string[] = [startCh === '{' ? '}' : ']'];
    let inStr = false;
    let esc = false;
    let matchedEnd = -1;
    let mismatch = false;

    for (let j = i + 1; j < text.length && steps < stepBudget; j += 1) {
      steps += 1;
      const ch = text[j]!;
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '/' && text[j + 1] === '/') {
        while (j + 1 < text.length && text[j + 1] !== '\n') { j += 1; steps += 1; }
        continue;
      }
      if (ch === '/' && text[j + 1] === '*') {
        j += 2;
        while (j < text.length && !(text[j] === '*' && text[j + 1] === '/')) { j += 1; steps += 1; }
        j += 1;
        continue;
      }
      if (ch === '{') stack.push('}');
      else if (ch === '[') stack.push(']');
      else if (ch === '}' || ch === ']') {
        if (stack.length > 0 && stack[stack.length - 1] === ch) {
          stack.pop();
          if (stack.length === 0) { matchedEnd = j; break; }
        } else {
          mismatch = true;
          break;
        }
      }
    }

    if (matchedEnd > i) {
      slices.push(text.slice(i, matchedEnd + 1));
      i = matchedEnd;
    } else if (!mismatch && stack.length > 0) {
      // 扫至文本末尾仍未闭合：视为截断容器，绝不继续钻入其内部抽取局部子数组/子对象
      break;
    }
  }
  return slices;
}

function collectJsonCandidates(raw: string): string[] {
  const text = stripThinkTags(raw);
  if (!text) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (v: string) => {
    const t = v.trim();
    if (t && !seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  };
  const jsonFences: string[] = [];
  const otherFences: string[] = [];
  for (const m of text.matchAll(/```([a-zA-Z0-9_-]*)\s*\r?\n?([\s\S]*?)```/g)) {
    const lang = (m[1] ?? '').trim().toLowerCase();
    const body = (m[2] ?? '').trim();
    if (!body) continue;
    if (lang === 'json' || lang === 'jsonc' || lang === 'json5') jsonFences.push(body);
    else if (body.includes('{') || body.includes('[')) otherFences.push(body);
  }
  jsonFences.forEach(push);
  otherFences.forEach(push);
  const unclosed = text.match(/```(?:jsonc?|json5)?\s*\r?\n?([\s\S]+)$/i);
  if (unclosed?.[1]) push(unclosed[1].replace(/```\s*$/, ''));
  push(text);
  return out;
}

function tryParseJsonString(candidate: string): { ok: true; value: unknown; normalized: string } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(candidate), normalized: candidate };
  } catch {
    const cleaned = sanitizeJsonCandidate(candidate);
    if (!cleaned) return { ok: false };
    try {
      return { ok: true, value: JSON.parse(cleaned), normalized: cleaned };
    } catch {
      return { ok: false };
    }
  }
}

/** 宽容解析 JSON（兼容 `<think>`、多围栏、外围杂文含 `{}`、注释、裸换行、尾逗号与顶层数组；顶层截断时返回 null）。 */
export function parseJsonLoose(raw: string): unknown | null {
  for (const cand of collectJsonCandidates(raw)) {
    const direct = tryParseJsonString(cand);
    if (direct.ok && direct.value !== null && typeof direct.value === 'object') return direct.value;
    const trimmed = cand.trimStart();
    if (trimmed.startsWith('{')) {
      const top = scanBalancedJsonSlices(trimmed, false);
      const firstIsRoot = top.length > 0 && trimmed.startsWith(top[0]!);
      if (!firstIsRoot) continue;
      const parsedRoot = tryParseJsonString(top[0]!);
      if (parsedRoot.ok && parsedRoot.value !== null && typeof parsedRoot.value === 'object') return parsedRoot.value;
    }
    for (const slice of scanBalancedJsonSlices(cand, true)) {
      const parsed = tryParseJsonString(slice);
      if (parsed.ok && parsed.value !== null && typeof parsed.value === 'object') return parsed.value;
    }
  }
  return null;
}

/** 提取最外层 JSON 对象文本；找不到时返回 null。 */
export function extractJsonObjectText(raw: string): string | null {
  const candidates = collectJsonCandidates(raw);
  let firstBalanced: string | null = null;
  for (const cand of candidates) {
    const direct = tryParseJsonString(cand);
    if (direct.ok && direct.value !== null && typeof direct.value === 'object' && !Array.isArray(direct.value)) {
      return direct.normalized;
    }
    for (const slice of scanBalancedJsonSlices(cand, false)) {
      if (!firstBalanced) firstBalanced = slice;
      const parsed = tryParseJsonString(slice);
      if (parsed.ok && parsed.value !== null && typeof parsed.value === 'object' && !Array.isArray(parsed.value)) {
        return parsed.normalized;
      }
    }
  }
  if (firstBalanced) return firstBalanced;
  for (const cand of candidates) {
    const start = cand.indexOf('{');
    const end = cand.lastIndexOf('}');
    if (start >= 0 && end > start) return cand.slice(start, end + 1);
  }
  return null;
}
