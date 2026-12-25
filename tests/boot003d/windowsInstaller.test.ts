// Rebuild offline NSIS packages with the real scripts and isolated random HKCU app IDs.
// Shortcuts are redirected to temporary folders via SHINIAN_*_DIR macros so WinShell.dll
// and owns-link/should-refresh-link are genuinely compiled and exercised without touching
// the user's real Desktop or Start Menu.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { resolveSevenZip } from '../../desktop/installer/buildGuard.mjs';
import { cleanupTempRoots, ensureDir, makeTempRoot, writeTextFile } from './helpers.js';

after(cleanupTempRoots);

function toolchain() {
  if (process.platform !== 'win32' || process.arch !== 'x64' || !process.env.LOCALAPPDATA) return null;
  const cache = process.env.ELECTRON_BUILDER_CACHE ?? path.join(process.env.LOCALAPPDATA, 'electron-builder', 'Cache');
  if (!fs.existsSync(cache)) return null;
  const findLatest = (pattern: string) => fs.globSync(pattern, { cwd: cache }).sort().at(-1);
  const nsis = findLatest('nsis-*/**/makensis.exe');
  const plugins = findLatest('nsis-resources-*/**/plugins/x86-unicode');
  if (!nsis || !plugins) return null;
  return { makensis: path.join(cache, nsis), plugins: path.join(cache, plugins) };
}

const tools = toolchain();
const requireToolsInCi = process.platform === 'win32' && process.arch === 'x64' && process.env.CI === 'true';
const options = { windowsHide: true, timeout: 90_000 };
const regExists = (key: string) => spawnSync('reg.exe', ['query', key], options).status === 0;

function compilePeFixture(outputPath: string, productName: string) {
  const csc = path.join(process.env.SystemRoot!, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const dir = makeTempRoot('nsis-pe');
  const src = writeTextFile(path.join(dir, 'App.cs'), [
    'using System.Reflection;',
    `[assembly: AssemblyProduct("${productName}")]`,
    'static class App { static void Main() {} }',
  ].join('\n'));
  execFileSync(csc, ['/nologo', '/target:winexe', '/platform:x64', '/out:' + outputPath, src], options);
}

function readShortcutTarget(lnkPath: string): string {
  return execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8; $ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut($env:LNK_PATH); [Console]::WriteLine($s.TargetPath)',
  ], { ...options, env: { ...process.env, LNK_PATH: lnkPath }, encoding: 'utf8' }).trim();
}

function createShortcut(lnkPath: string, targetPath: string, args = '') {
  execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    '$ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut($env:LNK_PATH); $s.TargetPath = $env:LNK_TARGET; $s.Arguments = $env:LNK_ARGS; $s.Save()',
  ], { ...options, env: { ...process.env, LNK_PATH: lnkPath, LNK_TARGET: targetPath, LNK_ARGS: args } });
}

test('NSIS 实包全链路：快捷方式保护、0.1.0 升级、尾斜杠 /D=、连续升级裁剪和注册表清理', {
  skip: tools || requireToolsInCi ? false : '需要已缓存的 Windows x64 electron-builder NSIS 工具链',
  timeout: 420_000,
}, async t => {
  assert.ok(tools, 'Windows CI 环境必须预热 electron-builder NSIS 工具链缓存，禁止静默跳过实包测试');
  const seven = await resolveSevenZip();
  const base = makeTempRoot('拾念 NSIS');
  const root = path.join(base, '中文 安装路径');
  const altRoot = path.join(base, '新目录 重装');
  const fakeDesktop = ensureDir(path.join(base, 'fake-desktop'));
  const fakeStartMenu = ensureDir(path.join(base, 'fake-startmenu'));
  const shortcutName = '拾念 SHINIAN 测试';
  const desktopLnk = path.join(fakeDesktop, shortcutName + '.lnk');
  const startMenuLnk = path.join(fakeStartMenu, shortcutName + '.lnk');
  const guid = randomUUID();
  const key = 'HKCU\\Software\\' + guid;
  const uninstallKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\' + guid;
  for (const name of [key, uninstallKey]) assert.equal(regExists(name), false);
  const build = fs.mkdtempSync(path.join(ensureDir(path.resolve('release')), '.nsis-test-'));
  const setupsToClean: string[] = [];
  t.after(() => {
    for (const name of [key, uninstallKey]) {
      if (regExists(name)) execFileSync('reg.exe', ['delete', name, '/f'], options);
    }
    for (const file of setupsToClean) {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    if (fs.existsSync(build)) fs.rmdirSync(build);
  });

  function compilePackage(version: string) {
    const source = ensureDir(path.join(base, 'payload-' + version));
    writeTextFile(path.join(source, 'shinian.exe'), 'synthetic-app-' + version);
    writeTextFile(path.join(source, 'resources', 'app.asar'), 'synthetic-asar-' + version);
    writeTextFile(path.join(source, 'readme.txt'), 'common-readme');
    const zip = path.join(base, 'app-64-' + version + '.7z');
    execFileSync(seven, ['a', '-t7z', zip, '.'], { ...options, cwd: source });
    const hash = createHash('sha512').update(fs.readFileSync(zip)).digest('hex').toUpperCase();
    const setup = path.join(build, 'Shinian-' + version + '-test-setup.exe');
    setupsToClean.push(setup);
    const script = [
      'Unicode true', 'OutFile "' + setup + '"',
      '!define PROJECT_DIR "' + process.cwd() + '"',
      '!define APP_64 "' + zip + '"',
      '!define APP_64_HASH "' + hash + '"',
      '!define APP_GUID "' + guid + '"',
      '!define APP_ID "com.shinian.test.' + guid + '"',
      '!define APP_FILENAME "Shinian-' + guid + '"',
      '!define SHORTCUT_NAME "' + shortcutName + '"',
      '!define VERSION "' + version + '"',
      '!define APP_64_UNPACKED_SIZE 1024',
      '!define SHINIAN_START_MENU_DIR "' + fakeStartMenu + '"',
      '!define SHINIAN_DESKTOP_DIR "' + fakeDesktop + '"',
      '!addplugindir /x86-unicode "' + tools!.plugins + '"',
      '!include /CHARSET=UTF8 "' + path.resolve('node_modules/app-builder-lib/templates/nsis/include/StdUtils.nsh') + '"',
      '!macro _isNoDesktopShortcut _a _b _t _f',
      '  ${StdUtils.TestParameter} $R9 "no-desktop-shortcut"',
      '  StrCmp $R9 "true" `${_t}` `${_f}`',
      '!macroend',
      '!define isNoDesktopShortcut `"" isNoDesktopShortcut ""`',
      '!macro addLangs', '!insertmacro MUI_LANGUAGE "SimpChinese"', '!macroend',
      '!include /CHARSET=UTF8 "' + path.resolve('desktop/installer.nsh') + '"',
      '!include /CHARSET=UTF8 "' + path.resolve('desktop/installer.nsi') + '"',
    ].join('\n');
    const input = writeTextFile(path.join(base, 'test-' + version + '.nsi'), script);
    execFileSync(tools!.makensis, ['-WX', '-V2', '-INPUTCHARSET', 'UTF8', input], { ...options, stdio: 'inherit' });
    return setup;
  }

  const setup011 = compilePackage('0.1.1');
  const setup012 = compilePackage('0.1.2');
  const setup013 = compilePackage('0.1.3');

  // Verify embedded guard manifest AND WinShell.dll are genuinely compiled in
  // (requires full 7z with NSIS parser when available; 7za only reads inner 7z streams).
  const full7z = path.resolve('node_modules/electron-winstaller/vendor/7z-x64.exe');
  if (fs.existsSync(full7z)) {
    const embedded = execFileSync(full7z, ['e', '-so', setup011, '$PLUGINSDIR\\ShinianSetup.exe'], options);
    assert.ok(embedded.includes(Buffer.from(guid + '\n0.1.1\n')));
    const contents = execFileSync(full7z, ['l', setup011], options).toString();
    assert.ok(contents.includes('WinShell.dll'), '启用快捷方式的正式 NSIS 脚本必须正确打包 WinShell.dll');
  }

  // Arrange a realistic 0.1.0 installation (with real PE ProductName="Shinian",
  // lowercase "Uninstall shinian.exe", resources/elevate.exe, and user data).
  ensureDir(path.join(root, 'resources'));
  compilePeFixture(path.join(root, 'shinian.exe'), 'Shinian');
  writeTextFile(path.join(root, 'resources', 'app.asar'), 'asar-0.1.0');
  writeTextFile(path.join(root, 'resources', 'elevate.exe'), 'legacy-elevate-0.1.0');
  writeTextFile(path.join(root, 'Uninstall shinian.exe'), 'legacy-uninstaller-0.1.0');
  const protectedNames = ['data/.shinian/tenant.sqlite', 'app-data/keystore/example.key.enc', 'resources/资料.txt', '我的笔记.md'];
  for (const name of protectedNames) writeTextFile(path.join(root, name), name);
  execFileSync('reg.exe', ['add', key, '/v', 'InstallLocation', '/d', root, '/f'], options);
  execFileSync('reg.exe', ['add', uninstallKey, '/v', 'DisplayVersion', '/d', '0.1.0', '/f'], options);
  execFileSync('reg.exe', ['add', uninstallKey, '/v', 'InstallLocation', '/d', root, '/f'], options);
  for (const name of ['Comments', 'HelpLink', 'URLInfoAbout', 'URLUpdateInfo', 'Readme', 'Publisher']) {
    execFileSync('reg.exe', ['add', uninstallKey, '/v', name, '/d', 'synthetic-legacy', '/f'], options);
  }
  execFileSync('reg.exe', ['add', uninstallKey, '/v', 'UninstallString', '/d', `"${path.join(root, 'Uninstall shinian.exe')}" /currentuser`, '/f'], options);

  const runSilentInstall = (setup: string, targetDir: string) => {
    execFileSync(setup, ['/S', '/D=' + targetDir], {
      ...options, cwd: base, windowsVerbatimArguments: true, argv0: '"' + setup + '"',
    });
  };
  const runSilentRemove = async (targetDir: string, waitAbsentPaths: string[] = []) => {
    const uninstaller = path.join(targetDir, 'Uninstall Shinian.exe');
    const hash = createHash('sha256').update(fs.readFileSync(uninstaller)).digest('hex');
    assert.ok(execFileSync('reg.exe', ['query', key, '/v', 'ShinianUninstallerSHA256'], options).toString().includes(hash));
    execFileSync(uninstaller, ['/S'], { ...options, cwd: base });
    for (
      let n = 0;
      n < 180 && (
        fs.existsSync(uninstaller) ||
        regExists(key) ||
        regExists(uninstallKey) ||
        waitAbsentPaths.some(p => fs.existsSync(p))
      );
      n++
    ) {
      await delay(200);
    }
    assert.equal(fs.existsSync(uninstaller) || regExists(key) || regExists(uninstallKey), false);
    assert.equal(fs.existsSync(path.join(targetDir, 'shinian.exe')), false);
    assert.equal(fs.existsSync(path.join(targetDir, 'resources', 'app.asar')), false);
  };

  // Upgrade 0.1.0 -> 0.1.1 with a trailing backslash in /D= (P0-1 regression check!).
  runSilentInstall(setup011, root + '\\');
  assert.equal(fs.readFileSync(path.join(root, 'shinian.exe'), 'utf8'), 'synthetic-app-0.1.1');
  assert.equal(fs.readFileSync(path.join(root, 'resources', 'elevate.exe'), 'utf8'), 'legacy-elevate-0.1.0');
  assert.ok(fs.existsSync(desktopLnk) && fs.existsSync(startMenuLnk));
  assert.equal(readShortcutTarget(desktopLnk).toLowerCase(), path.join(root, 'shinian.exe').toLowerCase());
  assert.equal(readShortcutTarget(startMenuLnk).toLowerCase(), path.join(root, 'shinian.exe').toLowerCase());

  // Consecutive upgrades 0.1.1 -> 0.1.2 -> 0.1.3 verify automatic pruning of older official backups.
  const originalShortcut = fs.readFileSync(desktopLnk);
  fs.unlinkSync(desktopLnk);
  runSilentInstall(setup012, root);
  assert.equal(fs.existsSync(desktopLnk), false, '尊重用户手动移除的桌面入口');
  fs.writeFileSync(desktopLnk, originalShortcut);
  runSilentInstall(setup013, root);
  assert.deepEqual(fs.readFileSync(desktopLnk), originalShortcut, '升级不得重写原快捷方式');
  assert.equal(fs.readFileSync(path.join(root, 'shinian.exe'), 'utf8'), 'synthetic-app-0.1.3');
  const backupDirs = fs.readdirSync(root).filter(n => n.startsWith('Shinian-previous-'));
  // One conservative legacy 0.1.0 backup + at most one recent official backup (0.1.2->0.1.3; 0.1.1->0.1.2 pruned).
  assert.equal(backupDirs.length, 2, '0.1.0 保守备份与最近 1 份官方备份之外的旧官方备份应被自动裁剪');

  // Uninstall removes shortcuts owned by this installation and keeps all personal data.
  await runSilentRemove(root, [desktopLnk, startMenuLnk]);
  assert.equal(fs.existsSync(desktopLnk), false, '卸载应移除属于本次安装的桌面快捷方式');
  assert.equal(fs.existsSync(startMenuLnk), false, '卸载应移除属于本次安装的开始菜单快捷方式');
  for (const name of protectedNames) assert.equal(fs.readFileSync(path.join(root, name), 'utf8'), name);

  // An absent target could be on an offline disk. The link belongs to another path.
  const otherExe = writeTextFile(path.join(base, 'other-tool.exe'), 'other');
  createShortcut(desktopLnk, path.join(root, 'shinian.exe'));
  createShortcut(startMenuLnk, otherExe);
  runSilentInstall(setup013, altRoot);
  assert.equal(readShortcutTarget(desktopLnk).toLowerCase(), path.join(root, 'shinian.exe').toLowerCase(),
    '缺失目标无法证明归属，保留指向其他路径的原入口');
  assert.equal(readShortcutTarget(startMenuLnk).toLowerCase(), otherExe.toLowerCase(),
    '指向其他程序的同名快捷方式不得被覆盖');

  await runSilentRemove(altRoot);
  assert.equal(fs.existsSync(desktopLnk), true);
  assert.equal(fs.existsSync(startMenuLnk), true, '卸载不得删除不属于本安装目录的同名快捷方式');

  fs.unlinkSync(desktopLnk);
  fs.rmdirSync(fakeDesktop);
  const redirected = ensureDir(path.join(base, 'redirected'));
  fs.symlinkSync(redirected, fakeDesktop, 'junction');
  try {
    runSilentInstall(setup013, altRoot);
    assert.deepEqual(fs.readdirSync(redirected), [], '不得在联接目标中创建链接');
    createShortcut(path.join(redirected, path.basename(desktopLnk)), path.join(altRoot, 'shinian.exe'));
    await runSilentRemove(altRoot);
    assert.equal(fs.existsSync(desktopLnk), true, '不得通过联接删除快捷方式');
  } finally { fs.unlinkSync(fakeDesktop); }
});

test('NSIS prepareDirectory 实测：盘根和普通 data 采用子目录，工作空间或配置原址不套娃', {
  skip: tools || requireToolsInCi ? false : '需要已缓存的 Windows x64 electron-builder NSIS 工具链',
  timeout: 120_000,
}, async t => {
  assert.ok(tools);
  const base = makeTempRoot('拾念 prepareDirectory');
  const build = fs.mkdtempSync(path.join(ensureDir(path.resolve('release')), '.nsis-prep-'));
  const probeExe = path.join(build, 'prep-probe.exe');
  t.after(() => {
    if (fs.existsSync(probeExe)) fs.unlinkSync(probeExe);
    if (fs.existsSync(build)) fs.rmdirSync(build);
  });

  const existingDataDir = ensureDir(path.join(base, '我的拾念'));
  writeTextFile(path.join(existingDataDir, 'data', '.shinian', 'vault.json'), '{}');
  const existingAppDataDir = ensureDir(path.join(base, '仅配置目录'));
  writeTextFile(path.join(existingAppDataDir, 'app-data', 'app-config.json'), '{}');
  const ordinary = ensureDir(path.join(base, '无关目录'));
  writeTextFile(path.join(ordinary, 'data', 'notes.txt'), 'private');
  ensureDir(path.join(ordinary, 'app-data'));
  const emptyParent = ensureDir(path.join(base, '全新父目录'));
  const outFile = path.join(base, 'results.txt');
  const guid = randomUUID();

  // Extract the exact trimTrailingSlashes macro and prepareDirectory logic directly from the real scripts.
  const nsh = fs.readFileSync(path.resolve('desktop/installer.nsh'), 'utf8');
  const nsi = fs.readFileSync(path.resolve('desktop/installer.nsi'), 'utf8');
  const trimMacro = nsh.match(/!macro trimTrailingSlashes var[\s\S]*?!macroend/)?.[0];
  const prepFn = nsi.match(/Function prepareDirectory[\s\S]*?FunctionEnd/)?.[0];
  assert.ok(trimMacro && prepFn);

  const probeScript = [
    'Unicode true',
    'RequestExecutionLevel user',
    'SilentInstall silent',
    'AutoCloseWindow true',
    'OutFile "' + probeExe + '"',
    '!include "LogicLib.nsh"',
    '!include "FileFunc.nsh"',
    '!define APP_GUID "' + guid + '"',
    '!define APP_FILENAME "Shinian"',
    '!define SHINIAN_KEY "Software\\${APP_GUID}"',
    '!define SHINIAN_UNINSTALL "Uninstall Shinian.exe"',
    trimMacro,
    prepFn,
    'Section ""',
    '  SetSilent normal',
    '  FileOpen $9 "' + outFile + '" w',
    '  StrCpy $INSTDIR "D:\\"',
    '  Call prepareDirectory',
    '  FileWriteUTF16LE $9 "drive=$INSTDIR$\\r$\\n"',
    '  StrCpy $INSTDIR "' + emptyParent + '\\"',
    '  Call prepareDirectory',
    '  FileWriteUTF16LE $9 "empty=$INSTDIR$\\r$\\n"',
    '  StrCpy $INSTDIR "' + existingDataDir + '"',
    '  Call prepareDirectory',
    '  FileWriteUTF16LE $9 "hasData=$INSTDIR$\\r$\\n"',
    '  StrCpy $INSTDIR "' + existingAppDataDir + '\\"',
    '  Call prepareDirectory',
    '  FileWriteUTF16LE $9 "hasAppData=$INSTDIR$\\r$\\n"',
    '  StrCpy $INSTDIR "' + ordinary + '\\"',
    '  Call prepareDirectory',
    '  FileWriteUTF16LE $9 "ordinary=$INSTDIR$\\r$\\n"',
    '  FileClose $9',
    'SectionEnd',
  ].join('\n');

  const scriptPath = writeTextFile(path.join(base, 'prep.nsi'), probeScript);
  execFileSync(tools.makensis, ['-WX', '-V2', '-INPUTCHARSET', 'UTF8', scriptPath], { ...options, stdio: 'inherit' });
  // Test the GUI path decisions without displaying a window or writing to that path.
  execFileSync(probeExe, [], { ...options, cwd: base });
  const results = Object.fromEntries(
    fs.readFileSync(outFile, 'utf16le').trim().split(/\r?\n/).map(line => {
      const idx = line.indexOf('=');
      return [line.slice(0, idx), line.slice(idx + 1)];
    }),
  );
  assert.equal(results.drive, 'D:\\Shinian', '选盘符根目录必须生成 D:\\Shinian 而非 D:\\\\Shinian');
  assert.equal(results.empty, path.join(emptyParent, 'Shinian'), '选空白父目录应自动追加 Shinian');
  assert.equal(results.ordinary, path.join(ordinary, 'Shinian'), '普通 data 不应被当成旧安装目录');
  assert.equal(results.hasData, existingDataDir, '含已有 data/ 的自定义目录重装不得套娃追加 \\Shinian');
  assert.equal(results.hasAppData, existingAppDataDir, '含已有 app-data/ 的自定义目录重装不得套娃追加 \\Shinian');
});
