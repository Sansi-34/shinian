/**
 * 拾念 · AI 文本与容错 JSON 提取基座工具（零外部依赖）
 *
 * 负责剥离思考模型 `<think>...</think>` 推理标签，以及对带注释、代码围栏、
 * 外围杂文、字符串内裸换行、尾逗号的非标准 JSON 进行安全提取与解析。
 */

/** 剥离思考模型 `<think>...</think>` 推理标签，保留正文；若全文都在 `<think>` 内则回退去标签壳。 */
export function stripThinkTags(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || !/<think\b/i.test(trimmed)) return trimmed;
  const withoutClosed = trimmed.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '').trim();
  if (withoutClosed) {
    const danglingIdx = withoutClosed.search(/<think\b/i);
    if (danglingIdx > 0) return withoutClosed.slice(0, danglingIdx).trim();
    if (danglingIdx === 0) return withoutClosed.replace(/^<think\b[^>]*>/i, '').trim();
    return withoutClosed;
  }
  return trimmed.replace(/<\/?think\b[^>]*>/gi, '').trim();
}

/** 流式输出期间安全隐藏 `<think>...</think>`（含尚未闭合的思考块及半截标签前缀）。 */
export function stripThinkTagsStreaming(raw: string): string {
  if (!raw) return '';
  let text = raw.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '');
  const openIdx = text.search(/<think\b/i);
  if (openIdx >= 0) {
    text = text.slice(0, openIdx);
  } else {
    const lastLt = text.lastIndexOf('<');
    if (lastLt >= Math.max(0, text.length - 8)) {
      const tail = text.slice(lastLt).toLowerCase();
      if ('<think>'.startsWith(tail) || '<think '.startsWith(tail)) text = text.slice(0, lastLt);
    }
  }
  return text.trimStart();
}

/** 安全清理非标准 JSON 语法（去 `//` 与块注释、转义字符串内裸换行/制表符、去尾逗号；不破坏字符串内 `https://`）。 */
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
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1').trim();
}

function scanBalancedJsonSlices(text: string, allowArray: boolean): string[] {
  const slices: string[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const startCh = text[i];
    if (startCh !== '{' && (!allowArray || startCh !== '[')) continue;
    const stack: string[] = [startCh === '{' ? '}' : ']'];
    let inStr = false;
    let esc = false;
    let matchedEnd = -1;
    for (let j = i + 1; j < text.length; j += 1) {
      const ch = text[j]!;
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{') stack.push('}');
      else if (ch === '[') stack.push(']');
      else if (ch === '}' || ch === ']') {
        if (stack.length > 0 && stack[stack.length - 1] === ch) {
          stack.pop();
          if (stack.length === 0) { matchedEnd = j; break; }
        } else {
          break;
        }
      }
    }
    if (matchedEnd > i) {
      slices.push(text.slice(i, matchedEnd + 1));
      i = matchedEnd;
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
  for (const m of text.matchAll(/\x60{3}([a-zA-Z0-9_-]*)\s*\r?\n?([\s\S]*?)\x60{3}/g)) {
    const lang = (m[1] ?? '').trim().toLowerCase();
    const body = (m[2] ?? '').trim();
    if (!body) continue;
    if (lang === 'json' || lang === 'jsonc' || lang === 'json5') jsonFences.push(body);
    else if (body.includes('{') || body.includes('[')) otherFences.push(body);
  }
  jsonFences.forEach(push);
  otherFences.forEach(push);
  const unclosed = text.match(/\x60{3}(?:jsonc?|json5)?\s*\r?\n?([\s\S]+)$/i);
  if (unclosed?.[1]) push(unclosed[1].replace(/\x60{3}\s*$/, ''));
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
      if (!firstIsRoot) return null;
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
