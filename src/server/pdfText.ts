/**
 * 极简 PDF 文本提取。
 *
 * 目标：把「文字版 PDF」的正文按页取出来，保留页码。不做 OCR、不做版面分析、
 * 不做 CID 字体映射——扫描件与特殊编码会得到空文本，由调用方标记为需要 OCR，
 * 绝不编造内容。
 *
 * 只用 Node 内置 zlib，不引入第三方 PDF 库（本轮不允许无证据引入重依赖）。
 */
import { inflateSync } from 'node:zlib';

export type PdfPage = { page: number; text: string };
export type PdfExtractResult = {
  pages: PdfPage[];
  /** 无法判定页码时为 true。 */
  pageUnknown: boolean;
  /** 有内容流但取不出文本 → 通常是扫描件或 CID 编码。 */
  requiresOcr: boolean;
};

/** 取对象表的起止位置，用于按对象号抽取流。 */
function indexObjects(raw: string): Map<number, string> {
  const map = new Map<number, string>();
  const re = /(\d+)\s+0\s+obj\b/g;
  const starts: Array<{ id: number; from: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw)) !== null) {
    starts.push({ id: Number(match[1]), from: re.lastIndex });
  }
  for (let i = 0; i < starts.length; i += 1) {
    const end = i + 1 < starts.length ? starts[i + 1]!.from : raw.length;
    map.set(starts[i]!.id, raw.slice(starts[i]!.from, end));
  }
  return map;
}

/** 解出对象里的流内容；FlateDecode 用内置 zlib。 */
function streamOf(body: string): string {
  const start = body.indexOf('stream');
  if (start < 0) return '';
  const end = body.indexOf('endstream', start);
  if (end < 0) return '';
  let dataStart = start + 'stream'.length;
  if (body[dataStart] === '\r') dataStart += 1;
  if (body[dataStart] === '\n') dataStart += 1;
  const header = body.slice(0, start);
  const bytes = Buffer.from(body.slice(dataStart, end), 'latin1');
  if (!/\/FlateDecode/.test(header)) return bytes.toString('latin1');
  try {
    return inflateSync(bytes).toString('latin1');
  } catch {
    return '';
  }
}

/** 解码 PDF 字面量字符串的转义。 */
function decodeLiteral(input: string): string {
  return input.replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (_all, code: string) => {
    switch (code) {
      case 'n': return '\n';
      case 'r': return '\r';
      case 't': return '\t';
      case 'b': return '\b';
      case 'f': return '\f';
      case '(': return '(';
      case ')': return ')';
      case '\\': return '\\';
      default: return String.fromCharCode(Number.parseInt(code, 8));
    }
  });
}

/** 从内容流里取文本：支持 (..)Tj 与 [..]TJ。 */
function textOfContent(content: string): string {
  const out: string[] = [];
  const re = /\((?:\\.|[^\\()])*\)\s*Tj|\[(?:[^\][])*\]\s*TJ/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(content)) !== null) {
    const token = match[0]!;
    if (token.endsWith('Tj')) {
      const literal = token.slice(token.indexOf('(') + 1, token.lastIndexOf(')'));
      out.push(decodeLiteral(literal));
      continue;
    }
    const inner = token.slice(token.indexOf('[') + 1, token.lastIndexOf(']'));
    const parts = inner.match(/\((?:\\.|[^\\()])*\)/g) ?? [];
    out.push(parts.map((part) => decodeLiteral(part.slice(1, -1))).join(''));
  }
  return out.join(' ').replace(/[ \t]+/g, ' ').trim();
}

export function extractPdfText(buffer: Buffer): PdfExtractResult {
  const raw = buffer.toString('latin1');
  const objects = indexObjects(raw);

  // 按页面对象出现顺序收集其内容流，从而保留页码。
  const pages: PdfPage[] = [];
  const pageContents: number[] = [];
  for (const [id, body] of objects) {
    if (!/\/Type\s*\/Page[^s]/.test(body)) continue;
    const contents = /\/Contents\s+(\d+)\s+0\s+R/.exec(body);
    if (contents) pageContents.push(Number(contents[1]));
    else pageContents.push(id);
  }

  const push = (text: string) => {
    if (!text) return;
    pages.push({ page: pages.length + 1, text });
  };

  if (pageContents.length > 0) {
    for (const contentId of pageContents) {
      const body = objects.get(contentId);
      if (!body) {
        pages.push({ page: pages.length + 1, text: '' });
        continue;
      }
      push(textOfContent(streamOf(body)));
    }
  } else {
    // 没有可识别的页面结构：退化为按流顺序抽取，页码不可知。
    for (const body of objects.values()) {
      if (!/stream/.test(body)) continue;
      const text = textOfContent(streamOf(body));
      if (text) push(text);
    }
  }

  const usable = pages.filter((page) => page.text.length > 0);
  return {
    pages: usable,
    pageUnknown: pageContents.length === 0 && usable.length > 0,
    requiresOcr: usable.length === 0,
  };
}

/** 把整篇文本按段落切成检索分段，保留字符偏移。 */
export function chunkText(
  text: string, targetChars = 800, maxChunks = 400,
): Array<{ ordinal: number; startOffset: number; text: string }> {
  const paragraphs = text.split(/\n{2,}/).map((part) => part.trim()).filter(Boolean);
  const chunks: Array<{ ordinal: number; startOffset: number; text: string }> = [];
  let buffer = '';
  let offset = 0;
  let consumed = 0;

  const flush = () => {
    const trimmed = buffer.trim();
    if (!trimmed) return;
    chunks.push({ ordinal: chunks.length, startOffset: offset, text: trimmed });
    buffer = '';
  };

  for (const paragraph of paragraphs) {
    if (chunks.length >= maxChunks) break;
    // 单段过长时先截断，避免一段吃掉整个预算。
    const piece = paragraph.length > targetChars * 4
      ? paragraph.slice(0, targetChars * 4)
      : paragraph;
    if (buffer.length + piece.length + 2 > targetChars) {
      flush();
      offset = consumed;
    }
    buffer += (buffer ? '\n\n' : '') + piece;
    consumed += paragraph.length + 2;
  }
  flush();
  return chunks;
}
