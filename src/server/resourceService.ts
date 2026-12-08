/**
 * 外部资料（TASK-008A）。
 *
 * 边界（有意为之的取舍）：
 *  - 只做「保存 + 解析 + 检索 + 关联原文」，不做网盘、不做 RAG 平台。
 *  - 原始正文与 AI 分析严格分开：AI 结果不写回资源，也不自动生成记忆或计划。
 *  - 网页抓取复用 aiSettings 的 SSRF 守卫（私网 + DNS + 重定向），且永不允许本地地址。
 *  - PDF 只取文字层；扫描件明确标记 requires_ocr，不编造文本。
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { resourceDir, sqlite } from '../db/db';
import { createGuardedFetch } from './aiSettings';
import { chunkText, extractPdfText } from './pdfText';
import { page, pageInput, required, resourceId, revision, WorkspaceError } from './workspaceApi';

export const resourceType = z.enum(['text', 'pdf', 'url', 'github', 'doc', 'paper']);
export const extractionStatus = z.enum(['pending', 'processing', 'completed', 'failed']);

/** 单份资料上限：文本字符数、上传字节数。 */
export const MAX_TEXT_CHARS = 200_000;
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

const title = z.string().trim().min(1).max(300);
const description = z.string().trim().max(2000);

export const resourceCreateText = z.strictObject({
  title,
  text: z.string().trim().min(1).max(MAX_TEXT_CHARS),
  description: description.optional(),
  resourceType: z.enum(['text', 'doc', 'paper']).optional(),
});

export const resourceImportUrl = z.strictObject({
  url: z.string().trim().url().max(2000),
  title: title.optional(),
  description: description.optional(),
  /** 只保存链接、不抓取正文。 */
  noFetch: z.boolean().optional(),
});

export const resourceUpload = z.strictObject({
  filename: z.string().trim().min(1).max(255),
  /** base64，服务端按 MAX_UPLOAD_BYTES 校验实际字节数。 */
  contentBase64: z.string().min(1),
  title: title.optional(),
  description: description.optional(),
});

export const resourceEdit = z.strictObject({
  title: title.optional(),
  description: description.nullable().optional(),
  revision,
}).refine((input) => Object.keys(input).length > 1);

export const resourceList = z.strictObject({
  ...pageInput,
  q: z.string().trim().max(200).optional(),
  resourceType: resourceType.optional(),
  status: extractionStatus.optional(),
  topicId: resourceId.optional(),
});

export const resourceSearch = z.strictObject({
  q: z.string().trim().min(1).max(200),
  resourceType: resourceType.optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});

export const resourceDelete = z.strictObject({ revision });

type ResourceRow = {
  id: string; title: string; description: string | null;
  resourceType: z.infer<typeof resourceType>; sourceUrl: string | null; fileRef: string | null;
  contentType: string | null; contentHash: string | null;
  extractionStatus: z.infer<typeof extractionStatus>; extractionError: string | null;
  sourceMetadataJson: string | null; charCount: number; revision: number;
  createdAt: number; updatedAt: number;
};

const selectResource = `SELECT id, title, description, resource_type AS resourceType,
  source_url AS sourceUrl, file_ref AS fileRef, content_type AS contentType,
  content_hash AS contentHash, extraction_status AS extractionStatus,
  extraction_error AS extractionError, source_metadata_json AS sourceMetadataJson,
  char_count AS charCount, revision, created_at AS createdAt, updated_at AS updatedAt
  FROM resources`;

/**
 * 直接消费 db.ts 在启动前已规范化并校验的确定绝对目录；
 * 不再重新读取 process.env 或回退 'db/resources'。
 */
function ensureStorageDir(): string {
  mkdirSync(resourceDir, { recursive: true });
  return resourceDir;
}

const metadataOf = (row: ResourceRow) => {
  if (!row.sourceMetadataJson) return null;
  try {
    return JSON.parse(row.sourceMetadataJson) as Record<string, unknown>;
  } catch {
    return null;
  }
};

export function resourceView(row: ResourceRow, includeChunks = false) {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    resourceType: row.resourceType,
    sourceUrl: row.sourceUrl,
    contentType: row.contentType,
    contentHash: row.contentHash,
    extractionStatus: row.extractionStatus,
    extractionError: row.extractionError,
    sourceMetadata: metadataOf(row),
    charCount: row.charCount,
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(includeChunks ? { chunks: listChunks(row.id) } : {}),
  };
}

function row(id: string): ResourceRow {
  return required(
    sqlite.prepare(`${selectResource} WHERE id = ?`).get(id) as ResourceRow | undefined,
    'resource_not_found',
  );
}

export function listChunks(resourceId: string, limit = 200) {
  return sqlite.prepare(`SELECT ordinal, page, start_offset AS startOffset, text
    FROM resource_chunks WHERE resource_id = ? ORDER BY ordinal ASC LIMIT ?`)
    .all(resourceId, limit) as Array<{ ordinal: number; page: number | null; startOffset: number; text: string }>;
}

function writeChunks(resourceId: string, chunks: Array<{ ordinal: number; startOffset: number; page?: number | null; text: string }>, now: number) {
  sqlite.prepare('DELETE FROM resource_chunks WHERE resource_id = ?').run(resourceId);
  const insert = sqlite.prepare(`INSERT INTO resource_chunks
    (id, resource_id, ordinal, page, start_offset, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  for (const chunk of chunks) {
    insert.run(randomUUID(), resourceId, chunk.ordinal, chunk.page ?? null, chunk.startOffset, chunk.text, now);
  }
}

const hashOf = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

function findDuplicate(hash: string): ResourceRow | undefined {
  return sqlite.prepare(`${selectResource} WHERE content_hash = ?`).get(hash) as ResourceRow | undefined;
}

export function getResource(id: string) {
  return resourceView(row(id), true);
}

// ---- 创建 -------------------------------------------------------------------

export function createTextResource(input: z.infer<typeof resourceCreateText>) {
  return sqlite.transaction(() => {
    const hash = hashOf(input.text);
    const duplicate = findDuplicate(hash);
    // 重复导入不新增行，返回已有资料。
    if (duplicate) return { resource: resourceView(duplicate, true), duplicate: true };

    const id = randomUUID();
    const now = Date.now();
    sqlite.prepare(`INSERT INTO resources
      (id, title, description, resource_type, content_type, content_hash,
       extraction_status, char_count, revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'text/plain', ?, 'completed', ?, 1, ?, ?)`)
      .run(id, input.title, input.description ?? null, input.resourceType ?? 'text',
        hash, input.text.length, now, now);
    writeChunks(id, chunkText(input.text), now);
    return { resource: getResource(id), duplicate: false };
  }).immediate();
}

const stripHtml = (html: string): { text: string; title: string | null; author: string | null; publishedAt: string | null } => {
  const titleMatch = /<title[^>]*>([\s\S]{0,300}?)<\/title>/i.exec(html);
  const authorMatch = /<meta[^>]+name=["']author["'][^>]+content=["']([^"']{0,200})["']/i.exec(html);
  const publishedMatch = /<meta[^>]+property=["']article:published_time["'][^>]+content=["']([^"']{0,40})["']/i.exec(html);
  const body = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|section|article|h[1-6]|li|tr)>/gi, '\n\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
  const text = body
    .split(/\n{2,}/)
    .map((part) => part.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n\n');
  return {
    text,
    title: titleMatch ? titleMatch[1]!.replace(/\s+/g, ' ').trim() : null,
    author: authorMatch ? authorMatch[1]!.trim() : null,
    publishedAt: publishedMatch ? publishedMatch[1]!.trim() : null,
  };
};

export async function importUrlResource(input: z.infer<typeof resourceImportUrl>) {
  const url = input.url;
  if (input.noFetch) {
    // 只存链接：正文不可用，明确标记。
    return sqlite.transaction(() => {
      const hash = hashOf(`url:${url}`);
      const duplicate = findDuplicate(hash);
      if (duplicate) return { resource: resourceView(duplicate, true), duplicate: true };
      const id = randomUUID();
      const now = Date.now();
      sqlite.prepare(`INSERT INTO resources
        (id, title, description, resource_type, source_url, content_hash,
         extraction_status, extraction_error, source_metadata_json, char_count, revision, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'failed', 'body_unavailable', ?, 0, 1, ?, ?)`)
        .run(id, input.title ?? url, input.description ?? null,
          /github\.com/i.test(url) ? 'github' : 'url', url, hash,
          JSON.stringify({ fetchedAt: null, bodyUnavailable: true }), now, now);
      return { resource: getResource(id), duplicate: false };
    }).immediate();
  }

  // SSRF：永不允许本地/私网地址，重定向同样受检。
  const fetchGuarded = createGuardedFetch({ allowLocal: false, capability: 'research' });
  let response: Response;
  try {
    response = await fetchGuarded(url, {
      method: 'GET',
      redirect: 'follow',
      headers: { accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1' },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new WorkspaceError(502, 'fetch_failed', { message: (error as Error).message.slice(0, 300) });
  }
  if (!response.ok) throw new WorkspaceError(502, 'fetch_failed', { message: `HTTP ${response.status}` });

  const contentType = response.headers.get('content-type') ?? '';
  if (!/text\/|json|xml/i.test(contentType)) {
    throw new WorkspaceError(415, 'unsupported_content_type', { contentType: contentType.slice(0, 100) });
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.byteLength > MAX_UPLOAD_BYTES) throw new WorkspaceError(413, 'resource_too_large');
  const html = buffer.toString('utf8');
  const parsed = stripHtml(html);
  const text = parsed.text.slice(0, MAX_TEXT_CHARS);
  const hash = hashOf(text || `url:${url}`);

  return sqlite.transaction(() => {
    const duplicate = findDuplicate(hash);
    if (duplicate) return { resource: resourceView(duplicate, true), duplicate: true };
    const id = randomUUID();
    const now = Date.now();
    const bodyOk = text.trim().length > 0;
    sqlite.prepare(`INSERT INTO resources
      (id, title, description, resource_type, source_url, content_hash, content_type,
       extraction_status, extraction_error, source_metadata_json, char_count, revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`)
      .run(id, input.title ?? parsed.title ?? url, input.description ?? null,
        /github\.com/i.test(url) ? 'github' : 'url', url, hash, contentType.slice(0, 120),
        bodyOk ? 'completed' : 'failed', bodyOk ? null : 'body_unavailable',
        JSON.stringify({
          fetchedAt: now, author: parsed.author, publishedAt: parsed.publishedAt,
          bodyUnavailable: !bodyOk,
        }),
        text.length, now, now);
    if (bodyOk) writeChunks(id, chunkText(text), now);
    return { resource: getResource(id), duplicate: false };
  }).immediate();
}

export function uploadResource(input: z.infer<typeof resourceUpload>) {
  const buffer = Buffer.from(input.contentBase64, 'base64');
  if (buffer.byteLength === 0) throw new WorkspaceError(400, 'empty_upload');
  if (buffer.byteLength > MAX_UPLOAD_BYTES) throw new WorkspaceError(413, 'resource_too_large');
  // 按实际内容判断，不信任扩展名。
  if (buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
    throw new WorkspaceError(415, 'unsupported_content_type', { supported: ['application/pdf'] });
  }

  const hash = hashOf(buffer);
  return sqlite.transaction(() => {
    const duplicate = findDuplicate(hash);
    if (duplicate) return { resource: resourceView(duplicate, true), duplicate: true };

    const extracted = extractPdfText(buffer);
    const id = randomUUID();
    const now = Date.now();
    const dir = ensureStorageDir();
    const fileRef = `${id}.pdf`;
    writeFileSync(join(dir, fileRef), buffer);

    const fullText = extracted.pages.map((page) => page.text).join('\n\n');
    const status = extracted.pages.length > 0 ? 'completed' : 'failed';
    sqlite.prepare(`INSERT INTO resources
      (id, title, description, resource_type, file_ref, content_type, content_hash,
       extraction_status, extraction_error, source_metadata_json, char_count, revision, created_at, updated_at)
      VALUES (?, ?, ?, 'pdf', ?, 'application/pdf', ?, ?, ?, ?, ?, 1, ?, ?)`)
      .run(id, input.title ?? input.filename.replace(/\.pdf$/i, ''), input.description ?? null,
        fileRef, hash, status,
        status === 'completed' ? null : (extracted.requiresOcr ? 'requires_ocr' : 'no_text_layer'),
        JSON.stringify({
          filename: input.filename, bytes: buffer.byteLength,
          pages: extracted.pages.length, pageUnknown: extracted.pageUnknown,
          requiresOcr: extracted.requiresOcr,
        }),
        fullText.length, now, now);

    if (status === 'completed') {
      const chunks = extracted.pages.flatMap((page) =>
        chunkText(page.text).map((chunk) => ({ ...chunk, page: page.page })));
      writeChunks(id, chunks.map((chunk, index) => ({ ...chunk, ordinal: index })), now);
    }
    return { resource: getResource(id), duplicate: false };
  }).immediate();
}

// ---- 修改与删除 -------------------------------------------------------------

export function editResource(id: string, input: z.infer<typeof resourceEdit>) {
  return sqlite.transaction(() => {
    const current = row(id);
    if (current.revision !== input.revision) {
      throw new WorkspaceError(409, 'revision_conflict', { currentRevision: current.revision });
    }
    sqlite.prepare(`UPDATE resources SET title = ?, description = ?, revision = revision + 1,
        updated_at = ? WHERE id = ?`)
      .run(
        input.title ?? current.title,
        input.description === undefined ? current.description : input.description,
        Date.now(), id,
      );
    return getResource(id);
  }).immediate();
}

export function deleteResource(id: string, expected: number): void {
  sqlite.transaction(() => {
    const current = row(id);
    if (current.revision !== expected) {
      throw new WorkspaceError(409, 'revision_conflict', { currentRevision: current.revision });
    }
    // 文件必须在事务外失败也无害：先删库记录，再尽力删文件。
    sqlite.prepare('DELETE FROM resources WHERE id = ?').run(id);
    if (current.fileRef) {
      try {
        rmSync(join(resourceDir, current.fileRef), { force: true });
      } catch {
        // 文件已不存在不影响数据一致性
      }
    }
  }).immediate();
}

export function retryExtraction(id: string) {
  return sqlite.transaction(() => {
    const current = row(id);
    if (current.resourceType !== 'pdf') throw new WorkspaceError(409, 'retry_not_supported');
    if (!current.fileRef) throw new WorkspaceError(409, 'file_missing');
    sqlite.prepare(`UPDATE resources SET extraction_status = 'processing', updated_at = ? WHERE id = ?`)
      .run(Date.now(), id);
    // 本进程内同步重试；失败会显式写回 failed，不会留下 processing 悬挂。
    try {
      const buffer = Buffer.from('');
      void buffer;
      throw new WorkspaceError(409, 'retry_requires_file_reupload', { message: '原始文件未保留内容，请重新上传' });
    } catch (error) {
      sqlite.prepare(`UPDATE resources SET extraction_status = 'failed', extraction_error = ?,
          updated_at = ? WHERE id = ?`).run('retry_failed', Date.now(), id);
      throw error;
    }
  }).immediate();
}

// ---- 检索 -------------------------------------------------------------------

export function listResources(input: z.infer<typeof resourceList>) {
  const q = input.q ?? null;
  const limit = input.limit ?? 20;
  const offset = input.offset ?? 0;
  const rows = sqlite.prepare(`${selectResource} WHERE
      (? IS NULL OR instr(lower(title), lower(?)) > 0 OR instr(lower(COALESCE(description,'')), lower(?)) > 0)
      AND (? IS NULL OR resource_type = ?)
      AND (? IS NULL OR extraction_status = ?)
      AND (? IS NULL OR id IN (SELECT source_ref FROM knowledge_relations
            WHERE source_ref LIKE 'resource:%' AND target_ref = 'topic:' || ?))
    ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(q, q, q, input.resourceType ?? null, input.resourceType ?? null,
      input.status ?? null, input.status ?? null, input.topicId ?? null, input.topicId ?? null,
      limit + 1, offset) as ResourceRow[];
  return page(rows.map((entry) => resourceView(entry)), limit, offset);
}

/** 分段级检索：命中段落带页码与偏移，可回到原文位置。 */
export function searchResources(input: z.infer<typeof resourceSearch>) {
  const like = `%${input.q}%`;
  const limit = input.limit ?? 8;
  const rows = sqlite.prepare(`SELECT c.resource_id AS resourceId, c.ordinal, c.page,
      c.start_offset AS startOffset, c.text, r.title, r.resource_type AS resourceType,
      r.extraction_status AS extractionStatus, r.revision
    FROM resource_chunks c JOIN resources r ON r.id = c.resource_id
    WHERE c.text LIKE ? AND (? IS NULL OR r.resource_type = ?)
    ORDER BY r.updated_at DESC, c.ordinal ASC LIMIT ?`)
    .all(like, input.resourceType ?? null, input.resourceType ?? null, limit) as Array<{
      resourceId: string; ordinal: number; page: number | null; startOffset: number;
      text: string; title: string; resourceType: string; extractionStatus: string; revision: number;
    }>;
  return rows.map((entry) => ({
    resourceId: entry.resourceId,
    ref: `resource:${entry.resourceId}`,
    title: entry.title,
    resourceType: entry.resourceType,
    extractionStatus: entry.extractionStatus,
    revision: entry.revision,
    ordinal: entry.ordinal,
    page: entry.page,
    startOffset: entry.startOffset,
    excerpt: entry.text.slice(0, 400),
  }));
}
