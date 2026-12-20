/**
 * Core 构建产物清单与新鲜度校验（DESKTOP-BOOT-003B FIX-02）。
 *
 * 为什么需要它（独立审计 REAUDIT-BOOT-003 §3.1）：
 *  - 旧 `resolveCoreLaunchPlan()` 只用 `fs.existsSync` 决策，**不校验源码、锁文件或构建身份**，
 *    因此「过期 dist/core」「产物与当前源码不是同一次构建」都无法被发现；
 *  - 缺产物时 dev 还会带告警回落到 `--import tsx` 跑 TS 源，而 Node 24 的原生类型剥离
 *    使该回落**必然** `ERR_MODULE_NOT_FOUND`（实测 code 1），等于把启动失败伪装成随机故障。
 *
 * 本模块只回答一个问题：**这份产物能不能代表当前源码候选？**
 *  - 构建时（`desktop/tools/writeCoreBuildManifest.mjs`）写入 `sourceFingerprint` 与逐文件 sha256；
 *  - 启动时（`main.ts`）重新计算源码指纹并与清单比对，不一致即拒绝启动（`core_entry_stale`）。
 *
 * 纪律：
 *  - 只做只读 I/O（readFileSync/statSync），不写盘、不起进程、不 import electron；
 *  - 指纹只覆盖**相对路径**，绝不把本机绝对路径写进清单（避免把开发者机器路径带进产物）；
 *  - 任何不确定情形一律 fail closed（返回错误码），绝不"尽力继续"。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** 清单文件名（放在 Core 产物目录根，例如 `dist/core/core-build-manifest.json`）。 */
export const CORE_BUILD_MANIFEST_FILE = 'core-build-manifest.json';

/**
 * 参与指纹计算的源码根（相对仓库根）。
 *
 * 取 Core 的**运行时导入闭包**：`src/core`（入口与运行时配置）、`src/server`（Fastify 装配与业务）、
 * `src/db`（数据库与迁移执行）和 `src/contracts`（共享状态转换表）。任一改动都应使旧产物失效。
 */
export const CORE_SOURCE_ROOTS: readonly string[] = ['src/core', 'src/server', 'src/db', 'src/contracts'];

/** 指纹算法版本：变更算法即改版本号，旧清单会被判为不兼容（而不是算出一个"差不多"的值）。 */
export const CORE_FINGERPRINT_ALGORITHM = 'shinian.core.source-fingerprint.v1';

export interface CoreBuildFileEntry {
  /** POSIX 风格相对产物根路径（不含盘符、不含仓库绝对路径）。 */
  readonly relativePath: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface CoreBuildManifest {
  readonly manifestVersion: 1;
  readonly kind: 'shinian.core.build';
  readonly algorithm: typeof CORE_FINGERPRINT_ALGORITHM;
  readonly builtAt: string;
  /** 源码候选指纹（`CORE_SOURCE_ROOTS` 下全部 .ts 文件的内容摘要）。 */
  readonly sourceFingerprint: string;
  readonly sourceFileCount: number;
  /** Core 入口（相对产物根，例如 `core/desktopCoreEntry.js`）。 */
  readonly entryRelativePath: string;
  readonly entrySha256: string;
  readonly fileCount: number;
  readonly files: readonly CoreBuildFileEntry[];
  /** 构建时的 ESM 相对说明符自检结果（全部 `./x.js` 才算 ok）。 */
  readonly esm: { readonly checkedFiles: number; readonly badSpecifiers: number };
  /** 产出该清单的工具与 tsconfig（相对仓库根），便于回溯"这份产物是谁生成的"。 */
  readonly builder: { readonly script: string; readonly tsconfig: string };
}

export type CoreBuildVerifyCode =
  | 'core_manifest_missing'
  | 'core_manifest_invalid'
  | 'core_manifest_incompatible'
  | 'core_entry_missing'
  | 'core_entry_stale'
  | 'core_entry_hash_mismatch'
  | 'core_entry_esm_broken'
  /* DESKTOP-BOOT-003C FIX-C07 追加：整份产物的同批一致性 */
  | 'core_build_path_unsafe'
  | 'core_build_files_missing'
  | 'core_build_files_extra'
  | 'core_build_files_mismatch';

export interface CoreBuildVerifyResult {
  readonly ok: boolean;
  readonly code: CoreBuildVerifyCode | null;
  readonly detail: string | null;
  readonly manifest: CoreBuildManifest | null;
  /** 本次实际校验过的文件数（含入口）；失败时为已校验数量。 */
  readonly verifiedFiles: number;
}

const sha256OfBuffer = (buffer: Buffer): string => createHash('sha256').update(buffer).digest('hex');

/**
 * 计算源码指纹（与 `desktop/tools/writeCoreBuildManifest.mjs` **逐字一致**）。
 *
 * 规格：按 POSIX 相对路径字典序遍历受控扩展名文件，对每个文件取
 * `sha256(内容)`，拼成 `相对路径\n摘要\n` 序列，再对整串取 sha256。
 * 只覆盖相对路径 ⇒ 换台机器/换盘符不会导致指纹漂移。
 */
export function computeSourceFingerprint(
  repoRoot: string,
  roots: readonly string[] = CORE_SOURCE_ROOTS,
): { fingerprint: string; fileCount: number } {
  const collected: Array<{ relativePath: string; sha256: string }> = [];
  const walk = (absoluteDir: string, relativeDir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absoluteDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const absolute = path.join(absoluteDir, entry.name);
      const relative = `${relativeDir}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(absolute, relative);
        continue;
      }
      if (!entry.isFile()) continue;
      const contract = relative.startsWith('src/contracts/') && entry.name.endsWith('.json');
      if (!contract && (!entry.name.endsWith('.ts') || entry.name.endsWith('.d.ts'))) continue;
      const digest = sha256OfBuffer(fs.readFileSync(absolute));
      collected.push({ relativePath: relative, sha256: digest });
    }
  };
  for (const root of roots) walk(path.join(repoRoot, ...root.split('/')), root);
  collected.sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0));
  const hash = createHash('sha256');
  for (const item of collected) hash.update(`${item.relativePath}\n${item.sha256}\n`);
  return { fingerprint: hash.digest('hex'), fileCount: collected.length };
}


/**
 * 规范入口（相对产物根）。DESKTOP-BOOT-003C FIX-C07：入口**统一固定**为此值。
 *
 * 审计（REAUDIT-BOOT-003B §4）指出旧实现「`canonical` 只用于错误文案，实际用清单里的
 * `entryRelativePath`」——于是清单写什么就启动什么，非规范布局也能过。现在两者必须相等。
 */
export const CANONICAL_CORE_ENTRY_RELATIVE_PATH = 'core/desktopCoreEntry.js';

/**
 * 判断一个清单内相对路径是否安全且规范。
 *
 * 拒绝：空串、绝对路径（Windows 盘符 / UNC / POSIX 根）、反斜杠、`..` 或 `.` 段、
 * 控制字符、结尾空格或点（Windows 上的路径别名陷阱）。
 */
export function isSafeArtifactRelativePath(relativePath: string): boolean {
  if (typeof relativePath !== 'string' || relativePath.length === 0) return false;
  if (relativePath.includes('\\')) return false;
  if (/[\u0000-\u001f\u007f]/.test(relativePath)) return false;
  if (relativePath.startsWith('/') || relativePath.startsWith('//')) return false;
  if (/^[A-Za-z]:/.test(relativePath)) return false;
  const segments = relativePath.split('/');
  for (const segment of segments) {
    if (segment.length === 0) return false;              // 空段（`a//b`）
    if (segment === '.' || segment === '..') return false; // 越界/当前目录
    if (segment !== segment.trim()) return false;         // 前后空白
    if (segment.endsWith('.')) return false;              // Windows 会截断结尾点
  }
  return true;
}

/** 递归收集产物目录内的全部文件（POSIX 相对路径，排序）；不跟随符号链接。 */
function listArtifactFiles(rootDir: string): { files: string[]; links: string[] } {
  const files: string[] = [];
  const links: string[] = [];
  const walk = (absoluteDir: string, relativeDir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absoluteDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const absolute = path.join(absoluteDir, entry.name);
      const relative = relativeDir.length === 0 ? entry.name : `${relativeDir}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        links.push(relative);
        continue;
      }
      if (entry.isDirectory()) {
        walk(absolute, relative);
        continue;
      }
      if (entry.isFile()) files.push(relative);
    }
  };
  walk(rootDir, '');
  files.sort();
  links.sort();
  return { files, links };
}

/** 读取并做形状校验（形状不对 = `core_manifest_invalid`，绝不猜测字段）。 */
export function readCoreBuildManifest(manifestPath: string): {
  manifest: CoreBuildManifest | null;
  code: CoreBuildVerifyCode | null;
  detail: string | null;
} {
  let raw: string;
  try {
    raw = fs.readFileSync(manifestPath, 'utf8');
  } catch {
    return { manifest: null, code: 'core_manifest_missing', detail: '未找到 Core 构建清单' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { manifest: null, code: 'core_manifest_invalid', detail: 'Core 构建清单不是合法 JSON' };
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return { manifest: null, code: 'core_manifest_invalid', detail: 'Core 构建清单不是对象' };
  }
  const candidate = parsed as Partial<CoreBuildManifest>;
  const shapeOk =
    candidate.manifestVersion === 1
    && candidate.kind === 'shinian.core.build'
    && typeof candidate.sourceFingerprint === 'string'
    && /^[a-f0-9]{64}$/.test(candidate.sourceFingerprint)
    && typeof candidate.entryRelativePath === 'string'
    && typeof candidate.entrySha256 === 'string'
    && /^[a-f0-9]{64}$/.test(candidate.entrySha256)
    && typeof candidate.fileCount === 'number'
    && Array.isArray(candidate.files);
  if (!shapeOk) {
    return { manifest: null, code: 'core_manifest_invalid', detail: 'Core 构建清单字段缺失或类型不符' };
  }
  if (candidate.algorithm !== CORE_FINGERPRINT_ALGORITHM) {
    return {
      manifest: null,
      code: 'core_manifest_incompatible',
      detail: `清单指纹算法（${String(candidate.algorithm)}）与当前实现不兼容，请重新构建`,
    };
  }
  return { manifest: candidate as CoreBuildManifest, code: null, detail: null };
}

/**
 * 校验「产物 ↔ 源码候选」一致（FIX-02 的判定核心，FIX-C07 扩展到**整份产物**）。
 *
 * DESKTOP-BOOT-003C 的关键收紧（对应审计「入口哈希不会发现非入口 JS 被替换」）：
 *  1. 入口必须是**规范路径**（`CANONICAL_CORE_ENTRY_RELATIVE_PATH`），否则 `core_build_path_unsafe`；
 *  2. 清单里每个路径都必须安全（无绝对路径、无 `..`、无反斜杠），否则 `core_build_path_unsafe`；
 *  3. **逐文件**校验 sha256（不只是入口）→ 缺失 `core_build_files_missing`，摘要不符 `core_build_files_mismatch`；
 *  4. 产物目录内**不允许出现清单外的文件**（遗留旧 JS / 手工塞入的模块）→ `core_build_files_extra`；
 *     也不允许符号链接；
 *  5. `dev` 下仍强制比对源码指纹（`requireFreshSource`），打包态无法重算源码，
 *     依赖第 1–4 条把「包内产物就是冻结候选里那份」钉死。
 *
 * @param input.outDir      Core 产物目录（含清单与 `core/desktopCoreEntry.js`）
 * @param input.repoRoot    仓库根（仅 dev 下需要计算源码指纹）
 * @param input.requireFresh dev=true 时强制比对源码指纹
 */
export function verifyCoreBuild(input: {
  outDir: string;
  repoRoot: string | null;
  requireFreshSource: boolean;
}): CoreBuildVerifyResult {
  const manifestPath = path.join(input.outDir, CORE_BUILD_MANIFEST_FILE);
  const read = readCoreBuildManifest(manifestPath);
  if (read.manifest === null) {
    return { ok: false, code: read.code, detail: read.detail, manifest: null, verifiedFiles: 0 };
  }
  const manifest = read.manifest;

  // ---- ① 入口必须是规范路径（FIX-C07「统一固定 Core 入口」）------------------
  if (manifest.entryRelativePath !== CANONICAL_CORE_ENTRY_RELATIVE_PATH) {
    return {
      ok: false,
      code: 'core_build_path_unsafe',
      detail:
        `清单入口（${manifest.entryRelativePath}）不是规范入口（${CANONICAL_CORE_ENTRY_RELATIVE_PATH}）：`
        + '本版本只认唯一布局，请用 `npm run build:core` 重新生成。',
      manifest,
      verifiedFiles: 0,
    };
  }

  // ---- ② 全部相对路径必须安全 -----------------------------------------------
  const declared: string[] = [];
  for (const entry of manifest.files) {
    const relative = (entry as { readonly relativePath?: unknown }).relativePath;
    if (typeof relative !== 'string' || !isSafeArtifactRelativePath(relative)) {
      return {
        ok: false,
        code: 'core_build_path_unsafe',
        detail: `清单包含不安全或非规范的产物路径：${String(relative)}`,
        manifest,
        verifiedFiles: 0,
      };
    }
    declared.push(relative);
  }
  if (!declared.includes(manifest.entryRelativePath)) {
    return {
      ok: false,
      code: 'core_build_files_missing',
      detail: `清单的 files 里没有登记入口（${manifest.entryRelativePath}）`,
      manifest,
      verifiedFiles: 0,
    };
  }
  if (manifest.files.length !== manifest.fileCount) {
    return {
      ok: false,
      code: 'core_manifest_invalid',
      detail: `清单 fileCount（${manifest.fileCount}）与 files 条目数（${manifest.files.length}）不一致`,
      manifest,
      verifiedFiles: 0,
    };
  }

  // ---- ③ 逐文件校验（入口 + 非入口全部）------------------------------------
  let verifiedFiles = 0;
  for (const entry of manifest.files) {
    const absolute = path.join(input.outDir, ...entry.relativePath.split('/'));
    let buffer: Buffer;
    try {
      buffer = fs.readFileSync(absolute);
    } catch {
      return {
        ok: false,
        code: 'core_build_files_missing',
        detail: `清单登记的产物不存在：${entry.relativePath}`,
        manifest,
        verifiedFiles,
      };
    }
    verifiedFiles += 1;
    if (sha256OfBuffer(buffer) !== entry.sha256) {
      return {
        ok: false,
        code: entry.relativePath === manifest.entryRelativePath
          ? 'core_entry_hash_mismatch'
          : 'core_build_files_mismatch',
        detail: `产物内容与清单记录不一致：${entry.relativePath}（被替换，或清单不是同一次构建生成）`,
        manifest,
        verifiedFiles,
      };
    }
  }

  // ---- ④ 产物目录内不得有清单外的文件 / 符号链接 -----------------------------
  const { files: onDisk, links } = listArtifactFiles(input.outDir);
  if (links.length > 0) {
    return {
      ok: false,
      code: 'core_build_path_unsafe',
      detail: `产物目录含符号链接/目录联接（拒绝触碰）：${links.slice(0, 3).join(', ')}`,
      manifest,
      verifiedFiles,
    };
  }
  const declaredSet = new Set(declared);
  const extra = onDisk.filter((relative) => relative !== CORE_BUILD_MANIFEST_FILE && !declaredSet.has(relative));
  if (extra.length > 0) {
    return {
      ok: false,
      code: 'core_build_files_extra',
      detail:
        `产物目录存在清单未登记的文件（共 ${extra.length} 个，首个：${extra[0]}）：`
        + '可能是上一次构建的遗留 JS，禁止把旧产物归属于新候选。',
      manifest,
      verifiedFiles,
    };
  }

  // ---- ⑤ 构建期 ESM 自检结论 ------------------------------------------------
  if (manifest.esm.badSpecifiers > 0) {
    return {
      ok: false,
      code: 'core_entry_esm_broken',
      detail: `构建期 ESM 自检失败：${manifest.esm.badSpecifiers} 处相对导入缺少 .js 后缀`,
      manifest,
      verifiedFiles,
    };
  }

  // ---- ⑥ 源码候选一致性（仅 dev 可算）--------------------------------------
  if (input.requireFreshSource) {
    if (input.repoRoot === null) {
      return {
        ok: false,
        code: 'core_manifest_invalid',
        detail: 'requireFreshSource 需要 repoRoot',
        manifest,
        verifiedFiles,
      };
    }
    const current = computeSourceFingerprint(input.repoRoot);
    if (current.fingerprint !== manifest.sourceFingerprint) {
      return {
        ok: false,
        code: 'core_entry_stale',
        detail:
          `Core 产物与当前源码候选不一致（产物指纹 ${manifest.sourceFingerprint.slice(0, 12)}…，`
          + `源码指纹 ${current.fingerprint.slice(0, 12)}…，源码 ${current.fileCount} 个文件）。请执行 npm run build:core。`,
        manifest,
        verifiedFiles,
      };
    }
  }
  return { ok: true, code: null, detail: null, manifest, verifiedFiles };
}

