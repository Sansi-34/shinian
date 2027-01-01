// 拾念 V2 · 安全无第三方依赖的纯函数 Markdown 解析器（支持 GFM 表格、链接、引用块、分割线与嵌套行内格式）
// 仅产出结构化 AST，交由 React JSX 安全渲染，绝不拼接原始 HTML。

export type TableAlign = 'left' | 'center' | 'right' | null;

export type MarkdownBlock =
  | { type: 'code'; lang: string; content: string }
  | { type: 'heading'; level: number; text: string }
  | { type: 'hr' }
  | { type: 'blockquote'; lines: string[] }
  | { type: 'table'; headers: string[]; alignments: TableAlign[]; rows: string[][] }
  | { type: 'ul'; items: string[] }
  | { type: 'ol'; items: string[] }
  | { type: 'paragraph'; text: string };

export type InlineToken =
  | { type: 'text'; text: string }
  | { type: 'code'; content: string }
  | { type: 'strong'; children: InlineToken[] }
  | { type: 'em'; children: InlineToken[] }
  | { type: 'del'; children: InlineToken[] }
  | { type: 'link'; href: string; children: InlineToken[] };

/** 切分 Markdown 表格单行单元格（支持 \| 转义）。 */
export function splitTableCells(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);

  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i]!;
    if (ch === '\\' && s[i + 1] === '|') {
      cur += '|';
      i += 1;
      continue;
    }
    if (ch === '|') {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

/** 识别 GFM 表格分隔行（如 |---|---|---| 或 |:---|---:|:---:|）。 */
export function parseTableSeparator(line: string): TableAlign[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return null;
  const cells = splitTableCells(trimmed);
  if (cells.length === 0) return null;
  const alignments: TableAlign[] = [];
  for (const cell of cells) {
    const clean = cell.replace(/\s+/g, '');
    if (!/^:?-{2,}:?$/.test(clean)) return null;
    const left = clean.startsWith(':');
    const right = clean.endsWith(':');
    if (left && right) alignments.push('center');
    else if (right) alignments.push('right');
    else if (left) alignments.push('left');
    else alignments.push(null);
  }
  return alignments;
}

function isTableStart(lines: string[], idx: number): boolean {
  if (idx + 1 >= lines.length) return false;
  const headerLine = lines[idx]!.trim();
  const sepLine = lines[idx + 1]!.trim();
  if (!headerLine.includes('|')) return false;
  const alignments = parseTableSeparator(sepLine);
  if (!alignments) return false;
  const headers = splitTableCells(headerLine);
  return headers.length >= 2 || (headerLine.startsWith('|') && headerLine.endsWith('|') && headers.length >= 1);
}

function isHorizontalRule(trimmed: string): boolean {
  return /^(?:[-*_]\s*){3,}$/.test(trimmed) && !/^[-*]\s+\S/.test(trimmed);
}

function isBlockBoundary(lines: string[], idx: number): boolean {
  const trimmed = lines[idx]!.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('```')) return true;
  if (/^#{1,6}\s+/.test(trimmed)) return true;
  if (isHorizontalRule(trimmed)) return true;
  if (/^>\s?/.test(trimmed)) return true;
  if (/^[-*•]\s+/.test(trimmed)) return true;
  if (/^\d+[.)]\s+/.test(trimmed)) return true;
  if (isTableStart(lines, idx)) return true;
  return false;
}

/** 将 Markdown 原文解析为块级 AST。 */
export function parseMarkdownBlocks(source: string): MarkdownBlock[] {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // 1) 围栏代码块
    const fence = trimmed.match(/^```([a-zA-Z0-9_+#.-]*)\s*$/);
    if (fence) {
      const lang = fence[1] || '';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith('```')) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: 'code', lang, content: codeLines.join('\n') });
      continue;
    }

    // 2) 标题 # ~ ######
    const heading = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      blocks.push({ type: 'heading', level: heading[1]!.length, text: heading[2]!.trim() });
      i += 1;
      continue;
    }

    // 3) GFM 表格（必须在 hr 之前检查，避免 |---|---| 被误判）
    if (isTableStart(lines, i)) {
      const headers = splitTableCells(lines[i]!);
      const alignments = parseTableSeparator(lines[i + 1]!) ?? [];
      const colCount = Math.max(headers.length, alignments.length);
      const normHeaders = Array.from({ length: colCount }, (_, c) => headers[c] ?? '');
      const normAligns = Array.from({ length: colCount }, (_, c) => alignments[c] ?? null);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length) {
        const cur = lines[i]!.trim();
        if (!cur || !cur.includes('|') || cur.startsWith('```') || /^#{1,6}\s+/.test(cur)) {
          break;
        }
        const rawCells = splitTableCells(cur);
        const normRow = Array.from({ length: colCount }, (_, c) => rawCells[c] ?? '');
        rows.push(normRow);
        i += 1;
      }
      blocks.push({ type: 'table', headers: normHeaders, alignments: normAligns, rows });
      continue;
    }

    // 4) 水平分割线
    if (isHorizontalRule(trimmed)) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    // 5) 引用块 > ...
    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push({ type: 'blockquote', lines: quoteLines });
      continue;
    }

    // 6) 无序列表
    if (/^[-*•]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i]!)) {
        items.push(lines[i]!.trim().replace(/^[-*•]\s+/, ''));
        i += 1;
      }
      blocks.push({ type: 'ul', items });
      continue;
    }

    // 7) 有序列表
    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i]!)) {
        items.push(lines[i]!.trim().replace(/^\d+[.)]\s+/, ''));
        i += 1;
      }
      blocks.push({ type: 'ol', items });
      continue;
    }

    // 8) 普通段落：持续收集直到空行或下一个块级语法起点（包含表格起点）
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length && !isBlockBoundary(lines, i)) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    blocks.push({ type: 'paragraph', text: paraLines.join('\n') });
  }

  return blocks;
}

/**
 * 递归解析行内语法：
 * - `行内代码`（最高优先级，内部不做二次解析）
 * - [链接文本](https://...)（仅允许 http/https 协议，防止 XSS）
 * - **加粗**（内部递归支持嵌套行内代码、链接与斜体）
 * - ~~删除线~~
 * - *斜体*
 */
export function parseInlineTokens(text: string, depth = 0): InlineToken[] {
  if (!text) return [];
  if (depth > 4) return [{ type: 'text', text }];

  const tokens: InlineToken[] = [];
  // 注意：优先级按 行内代码 > 链接 > 粗体 > 删除线 > 斜体 顺序尝试
  const pattern =
    /(`[^`\n]+`)|(\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\))|(\*\*((?:(?!\*\*).)+?)\*\*)|(~~((?:(?!~~).)+?)~~)|(\*(?!\s|\*)([^*\n]+?)(?<!\s)\*(?!\*))/g;

  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ type: 'text', text: text.slice(lastIndex, match.index) });
    }

    if (match[1]) {
      // 行内代码
      tokens.push({ type: 'code', content: match[1].slice(1, -1) });
    } else if (match[2] && match[3] !== undefined && match[4]) {
      // Markdown 链接（仅允许 http(s)）
      const href = match[4].trim();
      if (/^https?:\/\//i.test(href)) {
        tokens.push({
          type: 'link',
          href,
          children: parseInlineTokens(match[3], depth + 1),
        });
      } else {
        tokens.push({ type: 'text', text: match[2] });
      }
    } else if (match[5] && match[6] !== undefined) {
      // 加粗（支持内部嵌套行内代码与链接）
      tokens.push({
        type: 'strong',
        children: parseInlineTokens(match[6], depth + 1),
      });
    } else if (match[7] && match[8] !== undefined) {
      // 删除线
      tokens.push({
        type: 'del',
        children: parseInlineTokens(match[8], depth + 1),
      });
    } else if (match[9] && match[10] !== undefined) {
      // 斜体
      tokens.push({
        type: 'em',
        children: parseInlineTokens(match[10], depth + 1),
      });
    } else {
      tokens.push({ type: 'text', text: match[0] });
    }

    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < text.length) {
    tokens.push({ type: 'text', text: text.slice(lastIndex) });
  }

  return tokens;
}
