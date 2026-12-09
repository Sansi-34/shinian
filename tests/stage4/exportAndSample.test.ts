/**
 * 阶段四体验与性能打磨专项测试：
 *  - 新手体验样本幂等安装、记忆候选不自动激活、避让用户日记、精确一键清除（绝不伤及用户数据）；
 *  - 全库 Markdown Vault ZIP 导出（真实解包验 SHA-256、防密钥/凭据泄露、防已删记录隐私复活）；
 *  - 前端路由级懒加载与 Vite 分包护栏。
 *
 * 严格隔离：所有数据库与密钥位于 os.tmpdir() 下唯一目录，绝不触碰仓库 db/ 或 backups/。
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const TEST_ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shinian-stage4-'));
const CONTROL_DB = path.join(TEST_ROOT, 'control.sqlite');
const TENANT_DB = path.join(TEST_ROOT, 'tenant.sqlite');
const RESOURCE_DIR = path.join(TEST_ROOT, 'resources');
const BACKUP_DIR = path.join(TEST_ROOT, 'backups');
const MASTER_KEY_FILE = path.join(TEST_ROOT, 'master.key');
const MASTER_KEY_HEX = randomBytes(32).toString('hex');
fs.mkdirSync(RESOURCE_DIR, { recursive: true });
fs.mkdirSync(BACKUP_DIR, { recursive: true });
fs.writeFileSync(MASTER_KEY_FILE, MASTER_KEY_HEX, 'utf8');

process.env.SHINIAN_TEST_MODE = '1';
process.env.SHINIAN_TEST_ROOT = TEST_ROOT;
process.env.SHINIAN_CONTROL_DB = CONTROL_DB;
process.env.SHINIAN_TENANT_DB = TENANT_DB;
process.env.DATABASE_URL = TENANT_DB;
process.env.SHINIAN_RESOURCE_DIR = RESOURCE_DIR;
process.env.SHINIAN_BACKUP_DIR = BACKUP_DIR;
process.env.SHINIAN_MASTER_KEY_FILE = MASTER_KEY_FILE;

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const dbMod = await import('../../src/db/db.ts');
const sampleMod = await import('../../src/server/sampleSeedService.ts');
const mdVaultMod = await import('../../src/server/markdownVaultExport.ts');
const diaryMod = await import('../../src/server/diaryService.ts');

const { sqlite, defaultTenant, runWithTenant, closeAllDatabases } = dbMod;
const withDb = <T>(fn: () => T): T => runWithTenant(defaultTenant, fn);
const { getSampleSeedStatus, installSampleSeed, clearSampleSeed } = sampleMod;
const { generateMarkdownVaultExport, MARKDOWN_VAULT_FORMAT } = mdVaultMod;

after(() => {
  try {
    closeAllDatabases();
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

/** 最小 ZIP 解析器（验证 createZip 产物真实可解压且每个条目完整无损）。 */
function unpackZip(zip: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 4 <= zip.length) {
    const sig = zip.readUInt32LE(offset);
    if (sig !== 0x04034b50) break;
    const method = zip.readUInt16LE(offset + 8);
    const compSize = zip.readUInt32LE(offset + 18);
    const nameLen = zip.readUInt16LE(offset + 26);
    const extraLen = zip.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const name = zip.subarray(nameStart, nameStart + nameLen).toString('utf8');
    const comp = zip.subarray(dataStart, dataStart + compSize);
    const plain = method === 8 ? inflateRawSync(comp) : Buffer.from(comp);
    entries.set(name, plain);
    offset = dataStart + compSize;
  }
  return entries;
}

test('S01 空工作空间初始无体验样本且可合法导出空 Markdown Vault', () =>
  withDb(() => {
    const st = getSampleSeedStatus();
    assert.equal(st.installed, false);
    assert.equal(st.totalRecords, 0);

    const exported = generateMarkdownVaultExport();
    assert.match(exported.filename, /^shinian-markdown-vault-\d{8}-\d{6}\.zip$/);
    const unpacked = unpackZip(exported.zip);
    assert.equal(unpacked.has('README.md'), true);
    assert.equal(unpacked.has('manifest.json'), true);
  }));

test('S02 installSampleSeed 幂等写入完整链路样本，且长期记忆样本严格为未激活候选态', () =>
  withDb(() => {
    const first = installSampleSeed('Asia/Shanghai');
    assert.equal(first.alreadyInstalled, false);
    assert.equal(first.status.installed, true);
    assert.equal(first.status.counts.topics, 2);
    assert.equal(first.status.counts.thoughts, 3);
    assert.equal(first.status.counts.experiences, 1);
    assert.equal(first.status.counts.attempts, 3);
    assert.equal(first.status.counts.diaries, 1);
    assert.equal(first.status.counts.memories, 1);
    assert.equal(first.status.counts.plans, 1);
    assert.equal(first.status.counts.schedules, 1);

    // 核实记忆样本严守不自动激活红线
    const mem = sqlite
      .prepare(`SELECT status, enabled, verification_status FROM memories WHERE id = 'sample_v1_mem_1'`)
      .get() as { status: string; enabled: number; verification_status: string };
    assert.equal(mem.status, 'candidate');
    assert.equal(mem.enabled, 0);
    assert.equal(mem.verification_status, 'unverified');

    // 核实安装样本后成长日记 API 列表与详情可正常水合（含 experience: 来源，零 500）
    const listedDiaries = diaryMod.listDiaries({ scopeType: 'daily', limit: 100 });
    assert.ok(listedDiaries.items.length >= 1, '应通过 listDiaries 正常读取样本成长日记');
    const sampleDiary = listedDiaries.items.find((d) => d.id === 'sample_v1_diary_1');
    assert.ok(sampleDiary, '样本成长日记必须出现在 listDiaries 结果中');
    assert.ok(sampleDiary.sources.some((s) => s.sourceRef === 'experience:sample_v1_cap_exp_1' && s.sourceStatus === 'active'));
    const fetchedSampleDiary = diaryMod.getDailyDiary(sampleDiary.dateKey);
    assert.ok(fetchedSampleDiary && fetchedSampleDiary.id === 'sample_v1_diary_1');

    // 再次调用必须完全幂等
    const second = installSampleSeed('Asia/Shanghai');
    assert.equal(second.alreadyInstalled, true);
    assert.equal(second.insertedCount, 0);
  }));

test('S03 保护用户真实数据：样本日记避开已有用户日记，clearSampleSeed 绝不误删用户记录', () =>
  withDb(() => {
    clearSampleSeed();
    const now = Date.now();
    // 先写入用户的真实念头与今天日记
    sqlite
      .prepare(`INSERT INTO captures (id, kind, raw_text, revision, created_at, updated_at) VALUES (?, 'thought', ?, 1, ?, ?)`)
      .run('user_real_cap_01', '这是用户自己的真实念头，绝对不能被清除样本误删。', now, now);

    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(now));
    diaryMod.confirmDailyDiary(today, {
      bodyMarkdown: '这是用户自己今天写的真实成长日记正文。',
      userReflection: '真实感悟',
      timezone: 'Asia/Shanghai',
    });

    // 安装样本
    const installed = installSampleSeed('Asia/Shanghai');
    assert.equal(installed.status.installed, true);
    assert.equal(installed.status.counts.diaries, 1);

    // 确认用户今天的日记完好无损，样本自动写到了不同日期
    const userToday = diaryMod.getDailyDiary(today);
    assert.equal(userToday?.bodyMarkdown, '这是用户自己今天写的真实成长日记正文。');
    const sampleDiaryRow = sqlite
      .prepare(`SELECT period_key FROM growth_diaries WHERE id = 'sample_v1_diary_1'`)
      .get() as { period_key: string };
    assert.notEqual(sampleDiaryRow.period_key, today, '样本日记必须避让用户今天已有日记');

    // 一键清除样本
    const cleared = clearSampleSeed();
    assert.equal(cleared.cleared, true);
    assert.equal(cleared.status.installed, false);
    assert.equal(cleared.status.totalRecords, 0);

    // 确认用户的真实念头与今日日记 100% 完好
    const userCap = sqlite.prepare(`SELECT raw_text FROM captures WHERE id = 'user_real_cap_01'`).get() as { raw_text: string } | undefined;
    assert.equal(userCap?.raw_text, '这是用户自己的真实念头，绝对不能被清除样本误删。');
    assert.equal(diaryMod.getDailyDiary(today)?.bodyMarkdown, '这是用户自己今天写的真实成长日记正文。');
  }));

test('S04 全库 Markdown Vault 导出：真实解压校验 9 大类内容、相对双链与 manifest SHA-256 逐文件自洽', () =>
  withDb(() => {
    installSampleSeed('Asia/Shanghai');
    const result = generateMarkdownVaultExport();
    const unpacked = unpackZip(result.zip);

    assert.equal(unpacked.size, result.fileCount);
    const readme = unpacked.get('README.md')?.toString('utf8') ?? '';
    assert.ok(readme.includes('拾念 SHINIAN · 全库 Markdown Vault 导出'));
    assert.ok(readme.includes(MARKDOWN_VAULT_FORMAT));

    const manifestRaw = unpacked.get('manifest.json')?.toString('utf8') ?? '';
    const manifest = JSON.parse(manifestRaw) as {
      format: string;
      fileCount: number;
      excluded: string[];
      files: Array<{ path: string; bytes: number; sha256: string }>;
    };
    assert.equal(manifest.format, MARKDOWN_VAULT_FORMAT);
    assert.ok(manifest.excluded.includes('master_key'));
    assert.ok(manifest.excluded.includes('ai_settings'));

    // 逐文件核验 SHA-256 与字节数
    for (const entry of manifest.files) {
      const buf = unpacked.get(entry.path);
      assert.ok(buf, `ZIP 缺少 manifest 中登记的文件：${entry.path}`);
      assert.equal(buf.length, entry.bytes);
      const actualSha = createHash('sha256').update(buf).digest('hex');
      assert.equal(actualSha, entry.sha256, `文件 SHA-256 校验失败：${entry.path}`);
    }

    const paths = [...unpacked.keys()];
    assert.ok(paths.some((p) => p.startsWith('01-念头/')));
    assert.ok(paths.some((p) => p.startsWith('02-实践/')));
    assert.ok(paths.some((p) => p.startsWith('03-经验/')));
    assert.ok(paths.some((p) => p.startsWith('04-主题/')));
    assert.ok(paths.some((p) => p.startsWith('05-成长日记/')));
    assert.equal(unpacked.has('06-长期记忆/INDEX.md'), true);
    assert.ok(paths.some((p) => p.startsWith('07-计划/')));
    assert.equal(unpacked.has('08-日程与资料/日程清单.md'), true);
  }));

test('S05 防密钥与敏感凭据泄露：全库 Markdown 导出绝不包含 AI 凭据密文或主密钥', () =>
  withDb(() => {
    const secretMarker = 'SECRET_CIPHER_TOKEN_NEVER_EXPORT_987654';
    const now = Date.now();
    sqlite
      .prepare(
        `INSERT OR REPLACE INTO ai_settings (
          id, name, base_url, model_id, api_key_ciphertext, api_key_fingerprint, enabled, allow_local, config_version, created_at, updated_at
        ) VALUES ('default', 'test', 'https://api.example.com/v1', 'gpt-test', ?, 'fp_test_987654', 1, 0, 1, ?, ?)`,
      )
      .run(secretMarker, now, now);

    const result = generateMarkdownVaultExport();
    const unpacked = unpackZip(result.zip);
    for (const [filePath, buf] of unpacked.entries()) {
      const text = buf.toString('utf8');
      assert.equal(text.includes(secretMarker), false, `${filePath} 绝不能泄露 ai_settings 密文`);
      assert.equal(text.includes(MASTER_KEY_HEX), false, `${filePath} 绝不能泄露主密钥`);
    }
  }));

test('S06 防隐私复活：原始记录删除后，全库 Markdown 导出中的成长日记绝不回显已删原文', () =>
  withDb(() => {
    const now = Date.now();
    const sensitiveText = '高度私密原始念头文本_MUST_BE_PURGED_7711';
    sqlite
      .prepare(`INSERT INTO captures (id, kind, raw_text, revision, created_at, updated_at) VALUES (?, 'thought', ?, 1, ?, ?)`)
      .run('cap_privacy_test_1', sensitiveText, now, now);

    diaryMod.confirmDailyDiary('2026-11-11', {
      bodyMarkdown: '2026-11-11 日记正文（不含已删私密句）。',
      timezone: 'Asia/Shanghai',
      sources: [
        {
          sourceRef: 'capture:cap_privacy_test_1',
          epistemicKind: 'fact',
          excerptSnapshot: sensitiveText,
          titleSnapshot: '私密标题',
        },
      ],
    });

    // 硬删除原始念头，触发 0028 删除清洗触发器
    sqlite.prepare(`DELETE FROM captures WHERE id = 'cap_privacy_test_1'`).run();

    const result = generateMarkdownVaultExport();
    const unpacked = unpackZip(result.zip);
    const diaryFile = [...unpacked.entries()].find(([p]) => p.includes('2026-11-11'));
    assert.ok(diaryFile, '应导出 2026-11-11 成长日记');
    const diaryText = diaryFile[1].toString('utf8');
    assert.equal(diaryText.includes(sensitiveText), false, '已删除原始记录的摘录绝不可在导出中复活');
    assert.ok(diaryText.includes('原始记录已删除，摘录已清除'));
  }));

test('S07 前端路由级懒加载与 Vite 分包护栏校验', () => {
  const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'client', 'App.tsx'), 'utf8');
  const viteSrc = fs.readFileSync(path.join(REPO_ROOT, 'vite.config.ts'), 'utf8');
  for (const page of ['HomeV2Page', 'GraphV2Page', 'GrowthDiaryV2Page', 'SettingsV2Page', 'MemoriesV2Page']) {
    assert.ok(appSrc.includes(`const ${page} = lazy(`), `App.tsx 必须对 ${page} 做路由级懒加载`);
  }
  assert.ok(appSrc.includes('<Suspense '), 'App.tsx 必须使用 Suspense 包裹懒加载路由');
  assert.ok(viteSrc.includes('vendor-graph'), 'vite.config.ts 必须独立拆包 vendor-graph（Cytoscape）');
  assert.ok(viteSrc.includes('vendor-react'), 'vite.config.ts 必须独立拆包 vendor-react');
});
