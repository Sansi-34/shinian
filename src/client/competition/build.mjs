import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, version as viteVersion } from 'vite';
import { applyCompetitionOverlay } from './overlays.mjs';

const root = realpathSync(fileURLToPath(new URL('../../../', import.meta.url)));
const client = path.join(root, 'src', 'client');
const contest = path.join(client, 'competition');
const submission = path.join(root, 'output', 'qoder-submission');
const site = path.join(submission, 'site');
const release = process.argv[2];
if (!/^COMP-002\.\d+$/.test(release ?? '')) throw new Error('Usage: node src/client/competition/build.mjs COMP-002.1');

for (const directory of [path.dirname(submission), submission, site]) {
  if (existsSync(directory) && realpathSync(directory) !== directory) throw new Error(`Unexpected directory target: ${directory}`);
  mkdirSync(directory, { recursive: true });
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const portablePath = (p) => p.split(path.sep).join('/');
const scan = (base, files) => [...files].sort().map((file) => {
  const bytes = readFileSync(path.join(base, file));
  return { path: file, bytes: bytes.length, sha256: sha256(bytes) };
});
const digest = (files) => sha256(files.map((file) => `${file.sha256}  ${file.path}\n`).join(''));
const relation = (id) => portablePath(path.relative(client, id.split('?')[0]));
const isClient = (name) => !name.startsWith('../') && !name.includes(':') && !name.includes('\0');
const relative = (file) => portablePath(path.relative(root, file));
const sourceFiles = new Set(['package.json', 'package-lock.json', ...['index.html', 'build.mjs', 'overlays.mjs'].map((name) => relative(path.join(contest, name)))]);
const usedHashes = new Map();
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const head = git('rev-parse', 'HEAD');
const originMain = git('rev-parse', '--verify', 'refs/remotes/origin/main');
const toShanghai = (time) => new Date(time.getTime() + 8 * 60 * 60 * 1000).toISOString().replace('Z', '+08:00');
const startedAt = new Date();

await build({
  root: contest,
  configFile: false,
  envDir: false,
  envPrefix: 'SHINIAN_COMPETITION_PUBLIC_',
  publicDir: false,
  base: './',
  define: {
    'import.meta.env.VITE_SHINIAN_STANDALONE': '"1"',
    'import.meta.env.COMPETITION_VERSION': JSON.stringify(release),
  },
  esbuild: { jsx: 'automatic' },
  plugins: [{
    name: 'shinian-competition',
    enforce: 'pre',
    resolveId(id, importer) {
      if (id === './standalone' && importer && relation(importer) === 'api.ts') return path.join(contest, 'adapter.ts');
      return null;
    },
    transformIndexHtml: { order: 'pre', handler: (html) => html.replace('%COMPETITION_VERSION%', release) },
    transform(code, id) {
      const name = relation(id);
      if (!isClient(name) || !/\.(?:ts|tsx|css)$/.test(name)) return null;
      const file = `src/client/${name}`;
      sourceFiles.add(file);
      usedHashes.set(file, sha256(readFileSync(path.join(root, file))));
      if (!/\.tsx?$/.test(name)) return null;
      const updated = applyCompetitionOverlay(code.replace(/\r\n/g, '\n'), name);
      return updated === null ? null : { code: updated, map: null };
    },
    generateBundle() {
      for (const id of this.getModuleIds()) {
        if (id.startsWith('\0') || !path.isAbsolute(id)) continue;
        const rel = relative(id.split('?')[0]);
        if (!rel.startsWith('src/client/') && !rel.startsWith('node_modules/')) {
          throw new Error(`Unexpected module outside client and dependencies: ${rel}`);
        }
      }
    },
  }],
  build: { outDir: site, emptyOutDir: true, sourcemap: false, target: 'es2022' },
});

const builtAt = new Date();
const sources = scan(root, sourceFiles);
for (const file of sources) {
  if (usedHashes.has(file.path) && usedHashes.get(file.path) !== file.sha256) throw new Error(`Source changed while building: ${file.path}`);
}
const artifacts = scan(site, readdirSync(site, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile()).map((entry) => portablePath(path.relative(site, path.join(entry.parentPath, entry.name)))));
if (!artifacts.every((file) => /^(?:index\.html|assets\/[\w-]+\.(?:js|css))$/.test(file.path))) {
  throw new Error('Unexpected file in static publishing directory.');
}
const html = readFileSync(path.join(site, 'index.html'), 'utf8');
if (!html.includes(`name="shinian-version" content="${release}"`) || !html.includes("connect-src 'none'")) {
  throw new Error('The release marker or static network policy is missing from index.html.');
}

const manifest = {
  version: release,
  product: '拾念 SHINIAN · Qoder 高校创造力大赛网页体验版',
  startedAt: toShanghai(startedAt),
  builtAt: toShanghai(builtAt),
  builtAtUtc: builtAt.toISOString(),
  sourceBaseline: { head, originMain, usesWorkingTree: true },
  toolchain: { node: process.version, vite: viteVersion },
  digestFormat: 'SHA-256 of UTF-8 lines "<lowercase file SHA-256><two spaces><relative POSIX path><LF>", sorted by path.',
  source: { root: 'repository root', sha256: digest(sources), files: sources },
  build: { root: 'site/', sha256: digest(artifacts), files: artifacts },
  features: {
    interactive: ['V2 首页与统一输入框', '念头保存与检索', '主题及关联实践', '经验及依据', '知识网络', '浏览器记忆管理与开关', '手动日程', '五步体验与公开版本'],
    simulated: ['AI 伙伴的本地规则答复与来源', '预置校园河道样例与观察方法卡', '成长日记的素材勾选、模板草稿、编辑与本地确认'],
    planned: ['正式成长日记与成长事件模型', '受控接入的 Personal Agent', '本地优先开源桌面产品'],
  },
};
writeFileSync(path.join(submission, 'VERSION.json'), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`${release} ${manifest.builtAt}\nSource SHA-256 ${manifest.source.sha256}\nBuild SHA-256 ${manifest.build.sha256}`);
