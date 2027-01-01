// Called by makensis. Only files in the actual offline package become managed paths.
// The resulting list is a resource of the helper in BOTH setup and uninstall.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { createReadStream, existsSync, globSync } from 'node:fs'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const reserved = /^(?:data|app-data|\.shinian|db|backups|Uninstall Shinian\.exe|Shinian-previous-[^\\]*)(?:\\|$)/i
const privateFile = /(?:^|\\)(?:\.env(?:\..*)?|[^\\]*\.(?:sqlite3?|db|key)(?:-wal|-shm)?)$/i
const badPart = /[<>:"/\\|?*\x00-\x1f]|[ .]$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i
const guidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const semverPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

const guardManifestXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security>
      <requestedPrivileges>
        <requestedExecutionLevel level="asInvoker" uiAccess="false"/>
      </requestedPrivileges>
    </security>
  </trustInfo>
  <application xmlns="urn:schemas-microsoft-com:asm.v3">
    <windowsSettings>
      <longPathAware xmlns="http://schemas.microsoft.com/SMI/2016/WindowsSettings">true</longPathAware>
    </windowsSettings>
  </application>
</assembly>
`

export async function resolveSevenZip() {
  for (const key of ['SHINIAN_7ZIP_PATH', 'ELECTRON_BUILDER_7ZIP_PATH']) {
    const candidate = process.env[key]?.trim()
    if (candidate && existsSync(candidate)) return resolve(candidate)
  }
  const require = createRequire(import.meta.url)
  try {
    const sevenZipToolset = require('app-builder-lib/out/toolsets/7zip')
    if (typeof sevenZipToolset?.getPath7za === 'function') {
      const toolPath = await sevenZipToolset.getPath7za()
      if (toolPath && existsSync(toolPath)) return toolPath
    }
  } catch {
    // Fall through to local cache and compatibility fallbacks.
  }
  const cacheDir = process.env.ELECTRON_BUILDER_CACHE ??
    (process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'electron-builder', 'Cache') : null)
  if (cacheDir && existsSync(cacheDir)) {
    const cached = globSync('7zip*/**/7za.exe', { cwd: cacheDir })[0]
    if (cached) return join(cacheDir, cached)
  }
  try {
    const fallback = join(dirname(require.resolve('electron-winstaller/package.json')), 'vendor', '7z-x64.exe')
    if (existsSync(fallback)) return fallback
  } catch {
    // Handled by error below.
  }
  throw new Error('Unable to locate 7-Zip executable (checked env, app-builder-lib toolset, cache, and fallback)')
}

export async function buildManifest(root) {
  const entries = new Map()
  async function visit(dir, prefix) {
    for (const file of await readdir(dir, { withFileTypes: true })) {
      const relative = prefix + file.name
      if (badPart.test(file.name) || reserved.test(relative) || privateFile.test(relative) ||
          (!file.isFile() && !file.isDirectory())) {
        throw new Error('Unsafe installer entry: ' + relative)
      }
      const absolute = join(dir, file.name)
      if (file.isDirectory()) {
        await visit(absolute, relative + '\\')
        continue
      }
      const id = relative.toLowerCase()
      if (entries.has(id)) throw new Error('Duplicate installer entry: ' + relative)
      const hash = createHash('sha256')
      for await (const chunk of createReadStream(absolute)) hash.update(chunk)
      entries.set(id, hash.digest('hex') + '\t' + relative)
    }
  }
  await visit(root, '')
  for (const name of ['shinian.exe', 'resources\\app.asar']) {
    if (!entries.has(name)) throw new Error('Missing installer entry: ' + name)
  }
  return [...entries.keys()].sort().map(id => entries.get(id)).join('\n') + '\n'
}

export async function compileGuard(output, manifest, guid, version, extraSources = []) {
  if (!guidPattern.test(guid) || !semverPattern.test(version)) {
    throw new Error('Expected a Windows application GUID and a valid semver release version')
  }
  const csc = join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
  const work = await mkdtemp(join(tmpdir(), 'shinian-csc-'))
  try {
    const resource = join(work, 'payload.txt')
    const appManifest = join(work, 'ShinianSetup.manifest')
    await writeFile(resource, guid + '\n' + version + '\n' + manifest)
    await writeFile(appManifest, guardManifestXml, 'utf8')
    const targetOut = resolve(output)
    execFileSync(csc, [
      '/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/codepage:65001', '/warnaserror+',
      '/win32manifest:' + appManifest,
      '/out:' + targetOut, '/resource:' + resource + ',payload',
      join(here, 'InstallGuard.cs'), join(here, 'Transaction.cs'),
      ...extraSources.map(src => resolve(src)),
    ], { stdio: 'inherit', windowsHide: true })
    // Optional Phase 3 code-signing hook for ShinianSetup.exe before embedding into NSIS.
    const signExecutable = process.env.SHINIAN_SIGN_EXECUTABLE?.trim()
    if (signExecutable && extraSources.length === 0) {
      execFileSync(resolve(signExecutable), [targetOut], { stdio: 'inherit', windowsHide: true })
    }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

async function build(archive, output, guid, version) {
  const sevenZip = await resolveSevenZip()
  const work = await mkdtemp(join(tmpdir(), 'shinian-payload-'))
  try {
    execFileSync(sevenZip, ['x', '-bd', '-y', '-o' + work, resolve(archive)], { windowsHide: true })
    await compileGuard(output, await buildManifest(work), guid, version)
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await build(...process.argv.slice(2))
}
