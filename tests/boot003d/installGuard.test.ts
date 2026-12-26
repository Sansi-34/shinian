import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { buildManifest, compileGuard, resolveSevenZip } from '../../desktop/installer/buildGuard.mjs';
import { cleanupTempRoots, ensureDir, makeTempRoot, writeTextFile } from './helpers.js';

after(cleanupTempRoots);
const windows = process.platform === 'win32' && process.arch === 'x64';
const uninstaller = 'Uninstall Shinian.exe';
const sha = (input: string | Buffer) => createHash('sha256').update(input).digest('hex');
const digest = (file: string) => sha(fs.readFileSync(file));
const read = (name: string) => fs.readFileSync(name, 'utf8');

function compileTinyPe(outputPath: string, productName: string, waitStdin = false) {
  const csc = path.join(process.env.SystemRoot!, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const dir = makeTempRoot('pe-fixture');
  const src = writeTextFile(path.join(dir, 'App.cs'), [
    'using System;',
    'using System.Reflection;',
    `[assembly: AssemblyProduct("${productName}")]`,
    'static class App {',
    '  static void Main() {',
    waitStdin ? '    Console.WriteLine("ready"); Console.Out.Flush(); Console.ReadLine();' : '',
    '  }',
    '}',
  ].join('\n'));
  execFileSync(csc, ['/nologo', waitStdin ? '/target:exe' : '/target:winexe', '/platform:x64', '/out:' + outputPath, src], {
    windowsHide: true,
    stdio: 'inherit',
  });
  return outputPath;
}

function createWindowsShortcut(lnkPath: string, targetPath: string, args = '') {
  execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    '$ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut($env:LNK_PATH); $s.TargetPath = $env:LNK_TARGET; $s.Arguments = $env:LNK_ARGS; $s.Save()',
  ], {
    windowsHide: true,
    env: { ...process.env, LNK_PATH: lnkPath, LNK_TARGET: targetPath, LNK_ARGS: args },
  });
}

function payload(root: string, version: string) {
  const dir = ensureDir(path.join(root, 'payload-' + version));
  writeTextFile(path.join(dir, 'shinian.exe'), 'exe-' + version);
  writeTextFile(path.join(dir, 'resources', 'app.asar'), 'asar-' + version);
  writeTextFile(path.join(dir, 'readme.txt'), 'unchanged');
  return dir;
}

test('安装清单来源是实际程序包，拒绝个人目录、密钥、数据库、卸载器和目录联接', async () => {
  const base = makeTempRoot();
  const dir = payload(base, '0.1.1');
  const list = await buildManifest(dir);
  assert.equal(list, [
    sha('unchanged') + '\treadme.txt',
    sha('asar-0.1.1') + '\tresources\\app.asar',
    sha('exe-0.1.1') + '\tshinian.exe',
    '',
  ].join('\n'));
  for (const rel of ['DATA/user', 'App-Data/key', '.shinian/file', 'backups/previous',
    'resources/tenant.sqlite-wal', 'resources/master.key', 'resources/.env.local', uninstaller]) {
    const sample = payload(makeTempRoot(), '0.1.1');
    writeTextFile(path.join(sample, rel), 'must-not-ship');
    await assert.rejects(buildManifest(sample), /Unsafe installer entry/);
  }
  const link = path.join(dir, 'linked');
  fs.symlinkSync(ensureDir(path.join(base, 'outside')), link, 'junction');
  try { await assert.rejects(buildManifest(dir), /Unsafe installer entry/); }
  finally { fs.unlinkSync(link); }
  fs.unlinkSync(path.join(dir, 'shinian.exe'));
  await assert.rejects(buildManifest(dir), /Missing installer entry/);
});

test('安装与卸载均走独立的受控入口，禁止调用旧版卸载段或按目录递归清除', () => {
  const config = read('electron-builder.yml');
  const script = read('desktop/installer.nsi') + '\n' + read('desktop/installer.nsh');
  assert.match(config, /^\s*script:\s*desktop\/installer\.nsi\s*$/m);
  assert.match(config, /^\s*include:\s*desktop\/installer\.nsh\s*$/m);
  assert.match(config, /^\s*deleteAppDataOnUninstall:\s*false\s*$/m);
  assert.match(script, /RequestExecutionLevel user/);
  assert.match(script, /!insertmacro runGuard "install"/);
  assert.match(script, /!insertmacro runGuard "remove"/);
  assert.doesNotMatch(script, /uninstallOldVersion|installSection\.nsh|RMDir\s+\/r|Delete\s+\/REBOOTOK|--delete-app-data/i);
});

const reg = (args: string[]) => spawnSync('reg.exe', args, { windowsHide: true, encoding: 'utf8' });
function scenario(t: TestContext) {
  const home = makeTempRoot('拾念安装 测试');
  const dest = path.join(home, '中文 路径');
  const guid = randomUUID();
  const appKey = 'HKCU\\Software\\' + guid;
  const unKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\' + guid;
  for (const key of [appKey, unKey]) assert.equal(reg(['query', key]).status, 1);
  t.after(() => {
    for (const key of [appKey, unKey]) {
      if (reg(['query', key]).status === 0) execFileSync('reg.exe', ['delete', key, '/f'], { windowsHide: true });
      assert.equal(reg(['query', key]).status, 1);
    }
  });
  async function build(version: string) {
    const dir = payload(home, version);
    const exe = path.join(home, 'guard-' + version + '.exe');
    const manifest = await buildManifest(dir);
    const id = sha(guid + '\n' + version + '\n' + manifest);
    await compileGuard(exe, manifest, guid, version);
    const un = writeTextFile(path.join(dir, uninstaller), 'uninstall-' + version);
    const reason = path.join(home, 'reason.txt');
    function run(action: 'install' | 'remove', expected = 0, target = dest, source = action === 'install' ? dir : un) {
      if (fs.existsSync(reason)) fs.unlinkSync(reason);
      const result = spawnSync(exe, [action, target, source], { windowsHide: true, timeout: 30_000 });
      assert.ifError(result.error);
      const message = fs.existsSync(reason) ? fs.readFileSync(reason, 'utf16le') : '';
      assert.equal(result.status, expected, action + ' ' + version + ' ' + message);
      if (expected) assert.ok(message);
      return message;
    }
    return { run, un, dir, id, manifest };
  }
  return { home, dest, appKey, unKey, build };
}

test('Windows 助手实测升级、降级拒绝、文件归属、卸载与同目录重装', { skip: !windows }, async t => {
  const { home, dest, appKey, unKey, build } = scenario(t);
  const first = await build('0.1.1');
  const second = await build('0.1.2');
  const sentinels = ['data/.shinian/tenant.sqlite', 'data/.shinian/attachments/笔记.pdf',
    'app-data/keystore/demo.key.enc', 'app-data/app-config.json', '我的文件.txt', 'resources/自建/note.md'];
  for (const name of sentinels) writeTextFile(path.join(dest, name), name);
  const check = () => {
    for (const name of sentinels) assert.equal(read(path.join(dest, name)), name);
  };
  const exe = path.join(dest, 'shinian.exe');
  const asar = path.join(dest, 'resources', 'app.asar');
  const manual = path.join(dest, 'readme.txt');
  writeTextFile(exe, 'personal file');
  assert.match(first.run('install', 1), /同名文件/);
  assert.equal(read(exe), 'personal file');
  fs.unlinkSync(exe);
  first.run('install');
  first.run('install');
  assert.match(second.run('install', 1, path.join(home, '另一目录')), /原目录升级/);
  assert.equal(fs.existsSync(path.join(home, '另一目录')), false);
  const archive = path.join(second.dir, 'resources', 'app.asar');
  fs.writeFileSync(archive, 'bad');
  assert.match(second.run('install', 1), /校验失败/);
  assert.equal(read(exe), 'exe-0.1.1');
  assert.equal(read(asar), 'asar-0.1.1');
  fs.writeFileSync(archive, 'asar-0.1.2');
  second.run('install');
  check();
  assert.equal(read(exe), 'exe-0.1.2');
  assert.equal(read(asar), 'asar-0.1.2');
  const previous = fs.readdirSync(dest).filter(name => name.startsWith('Shinian-previous-'));
  assert.equal(previous.length, 1);
  const backup = path.join(dest, previous[0]);
  assert.equal(read(path.join(backup, '0.bak')), 'exe-0.1.1');
  assert.ok(read(path.join(backup, 'files.tsv')).includes(sha('asar-0.1.1')));
  assert.match(first.run('install', 1), /降级/);
  assert.match(first.run('remove', 1), /降级/);
  assert.match(second.run('remove', 1, dest, first.un), /不匹配/);
  assert.equal(read(exe), 'exe-0.1.2');
  writeTextFile(manual, 'user changes');
  second.run('remove');
  check();
  assert.equal(read(manual), 'user changes');
  assert.equal(fs.existsSync(exe) || fs.existsSync(asar) || fs.existsSync(path.join(dest, uninstaller)), false);
  for (const key of [appKey, unKey]) assert.equal(reg(['query', key]).status, 1);
  assert.match(second.run('install', 1), /同名文件/);
  fs.renameSync(manual, path.join(dest, '我的副本.txt'));
  second.run('install');
  check();
  second.run('remove');
  check();
});

test('Windows 助手拒绝工作空间、目录联接、被替换的卸载器与运行中程序，保持原文件', { skip: !windows }, async t => {
  const { home, dest, build } = scenario(t);
  const first = await build('0.1.1');
  const outside = ensureDir(path.join(home, '外部'));
  const personal = writeTextFile(path.join(outside, 'app.asar'), 'must stay');
  ensureDir(path.join(outside, '.shinian'));
  assert.match(first.run('install', 1, path.join(outside, 'app')), /工作空间/);
  assert.match(first.run('install', 1, path.join(outside, '.shinian', 'app')), /程序文件夹/);
  ensureDir(dest);
  for (const leaf of ['data', 'app-data', 'resources']) {
    const link = path.join(dest, leaf);
    fs.symlinkSync(outside, link, 'junction');
    try { assert.match(first.run('install', 1), /目录联接/); }
    finally { fs.unlinkSync(link); }
  }
  first.run('install');
  const own = path.join(dest, 'resources');
  fs.renameSync(own, path.join(dest, 'parked'));
  fs.symlinkSync(outside, own, 'junction');
  try { assert.match(first.run('remove', 1), /目录联接/); }
  finally { fs.unlinkSync(own); }
  fs.renameSync(path.join(dest, 'parked'), own);
  assert.equal(read(personal), 'must stay');
  const installedUninstaller = path.join(dest, uninstaller);
  fs.writeFileSync(installedUninstaller, 'foreign');
  assert.match(first.run('remove', 1), /被替换/);
  assert.equal(read(installedUninstaller), 'foreign');
  fs.copyFileSync(first.un, installedUninstaller);
  const exe = path.join(dest, 'shinian.exe');
  const lock = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '$f=[IO.File]::Open($env:TEST_LOCK_FILE,"Open","Read","None"); try { [Console]::WriteLine("locked"); [Console]::ReadLine() } finally { $f.Dispose() }'],
    { windowsHide: true, env: { ...process.env, TEST_LOCK_FILE: exe }, timeout: 30_000 });
  const done = once(lock, 'exit');
  try {
    const [signal] = await Promise.race([once(lock.stdout, 'data'), done]);
    assert.match(String(signal), /locked/);
    assert.match(first.run('remove', 1), /文件占用/);
    assert.match(first.run('install', 1), /文件占用/);
  } finally {
    lock.stdin.end('\n');
    await done;
  }
  assert.equal(read(exe), 'exe-0.1.1');
  first.run('remove');
});

test('Windows 中断恢复只使用内嵌清单，拒绝跨包、跨目录、已变化的恢复目标', { skip: !windows }, async t => {
  const { dest, home, build, appKey } = scenario(t);
  const current = await build('0.1.1');
  const next = await build('0.1.2');
  current.run('install');
  const id = randomUUID().replaceAll('-', '');
  const work = ensureDir(path.join(dest, 'Shinian-previous-' + id));
  const exe = path.join(dest, 'shinian.exe');
  const user = writeTextFile(path.join(dest, 'data', '留存.txt'), 'unchanged');
  const saved = path.join(work, '0.bak');
  fs.renameSync(exe, saved);
  const journal = [dest, next.id, id, 'install', 'moving', digest(next.un), '0,' + digest(saved)].join('|');
  execFileSync('reg.exe', ['add', appKey, '/v', 'ShinianPending', '/d', journal, '/f'], { windowsHide: true });
  assert.match(current.run('install', 1), /上一次/);
  assert.match(next.run('install', 1, path.join(home, '其他')), /上一次/);
  writeTextFile(exe, 'user replacement');
  assert.match(next.run('install', 1), /保留原件/);
  assert.equal(read(exe), 'user replacement');
  assert.equal(read(saved), 'exe-0.1.1');
  fs.writeFileSync(exe, 'exe-0.1.2');
  next.run('install');
  assert.equal(read(exe), 'exe-0.1.2');
  assert.equal(read(user), 'unchanged');
  assert.equal(fs.existsSync(work), false);
  assert.equal(reg(['query', appKey, '/v', 'ShinianPending']).status, 1);
  next.run('remove');
  assert.equal(read(user), 'unchanged');
});

for (const action of ['install', 'remove'] as const) {
  test('Windows ' + action + ' 只移走主程序后中断，未移动的文件被修改仍能还原主程序并解除挂起', { skip: !windows }, async t => {
    const { dest, build, appKey } = scenario(t);
    const current = await build('0.1.1');
    const next = action === 'install' ? await build('0.1.2') : current;
    current.run('install');
    const exe = path.join(dest, 'shinian.exe');
    const note = path.join(dest, 'readme.txt');
    const id = randomUUID().replaceAll('-', '');
    const work = ensureDir(path.join(dest, 'Shinian-previous-' + id));
    if (action === 'install') {
      fs.writeFileSync(note, 'previous note');
      for (const [index, name] of ['shinian.exe', 'readme.txt'].entries()) {
        fs.copyFileSync(path.join(next.dir, name), path.join(work, index + '.new'));
      }
    }
    const changes = '0,' + digest(exe) + ';1,' + digest(note);
    const journal = [dest, next.id, id, action, 'moving', digest(next.un), changes].join('|');
    execFileSync('reg.exe', ['add', appKey, '/v', 'ShinianPending', '/d', journal, '/f'], { windowsHide: true });
    fs.renameSync(exe, path.join(work, '0.bak'));
    fs.writeFileSync(note, 'external edit');
    assert.match(next.run(action, 1), /已恢复/);
    assert.equal(read(exe), 'exe-0.1.1');
    assert.equal(read(note), 'external edit');
    assert.equal(fs.existsSync(work), false);
    assert.equal(reg(['query', appKey, '/v', 'ShinianPending']).status, 1);
    current.run('remove');
    assert.equal(read(note), 'external edit');
  });
}

test('Windows 升级写入索引中断时只清理本次索引及其截断前缀，保留用户文件', { skip: !windows }, async t => {
  const { dest, build, appKey } = scenario(t);
  const current = await build('0.1.1');
  current.run('install');
  const exe = path.join(dest, 'shinian.exe');
  const header = 'Backup\tSHA256\tKind\tOriginal\r\n';
  for (const [name, body, preserve] of [
    ['files.tsv', '', false], ['files.tsv', header, false],
    ['files.tsv', '\ufeff' + header + '0.bak\t' + digest(exe).slice(0, 11), false],
    ['files.tsv', header + 'my own file', true], ['files.tsv', 'notes', true], ['files.tsv', 'Backup', true],
    ['files.tsv.tmp', '\ufeff' + header + '0.bak\t', false], ['files.tsv.tmp', 'private notes', true],
  ] as const) {
    const id = randomUUID().replaceAll('-', '');
    const work = ensureDir(path.join(dest, 'Shinian-previous-' + id));
    const journal = [dest, current.id, id, 'install', 'moving', digest(current.un), '0,' + digest(exe)].join('|');
    fs.renameSync(exe, path.join(work, '0.bak'));
    const index = writeTextFile(path.join(work, name), body);
    execFileSync('reg.exe', ['add', appKey, '/v', 'ShinianPending', '/d', journal, '/f'], { windowsHide: true });
    current.run('install');
    assert.equal(fs.existsSync(work), preserve, name + ' ' + body);
    if (preserve) assert.equal(read(index), body);
    assert.equal(read(exe), 'exe-0.1.1');
  }
  current.run('remove');
});

test('Windows 部分移动后遇到外部独占锁，先还原入口，保留被锁定的未移动文件', { skip: !windows }, async t => {
  const { dest, build, appKey } = scenario(t);
  const current = await build('0.1.1');
  current.run('install');
  const exe = path.join(dest, 'shinian.exe');
  const note = path.join(dest, 'readme.txt');
  const id = randomUUID().replaceAll('-', '');
  const work = ensureDir(path.join(dest, 'Shinian-previous-' + id));
  const changes = '0,' + digest(exe) + ';1,' + digest(note);
  const journal = [dest, current.id, id, 'remove', 'moving', digest(current.un), changes].join('|');
  execFileSync('reg.exe', ['add', appKey, '/v', 'ShinianPending', '/d', journal, '/f'], { windowsHide: true });
  fs.renameSync(exe, path.join(work, '0.bak'));
  const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '$f=[IO.File]::Open($env:TEST_LOCK_FILE,"Open","Read","None"); try { [Console]::WriteLine("locked"); [Console]::ReadLine() } finally { $f.Dispose() }'],
  { windowsHide: true, env: { ...process.env, TEST_LOCK_FILE: note } });
  const stopped = once(holder, 'exit');
  try {
    assert.match(String((await once(holder.stdout, 'data'))[0]), /locked/);
    assert.match(current.run('remove', 1), /已恢复/);
    assert.equal(read(exe), 'exe-0.1.1');
    assert.equal(reg(['query', appKey, '/v', 'ShinianPending']).status, 1);
  } finally {
    holder.stdin.end('\r\n');
    await stopped;
  }
  assert.equal(read(note), 'unchanged');
  current.run('remove');
});

test('Windows 新版卸载器丢失仅在原位安装记录和两个核心文件都匹配时修复', { skip: !windows }, async t => {
  const { dest, build, appKey } = scenario(t);
  const current = await build('0.1.1');
  const next = await build('0.1.2');
  current.run('install');
  const file = path.join(dest, uninstaller);
  fs.writeFileSync(file, 'not the uninstaller');
  assert.match(next.run('install', 1), /被替换/);
  fs.unlinkSync(file);
  assert.match(current.run('remove', 1), /卸载程序/);
  for (const name of ['shinian.exe', 'resources/app.asar']) {
    fs.writeFileSync(path.join(dest, name), 'modified');
    assert.match(next.run('install', 1), /校验/);
    assert.equal(fs.existsSync(file), false);
    fs.copyFileSync(path.join(current.dir, name), path.join(dest, name));
  }
  current.run('install');
  assert.equal(digest(file), digest(current.un));
  fs.unlinkSync(file);
  next.run('install');
  assert.equal(digest(file), digest(next.un));
  fs.unlinkSync(file);
  execFileSync('reg.exe', ['delete', appKey, '/v', 'ShinianCurrentHashes', '/f'], { windowsHide: true });
  assert.match(next.run('install', 1), /校验/);
  assert.equal(fs.existsSync(file), false);
});

test('Windows 卸载已提交时可续办，异常记录不删除备份或其他注册信息', { skip: !windows }, async t => {
  const { dest, build, appKey, unKey } = scenario(t);
  const current = await build('0.1.1');
  current.run('install');
  const doc = writeTextFile(path.join(dest, 'resources', '我的资料.txt'), 'personal');
  const key = writeTextFile(path.join(dest, 'app-data', 'keystore', 'demo.key.enc'), 'secret');
  const id = randomUUID().replaceAll('-', '');
  const dir = ensureDir(path.join(dest, 'Shinian-previous-' + id));
  const files = ['shinian.exe', 'readme.txt', 'resources/app.asar', uninstaller];
  const backups = files.map((name, i) => {
    const backup = path.join(dir, i + '.bak');
    fs.renameSync(path.join(dest, name), backup);
    return backup;
  });
  const pairs = backups.map((backup, i) => i + ',' + digest(backup));
  const save = (items: string[]) => {
    const record = [dest, current.id, id, 'remove', 'complete', digest(current.un), items.join(';')].join('|');
    execFileSync('reg.exe', ['add', appKey, '/v', 'ShinianPending', '/d', record, '/f'], { windowsHide: true });
  };
  for (const extra of ['100,' + sha('unknown'), pairs[0], '0,', '1,wrong', '../data,', '']) {
    save([...pairs, extra]);
    assert.match(current.run('install', 1), /恢复记录/);
    assert.deepEqual(backups.map((file, i) => i + ',' + digest(file)), pairs);
  }
  save(pairs);
  const custom = unKey + '\\Private';
  execFileSync('reg.exe', ['add', custom, '/v', 'Note', '/d', 'keep', '/f'], { windowsHide: true });
  fs.unlinkSync(backups[0]); // 已删除第一项，后续清理必须能够重入。
  current.run('install');
  assert.equal(fs.existsSync(dir), false);
  assert.equal(reg(['query', appKey, '/v', 'ShinianPending']).status, 1);
  assert.equal(read(path.join(dest, 'shinian.exe')), 'exe-0.1.1');
  current.run('remove');
  assert.equal(reg(['query', appKey]).status, 1);
  assert.equal(reg(['query', unKey, '/v', 'UninstallString']).status, 1);
  assert.match(reg(['query', custom, '/v', 'Note']).stdout, /keep/);
  assert.equal(read(doc), 'personal');
  assert.equal(read(key), 'secret');
});

test('Windows 快捷方式仅识别本目录、无参数的原入口，保留用户自定义链接', { skip: !windows }, async t => {
  const { home, dest, build } = scenario(t);
  const current = await build('0.1.1');
  current.run('install');
  const makeLink = (label: string, target: string, args: string) => {
    const link = path.join(home, label + '.lnk');
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:LINK_NAME); ' +
      '$s.TargetPath = $env:LINK_EXE; $s.Arguments = [string]$env:LINK_ARGS; $s.Save()'],
    { windowsHide: true, env: { ...process.env, LINK_NAME: link, LINK_EXE: target, LINK_ARGS: args } });
    return link;
  };
  const own = path.join(dest, 'shinian.exe');
  const links = [makeLink('原快捷方式', own, ''), makeLink('另一个目录', path.join(home, 'shinian.exe'), ''),
    makeLink('带参数', own, '--user-data-dir=other')];
  const check = () => links.map(link => spawnSync(path.join(home, 'guard-0.1.1.exe'),
    ['owns-link', dest, link], { windowsHide: true, timeout: 15_000 }).status);
  assert.deepEqual(check(), [0, 1, 1]);
  current.run('remove');
  assert.deepEqual(check(), [0, 1, 1]); // 卸载脚本会在移除 EXE 后判断链接目标。
});

test('Windows 7-Zip 解析优先使用官方工具链，不硬依赖未声明的传递包', { skip: !windows }, async () => {
  const sevenZip = await resolveSevenZip();
  assert.ok(fs.existsSync(sevenZip), 'resolveSevenZip 应定位到存在的 7-Zip 可执行文件');
});

test('Windows 路径规范化、app-data 子目录拦截、超长路径提示、SemVer 预发布与 _?= 自锁提示', { skip: !windows }, async t => {
  const { home, dest, build } = scenario(t);
  const rc1 = await build('0.1.1-rc.1');
  const rc2 = await build('0.1.1-rc.2');
  const stable = await build('0.1.1');

  // 尾部反斜杠与连续双斜杠经规范化后正常安装
  const doubleSlashDest = dest.slice(0, 3) + '\\' + dest.slice(3) + '\\';
  rc1.run('install', 0, doubleSlashDest);
  assert.equal(read(path.join(dest, 'shinian.exe')), 'exe-0.1.1-rc.1');

  // 预发布递增与正式版升级
  rc2.run('install');
  assert.equal(read(path.join(dest, 'shinian.exe')), 'exe-0.1.1-rc.2');
  assert.match(rc1.run('install', 1), /降级/);
  stable.run('install');
  assert.equal(read(path.join(dest, 'shinian.exe')), 'exe-0.1.1');
  assert.match(rc2.run('install', 1), /降级/);

  // 同步就地卸载 (_?= 使 $EXEPATH == $INSTDIR\Uninstall Shinian.exe) 必须给出明确提示而非误报文件占用
  assert.match(stable.run('remove', 1, dest, path.join(dest, uninstaller)), /_\?=/);

  // 卸载清理后验证边界拦截：盘符根、app-data\sub 与超长路径
  stable.run('remove');
  assert.match(stable.run('install', 1, 'C:\\'), /独立程序文件夹/);
  writeTextFile(path.join(dest, 'app-data', 'app-config.json'), '{}');
  assert.match(stable.run('install', 1, path.join(dest, 'app-data', 'sub')), /app-data/);

  const longSeg = 'a'.repeat(50);
  const tooLongDest = path.join(home, longSeg, longSeg, longSeg, longSeg);
  assert.match(stable.run('install', 1, tooLongDest), /路径过长/);
});

test('Windows 0.1.0 兼容升级（含真 PE、elevate.exe、卸载器缺失原位修复与 HKLM 全用户阻断）', { skip: !windows }, async t => {
  const { home, dest, appKey, unKey, build } = scenario(t);
  const v011 = await build('0.1.1');
  const userDoc = writeTextFile(path.join(dest, '我的自放文档.txt'), 'keep-me');
  const elevate = writeTextFile(path.join(dest, 'resources', 'elevate.exe'), 'legacy-elevate');
  writeTextFile(path.join(dest, 'resources', 'app.asar'), 'asar-0.1.0');
  const legacyExe = path.join(dest, 'shinian.exe');
  const legacyUninstaller = path.join(dest, 'Uninstall shinian.exe');

  // 写入 0.1.0 HKCU 注册表（无 ShinianUninstallerSHA256 收据）
  execFileSync('reg.exe', ['add', appKey, '/v', 'InstallLocation', '/d', dest, '/f'], { windowsHide: true });
  execFileSync('reg.exe', ['add', unKey, '/v', 'DisplayVersion', '/d', '0.1.0', '/f'], { windowsHide: true });
  execFileSync('reg.exe', ['add', unKey, '/v', 'InstallLocation', '/d', dest, '/f'], { windowsHide: true });
  execFileSync('reg.exe', ['add', unKey, '/v', 'UninstallString', '/d', `"${legacyUninstaller}" /currentuser`, '/f'], { windowsHide: true });

  // 1) 伪造 ProductName != "Shinian" 必须拒绝
  compileTinyPe(legacyExe, 'OtherProduct');
  writeTextFile(legacyUninstaller, 'legacy-uninstaller');
  assert.match(v011.run('install', 1), /无法识别旧版拾念/);

  // 2) 真实 ProductName == "Shinian" 且卸载器被杀软误删缺失时，允许原位修复升级
  compileTinyPe(legacyExe, 'Shinian');
  fs.unlinkSync(legacyUninstaller);
  v011.run('install');
  assert.equal(read(legacyExe), 'exe-0.1.1');
  assert.equal(read(userDoc), 'keep-me');
  assert.equal(read(elevate), 'legacy-elevate');
  assert.ok(fs.existsSync(path.join(dest, uninstaller)));
  assert.equal(reg(['query', appKey, '/v', 'ShinianUninstallerSHA256']).status, 0);
  v011.run('remove');

  // 3) 联合编译测试驱动验证 HKLM 全用户 0.1.0 探测阻断（不篡改生产二进制）
  const hklmGuid = appKey.split('\\').at(-1)!;
  const manifest = v011.manifest;
  const hklmExe = path.join(home, 'guard-hklm-test.exe');
  const hklmSrc = writeTextFile(path.join(home, 'HklmHarness.cs'), [
    'using System;',
    'using Microsoft.Win32;',
    'internal static partial class InstallGuard {',
    '  public static int RunHklmProbe(string[] args) {',
    '    ReadRegistryValue = (hive, view, key, name) => {',
    '      if (hive == RegistryHive.LocalMachine && name == "InstallLocation") return Environment.GetEnvironmentVariable("TEST_MACHINE_ROOT") ?? @"C:\\Program Files\\Shinian";',
    '      return DefaultReadRegistryValue(hive, view, key, name);',
    '    };',
    '    return Main(args);',
    '  }',
    '}',
    'static class HarnessEntry {',
    '  static int Main(string[] args) { return InstallGuard.RunHklmProbe(args); }',
    '}',
  ].join('\n'));
  const csc = path.join(process.env.SystemRoot!, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const resFile = writeTextFile(path.join(home, 'hklm-payload.txt'), hklmGuid + '\n0.1.1\n' + manifest);
  execFileSync(csc, [
    '/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/codepage:65001', '/warnaserror+',
    '/main:HarnessEntry', '/out:' + hklmExe, '/resource:' + resFile + ',payload',
    path.resolve('desktop/installer/InstallGuard.cs'),
    path.resolve('desktop/installer/Transaction.cs'),
    hklmSrc,
  ], { windowsHide: true, stdio: 'inherit' });
  const hklmDest = path.join(home, 'hklm-target');
  const reasonFile = path.join(home, 'reason.txt');
  if (fs.existsSync(reasonFile)) fs.unlinkSync(reasonFile);
  const hklmRun = spawnSync(hklmExe, ['install', hklmDest, v011.dir], { windowsHide: true, timeout: 30_000 });
  assert.equal(hklmRun.status, 1);
  const hklmReason = fs.readFileSync(reasonFile, 'utf16le');
  assert.match(hklmReason, /管理员身份为所有用户安装/);
  assert.match(hklmReason, /C:\\Program Files\\Shinian/);
  assert.equal(fs.existsSync(hklmDest), false);
  v011.run('install', 0, hklmDest);
  const removeArgs = ['remove', hklmDest, v011.un];
  const overlap = spawnSync(hklmExe, removeArgs, {
    windowsHide: true, timeout: 30_000, env: { ...process.env, TEST_MACHINE_ROOT: hklmDest },
  });
  assert.equal(overlap.status, 1, 'HKLM 共用同一目录时必须阻断删除');
  assert.ok(fs.existsSync(path.join(hklmDest, 'shinian.exe')));
  const separate = spawnSync(hklmExe, removeArgs, {
    windowsHide: true, timeout: 30_000, env: { ...process.env, TEST_MACHINE_ROOT: path.join(home, 'other-users') },
  });
  assert.equal(separate.status, 0, 'HKLM 目录独立时允许卸载已验证的 HKCU 实例');
  assert.equal(fs.existsSync(path.join(hklmDest, 'shinian.exe')), false);
});

test('Windows 真实运行态 PE 占用、杀软瞬时锁退避重试、ReadOnly 属性与 %TEMP% 联接容错', { skip: !windows }, async t => {
  const { home, dest, build } = scenario(t);
  const v011 = await build('0.1.1');
  const v012 = await build('0.1.2');

  const copyTree = (srcDir: string, dstDir: string) => {
    ensureDir(dstDir);
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      const s = path.join(srcDir, entry.name);
      const d = path.join(dstDir, entry.name);
      if (entry.isDirectory()) copyTree(s, d);
      else fs.copyFileSync(s, d);
    }
  };

  // 1) %TEMP% 祖先为目录联接时 payload 正常安装；但 payload 内部目录联接必须被拒绝
  const realTemp = ensureDir(path.join(home, 'real-temp'));
  const linkedTemp = path.join(home, 'linked-temp');
  fs.symlinkSync(realTemp, linkedTemp, 'junction');
  try {
    const stagedInLink = ensureDir(path.join(realTemp, 'payload'));
    copyTree(v011.dir, stagedInLink);
    v011.run('install', 0, dest, path.join(linkedTemp, 'payload'));
    assert.equal(read(path.join(dest, 'shinian.exe')), 'exe-0.1.1');

    const badPayload = ensureDir(path.join(realTemp, 'bad-payload'));
    copyTree(v012.dir, badPayload);
    fs.unlinkSync(path.join(badPayload, 'resources', 'app.asar'));
    fs.rmdirSync(path.join(badPayload, 'resources'));
    const outside = ensureDir(path.join(home, 'outside-link'));
    fs.symlinkSync(outside, path.join(badPayload, 'resources'), 'junction');
    try {
      assert.match(v012.run('install', 1, dest, path.join(linkedTemp, 'bad-payload')), /目录联接/);
    } finally {
      fs.unlinkSync(path.join(badPayload, 'resources'));
    }
  } finally {
    fs.unlinkSync(linkedTemp);
  }

  // 2) 真实运行中的内存映射 PE 进程：只读共享 Hash() 会通过，必须精准命中 EnsureUnlocked 独占写拦截
  const runningDir = ensureDir(path.join(home, 'running-payload'));
  compileTinyPe(path.join(runningDir, 'shinian.exe'), 'Shinian', true);
  writeTextFile(path.join(runningDir, 'resources', 'app.asar'), 'asar-run');
  writeTextFile(path.join(runningDir, 'readme.txt'), 'unchanged');
  const runManifest = await buildManifest(runningDir);
  const runGuid = randomUUID();
  const runAppKey = 'HKCU\\Software\\' + runGuid;
  const runUnKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\' + runGuid;
  t.after(() => {
    for (const k of [runAppKey, runUnKey]) {
      if (reg(['query', k]).status === 0) execFileSync('reg.exe', ['delete', k, '/f'], { windowsHide: true });
    }
  });
  const runGuard = path.join(home, 'guard-run.exe');
  await compileGuard(runGuard, runManifest, runGuid, '0.1.1');
  const runUn = writeTextFile(path.join(runningDir, uninstaller), 'un-run');
  const runDest = path.join(home, 'running-dest');
  assert.equal(spawnSync(runGuard, ['install', runDest, runningDir], { windowsHide: true }).status, 0);
  const liveProc = spawn(path.join(runDest, 'shinian.exe'), [], { windowsHide: true });
  const liveExit = once(liveProc, 'exit');
  try {
    const [sig] = await Promise.race([once(liveProc.stdout, 'data'), liveExit]);
    assert.match(String(sig), /ready/);
    const reason = path.join(home, 'reason.txt');
    if (fs.existsSync(reason)) fs.unlinkSync(reason);
    const blocked = spawnSync(runGuard, ['remove', runDest, runUn], { windowsHide: true, timeout: 30_000 });
    assert.equal(blocked.status, 1);
    assert.match(fs.readFileSync(reason, 'utf16le'), /文件占用/);
  } finally {
    liveProc.stdin.end('\n');
    await liveExit;
  }
  assert.equal(spawnSync(runGuard, ['remove', runDest, runUn], { windowsHide: true }).status, 0);

  // 3) ReadOnly 文件属性下正常升级与卸载
  for (const rel of ['shinian.exe', 'resources/app.asar', 'readme.txt']) {
    execFileSync('attrib.exe', ['+R', path.join(dest, rel)], { windowsHide: true });
  }
  // 4) 模拟杀软短暂持有独占锁 350ms 后释放，退避重试应吸收瞬时锁并成功升级
  const briefLock = spawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    '$f=[IO.File]::Open($env:LOCK_F,"Open","Read","None"); [Console]::WriteLine("held"); Start-Sleep -Milliseconds 350; $f.Dispose()',
  ], { windowsHide: true, env: { ...process.env, LOCK_F: path.join(dest, 'shinian.exe') } });
  const briefDone = once(briefLock, 'exit');
  try {
    const [held] = await Promise.race([once(briefLock.stdout, 'data'), briefDone]);
    assert.match(String(held), /held/);
    v012.run('install');
  } finally {
    await briefDone;
  }
  assert.equal(read(path.join(dest, 'shinian.exe')), 'exe-0.1.2');
  execFileSync('attrib.exe', ['+R', path.join(dest, 'shinian.exe')], { windowsHide: true });
  v012.run('remove');
  assert.equal(fs.existsSync(path.join(dest, 'shinian.exe')), false);
});

test('Windows 磁盘不足前置拦截、盘满截断 .new 无条件清理、files.tsv 回滚清理与跨包自救', { skip: !windows }, async t => {
  const { home, dest, appKey, build } = scenario(t);
  const v011 = await build('0.1.1');
  const v012 = await build('0.1.2');

  // 1) 联合编译验证前置磁盘空间不足拦截 + 盘满截断半成品 .new 无条件彻底清理
  const diskGuid = randomUUID();
  const diskAppKey = 'HKCU\\Software\\' + diskGuid;
  const diskUnKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\' + diskGuid;
  t.after(() => {
    for (const k of [diskAppKey, diskUnKey]) {
      if (reg(['query', k]).status === 0) execFileSync('reg.exe', ['delete', k, '/f'], { windowsHide: true });
    }
  });
  const diskManifest = v011.manifest;
  const diskRes = writeTextFile(path.join(home, 'disk-payload.txt'), diskGuid + '\n0.1.1\n' + diskManifest);
  const diskSrc = writeTextFile(path.join(home, 'DiskHarness.cs'), [
    'using System;',
    'using System.IO;',
    'internal static partial class InstallGuard {',
    '  public static int RunDiskScenario(string mode, string[] args) {',
    '    if (mode == "preflight") {',
    '      GetAvailableFreeSpace = _ => 10L * 1024L * 1024L;',
    '    } else if (mode == "lock-unchanged-exe") {',
    '      FileStream held = null;',
    '      CopyStagedFile = (src, dst) => {',
    '        DefaultCopyStagedFile(src, dst);',
    '        held = File.Open(Path.Combine(root, "shinian.exe"), FileMode.Open, FileAccess.Read, FileShare.Read);',
    '      };',
    '      try { return Main(args); } finally { if (held != null) held.Dispose(); }',
    '    } else if (mode == "midcopy") {',
    '      CopyStagedFile = (src, dst) => {',
    '        File.WriteAllText(dst, "truncated-half-file");',
    '        var ex = new IOException("There is not enough space on the disk.");',
    '        typeof(Exception).GetProperty("HResult").SetValue(ex, unchecked((int)0x80070070), null);',
    '        throw ex;',
    '      };',
    '    }',
    '    return Main(args);',
    '  }',
    '}',
    'static class DiskEntry {',
    '  static int Main(string[] args) {',
    '    string[] rest = new string[args.Length - 1];',
    '    Array.Copy(args, 1, rest, 0, rest.Length);',
    '    return InstallGuard.RunDiskScenario(args[0], rest);',
    '  }',
    '}',
  ].join('\n'));
  const diskExe = path.join(home, 'guard-disk-test.exe');
  const csc = path.join(process.env.SystemRoot!, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  execFileSync(csc, [
    '/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/codepage:65001', '/warnaserror+',
    '/main:DiskEntry', '/out:' + diskExe, '/resource:' + diskRes + ',payload',
    path.resolve('desktop/installer/InstallGuard.cs'),
    path.resolve('desktop/installer/Transaction.cs'),
    diskSrc,
  ], { windowsHide: true, stdio: 'inherit' });

  const diskDest = ensureDir(path.join(home, 'disk-dest'));
  const reasonFile = path.join(home, 'reason.txt');
  for (const mode of ['preflight', 'midcopy']) {
    if (fs.existsSync(reasonFile)) fs.unlinkSync(reasonFile);
    const res = spawnSync(diskExe, [mode, 'install', diskDest, v011.dir], { windowsHide: true, timeout: 30_000 });
    assert.equal(res.status, 1);
    assert.match(fs.readFileSync(reasonFile, 'utf16le'), /磁盘剩余空间不足/);
    const leftovers = fs.readdirSync(diskDest).filter(n => n.startsWith('Shinian-previous-'));
    assert.deepEqual(leftovers, [], `mode=${mode} 失败后目标目录不得残留 Shinian-previous-* 或截断 .new`);
    assert.equal(reg(['query', diskAppKey, '/v', 'ShinianPending']).status, 1);
  }

  const sameVersion = ['install', diskDest, v011.dir];
  execFileSync(diskExe, ['normal', ...sameVersion], { windowsHide: true });
  const repairTarget = writeTextFile(path.join(diskDest, 'readme.txt'), 'changed-while-staging');
  const locked = spawnSync(diskExe, ['lock-unchanged-exe', ...sameVersion], { windowsHide: true, timeout: 30_000 });
  assert.equal(locked.status, 1);
  assert.match(fs.readFileSync(reasonFile, 'utf16le'), /文件占用/);
  assert.equal(read(repairTarget), 'changed-while-staging');
  assert.equal(reg(['query', diskAppKey, '/v', 'ShinianPending']).status, 1);

  // 2) staging 阶段中断（含截断 .new），允许更高版本 0.1.2 跨包清理残骸并继续安装
  v011.run('install');
  const stageId = randomUUID().replaceAll('-', '');
  const stageWork = ensureDir(path.join(dest, 'Shinian-previous-' + stageId));
  writeTextFile(path.join(stageWork, '0.new'), 'half-written-truncated-bytes');
  const stageJournal = [dest, v011.id, stageId, 'install', 'staging', digest(v011.un), '0,' + digest(path.join(dest, 'shinian.exe'))].join('|');
  execFileSync('reg.exe', ['add', appKey, '/v', 'ShinianPending', '/d', stageJournal, '/f'], { windowsHide: true });
  v012.run('install');
  assert.equal(fs.existsSync(stageWork), false, '跨版本恢复 staging 中断应彻底清理截断 .new 与旧暂存目录');
  assert.equal(read(path.join(dest, 'shinian.exe')), 'exe-0.1.2');

  // 3) 写完 files.tsv 后未进入 complete 即中断：回滚恢复必须一并清理 files.tsv 与 work 目录
  const moveId = randomUUID().replaceAll('-', '');
  const moveWork = ensureDir(path.join(dest, 'Shinian-previous-' + moveId));
  const exePath = path.join(dest, 'shinian.exe');
  const bakPath = path.join(moveWork, '0.bak');
  fs.renameSync(exePath, bakPath);
  writeTextFile(path.join(moveWork, 'files.tsv'), 'Backup\tSHA256\tKind\tOriginal\n0.bak\t' + digest(bakPath) + '\tofficial\tshinian.exe\n');
  const moveJournal = [dest, v012.id, moveId, 'install', 'moving', digest(v012.un), '0,' + digest(bakPath)].join('|');
  execFileSync('reg.exe', ['add', appKey, '/v', 'ShinianPending', '/d', moveJournal, '/f'], { windowsHide: true });
  v012.run('install');
  assert.equal(fs.existsSync(moveWork), false, 'Rollback 必须清理 files.tsv 与空 work 目录');
  assert.equal(read(exePath), 'exe-0.1.2');

  // 4) remove|complete 在 Unregister 后、清 Pending 前中断：允许更高版本跨版本自救安装
  v012.run('remove');
  const v013 = await build('0.1.3');
  const tailId = randomUUID().replaceAll('-', '');
  const tailJournal = [dest, v012.id, tailId, 'remove', 'complete', digest(v012.un), '0,' + sha('exe-0.1.2')].join('|');
  execFileSync('reg.exe', ['add', appKey, '/v', 'ShinianPending', '/d', tailJournal, '/f'], { windowsHide: true });
  v013.run('install');
  assert.equal(read(exePath), 'exe-0.1.3');
  assert.equal(reg(['query', appKey, '/v', 'ShinianPending']).status, 1);
  v013.run('remove');
});

test('Windows 连续升级自动裁剪历史官方 Shinian-previous-*，同时保留疑似用户修改的同名文件', { skip: !windows }, async t => {
  const { dest, build } = scenario(t);
  const v011 = await build('0.1.1');
  const v012 = await build('0.1.2');
  const v013 = await build('0.1.3');
  const v014 = await build('0.1.4');

  // 场景 A：纯官方连续升级 0.1.1 -> 0.1.2 -> 0.1.3 -> 0.1.4，自动裁剪至最多 1 份备份
  v011.run('install');
  v012.run('install');
  assert.equal(fs.readdirSync(dest).filter(n => n.startsWith('Shinian-previous-')).length, 1);
  v013.run('install');
  assert.equal(fs.readdirSync(dest).filter(n => n.startsWith('Shinian-previous-')).length, 1);
  v014.run('install');
  const officialOnlyBackups = fs.readdirSync(dest).filter(n => n.startsWith('Shinian-previous-'));
  assert.equal(officialOnlyBackups.length, 1, '连续 3 次纯官方升级后应自动裁剪，仅保留最近 1 份官方程序备份');
  assert.match(read(path.join(dest, officialOnlyBackups[0], 'files.tsv')), /\tofficial\t/);
  v014.run('remove');
  fs.renameSync(path.join(dest, officialOnlyBackups[0]), path.join(dest, 'saved-copy'));

  // 场景 B：用户在 0.1.1 中修改了 readme.txt，随后连续升级 0.1.2 -> 0.1.3 -> 0.1.4
  // 应自动释放 0.1.1 备份中的大体积官方二进制 .bak，但完整保留用户改过的 readme.txt .bak 与 files.tsv
  v011.run('install');
  writeTextFile(path.join(dest, 'readme.txt'), 'user-edited-readme-keep-forever');
  v012.run('install');
  const mixedBackupName = fs.readdirSync(dest).filter(n => n.startsWith('Shinian-previous-'))[0];
  assert.ok(mixedBackupName);
  const mixedBackupDir = path.join(dest, mixedBackupName);
  const mixedIndex = read(path.join(mixedBackupDir, 'files.tsv'));
  assert.match(mixedIndex, /\tmodified-or-legacy\treadme\.txt/);
  const readmeBakName = mixedIndex.split(/\r?\n/).find(l => l.endsWith('\treadme.txt'))!.split('\t')[0];

  v013.run('install');
  v014.run('install');

  assert.equal(fs.existsSync(path.join(mixedBackupDir, '0.bak')), false, '历史混合备份中的官方旧二进制 shinian.exe 应被裁剪释放空间');
  assert.equal(fs.existsSync(path.join(mixedBackupDir, readmeBakName)), true, '历史混合备份中用户修改过的同名文件必须永久保留');
  assert.equal(read(path.join(mixedBackupDir, readmeBakName)), 'user-edited-readme-keep-forever');
  assert.equal(fs.existsSync(path.join(mixedBackupDir, 'files.tsv')), true, '仍有用户保留文件时对应 files.tsv 必须保留');
  const remainingBackups = fs.readdirSync(dest).filter(n => n.startsWith('Shinian-previous-'));
  assert.equal(remainingBackups.length, 2, '最终只保留 1 份含用户修改的残余目录 + 1 份最新官方备份，中间纯官方备份已裁剪');
  v014.run('remove');
});

test('Windows 只在无同名链接的安全路径创建快捷方式，保留离线和自定义入口', { skip: !windows }, async t => {
  const { home, dest, build } = scenario(t);
  const current = await build('0.1.1');
  current.run('install');
  const guardExe = path.join(home, 'guard-0.1.1.exe');
  const reason = path.join(home, 'reason.txt');
  fs.writeFileSync(reason, 'sentinel-reason', 'utf16le');

  const ownExe = path.join(dest, 'shinian.exe');
  const missingOldExe = path.join(home, 'deleted-old-install', 'shinian.exe');
  const otherLiveExe = writeTextFile(path.join(home, 'other.exe'), 'other');

  const ownLnk = path.join(home, 'own.lnk');
  const staleLnk = path.join(home, 'stale.lnk');
  const staleWithArgsLnk = path.join(home, 'stale-args.lnk');
  const otherLiveLnk = path.join(home, 'other-live.lnk');

  createWindowsShortcut(ownLnk, ownExe);
  createWindowsShortcut(staleLnk, missingOldExe);
  createWindowsShortcut(staleWithArgsLnk, missingOldExe, '--custom');
  createWindowsShortcut(otherLiveLnk, otherLiveExe);

  const call = (cmd: 'owns-link' | 'can-create-link', lnk: string) =>
    spawnSync(guardExe, [cmd, dest, lnk], { windowsHide: true, timeout: 15_000 }).status;

  assert.equal(call('owns-link', ownLnk), 0);
  assert.equal(call('owns-link', staleLnk), 1);
  assert.equal(call('can-create-link', path.join(home, 'new.lnk')), 0);
  for (const link of [ownLnk, staleLnk, staleWithArgsLnk, otherLiveLnk]) {
    assert.equal(call('can-create-link', link), 1);
  }
  assert.equal(call('can-create-link', '\\\\example.invalid\\offline\\new.lnk'), 1);
  for (const change of ['$s.Hotkey="CTRL+ALT+Q"', '$s.IconLocation="shell32.dll,4"', '$s.WindowStyle=3',
    '$s.Description="personal"', '$s.WorkingDirectory=$env:TEMP']) {
    fs.unlinkSync(ownLnk);
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:LNK_PATH); $s.TargetPath=$env:LNK_TARGET; ' + change + '; $s.Save()'],
    { windowsHide: true, env: { ...process.env, LNK_PATH: ownLnk, LNK_TARGET: ownExe } });
    assert.equal(call('owns-link', ownLnk), 1, change);
    assert.equal(call('can-create-link', ownLnk), 1, change);
  }
  assert.equal(fs.readFileSync(reason, 'utf16le'), 'sentinel-reason', '快捷方式子命令返回失败时绝不得覆写 reason.txt');

  current.run('remove');
});

test('旧文件必须同时匹配原路径与内容，用户改过的文件对应表及其备份不参与自动清理', { skip: !windows }, async t => {
  const { dest, build } = scenario(t);
  const versions = [];
  for (const number of [1, 2, 3, 4]) versions.push(await build('0.1.' + number));
  const backups = () => fs.readdirSync(dest).filter(name => name.startsWith('Shinian-previous-'));
  versions[0].run('install');
  // A personal file may happen to be byte-identical to a different program file.
  writeTextFile(path.join(dest, 'readme.txt'), 'asar-0.1.1');
  versions[1].run('install');
  const first = backups()[0];
  const map = read(path.join(dest, first, 'files.tsv'));
  assert.match(map, /\tmodified-or-legacy\treadme\.txt/);
  const copy = map.split(/\r?\n/).find(line => line.endsWith('\treadme.txt'))!.split('\t')[0];
  versions[2].run('install');
  const second = backups().find(name => name !== first)!;
  const secondMap = path.join(dest, second, 'files.tsv');
  fs.appendFileSync(secondMap, '用户备注\n');
  const edited = read(secondMap);
  versions[3].run('install');
  versions[3].run('remove');
  assert.equal(read(path.join(dest, first, copy)), 'asar-0.1.1');
  assert.equal(read(secondMap), edited);
  assert.equal(read(path.join(dest, second, '0.bak')), 'exe-0.1.2');
});

test('多文件半移动回滚优先还原 shinian.exe 不被未动过的外部修改/独占文件死锁，且清理截断 files.tsv', { skip: !windows }, async t => {
  const { dest, build, appKey } = scenario(t);
  const current = await build('0.1.1');
  const next = await build('0.1.2');
  current.run('install');

  const exe = path.join(dest, 'shinian.exe');
  const readme = path.join(dest, 'readme.txt');

  // 场景 A：0.bak 已有 shinian.exe（已移走），1.bak 不存在且 1.new 存在（尚未动 readme.txt），
  // 同时外部修改了 readme.txt，且残留截断的 files.tsv 与 files.tsv.tmp。
  const idA = randomUUID().replaceAll('-', '');
  const workA = ensureDir(path.join(dest, 'Shinian-previous-' + idA));
  const bak0A = path.join(workA, '0.bak');
  fs.renameSync(exe, bak0A);
  writeTextFile(path.join(workA, '0.new'), 'exe-0.1.2');
  writeTextFile(path.join(workA, '1.new'), 'unchanged');
  writeTextFile(path.join(workA, 'files.tsv'), 'Backup\tSHA256\tKind\tOriginal\n0.bak\t' + digest(bak0A).slice(0, 12));
  writeTextFile(path.join(workA, 'files.tsv.tmp'), '\ufeffBackup\tSHA256\tKind\tOri');
  const origReadmeHash = digest(readme);
  writeTextFile(readme, 'user-edited-readme');
  const journalA = [
    dest, next.id, idA, 'install', 'moving', digest(next.un),
    `0,${digest(bak0A)};1,${origReadmeHash}`,
  ].join('|');
  execFileSync('reg.exe', ['add', appKey, '/v', 'ShinianPending', '/d', journalA, '/f'], { windowsHide: true });

  // 先恢复并保留用户刚编辑的文件，用户核对后可再次运行同一包，且能找回编辑前的副本。
  assert.match(next.run('install', 1), /已恢复/);
  assert.equal(read(exe), 'exe-0.1.1');
  assert.equal(read(readme), 'user-edited-readme');
  assert.equal(reg(['query', appKey, '/v', 'ShinianPending']).status, 1);
  next.run('install');
  const backup = fs.readdirSync(dest).find(name => name.startsWith('Shinian-previous-'));
  assert.ok(backup);
  assert.equal(read(path.join(dest, backup, '1.bak')), 'user-edited-readme');
  assert.equal(read(exe), 'exe-0.1.2');
  assert.equal(fs.existsSync(workA), false, '截断 files.tsv 与旧半移动工作目录必须被彻底清理');
  assert.equal(reg(['query', appKey, '/v', 'ShinianPending']).status, 1);

  // 场景 B：模拟 0.bak 已移走 shinian.exe，未移动的 readme.txt 被独占占用，同时存在 0 字节 files.tsv。
  // 即使后续新安装因 readme.txt 被锁而返回 1，Recover()->Rollback() 必须先把 shinian.exe 还原回原位而非滞留 .bak！
  const third = await build('0.1.3');
  const idB = randomUUID().replaceAll('-', '');
  const workB = ensureDir(path.join(dest, 'Shinian-previous-' + idB));
  const bak0B = path.join(workB, '0.bak');
  fs.renameSync(exe, bak0B);
  writeTextFile(path.join(workB, '0.new'), 'exe-0.1.3');
  writeTextFile(path.join(workB, '1.new'), 'unchanged');
  writeTextFile(path.join(workB, 'files.tsv'), '');
  const journalB = [
    dest, third.id, idB, 'install', 'moving', digest(third.un),
    `0,${digest(bak0B)};1,${digest(readme)}`,
  ].join('|');
  execFileSync('reg.exe', ['add', appKey, '/v', 'ShinianPending', '/d', journalB, '/f'], { windowsHide: true });

  const lock = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '$f=[IO.File]::Open($env:TEST_LOCK_FILE,"Open","Read","None"); try { [Console]::WriteLine("locked"); [Console]::ReadLine() } finally { $f.Dispose() }'],
    { windowsHide: true, env: { ...process.env, TEST_LOCK_FILE: readme }, timeout: 30_000 });
  const done = once(lock, 'exit');
  try {
    const [signal] = await Promise.race([once(lock.stdout, 'data'), done]);
    assert.match(String(signal), /locked/);
    // 新安装自身因 readme.txt 被锁而失败，但 shinian.exe 必须已在 Recover 回滚阶段安全回到原位
    assert.match(third.run('install', 1), /文件占用/);
    assert.equal(read(exe), 'exe-0.1.2', '即使未移动文件被占用，已移走的 shinian.exe 也必须先还原回原位');
    assert.equal(fs.existsSync(workB), false, '0 字节 files.tsv 与空 workB 必须清理完毕');
    assert.equal(reg(['query', appKey, '/v', 'ShinianPending']).status, 1);
  } finally {
    lock.stdin.end('\n');
    await done;
  }

  // 场景 C：半移动回滚中途第一次失败（shinian.exe 暂被锁住）时，绝不能提前删除未移动条目 1.new，
  // 否则二次重入回滚时会把外部已修改的 readme.txt 误判为「原文件已变化」造成永久死锁。
  const fourth = await build('0.1.4');
  const idC = randomUUID().replaceAll('-', '');
  const workC = ensureDir(path.join(dest, 'Shinian-previous-' + idC));
  const bak0C = path.join(workC, '0.bak');
  fs.renameSync(exe, bak0C);
  writeTextFile(path.join(workC, '0.new'), 'exe-0.1.4');
  writeTextFile(path.join(workC, '1.new'), 'unchanged');
  const origReadmeHashC = digest(readme);
  writeTextFile(readme, 'user-modified-before-reentry');
  const journalC = [
    dest, fourth.id, idC, 'install', 'moving', digest(fourth.un),
    `0,${digest(bak0C)};1,${origReadmeHashC}`,
  ].join('|');
  execFileSync('reg.exe', ['add', appKey, '/v', 'ShinianPending', '/d', journalC, '/f'], { windowsHide: true });

  // 第一次回滚时给 0.bak 加独占锁，迫使还原 shinian.exe 失败中断，验证 1.new 未被提前删除
  const lockBak = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '$f=[IO.File]::Open($env:TEST_LOCK_FILE,"Open","Read","None"); try { [Console]::WriteLine("locked"); [Console]::ReadLine() } finally { $f.Dispose() }'],
    { windowsHide: true, env: { ...process.env, TEST_LOCK_FILE: bak0C }, timeout: 30_000 });
  const doneBak = once(lockBak, 'exit');
  try {
    const [signal] = await Promise.race([once(lockBak.stdout, 'data'), doneBak]);
    assert.match(String(signal), /locked/);
    assert.notEqual(fourth.run('install', 1), '');
    assert.equal(fs.existsSync(path.join(workC, '1.new')), true, '回滚中途失败时不得提前删除未移动条目的 *.new 证据');
  } finally {
    lockBak.stdin.end('\n');
    await doneBak;
  }

  // 释放锁后先完成回滚，向用户报告变化，不能未经确认就覆盖新编辑的文件。
  assert.match(fourth.run('install', 1), /已恢复/);
  assert.equal(read(exe), 'exe-0.1.2');
  assert.equal(read(readme), 'user-modified-before-reentry');
  assert.equal(reg(['query', appKey, '/v', 'ShinianPending']).status, 1);
  // 用户核对后显式重试才允许升级，不能被残余的半移动状态卡住。
  fourth.run('install');
  assert.equal(read(exe), 'exe-0.1.4');
  assert.equal(fs.existsSync(workC), false);
  assert.equal(reg(['query', appKey, '/v', 'ShinianPending']).status, 1);

  fourth.run('remove');
});
