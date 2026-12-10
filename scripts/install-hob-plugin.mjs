#!/usr/bin/env node
/**
 * 一键安装「拾念 SHINIAN 外脑」原生插件到本机 Hob（~/.hob/plugins/shinian）
 *
 * 用法：
 *   node scripts/install-hob-plugin.mjs
 *   node scripts/install-hob-plugin.mjs --hob-home "C:\Users\xxx\.hob"
 *
 * 行为：
 *  1. 将 `scripts/shinian-mcp-stdio.mjs` 同步为 `integrations/hob-plugin/bridge.mjs`，
 *     并将完整插件目录（plugin.json / mcp.json / bridge.mjs / icon.svg）复制到 `<hobHome>/plugins/shinian`；
 *  2. 备份原 `<hobHome>/system/plugins.json` 后无损注册/更新 `id: "shinian"`（保留已有插件与用户已保存配置）；
 *  3. 严禁写入明文 Token：用户在 Hob 插件界面填入 `SHINIAN_AGENT_TOKEN`，由 Hob 加密保存。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const PLUGIN_SRC = path.join(REPO_ROOT, 'integrations', 'hob-plugin');
const BRIDGE_SRC = path.join(REPO_ROOT, 'scripts', 'shinian-mcp-stdio.mjs');
const BRIDGE_IN_PLUGIN = path.join(PLUGIN_SRC, 'bridge.mjs');

function parseHobHome(argv) {
  const idx = argv.indexOf('--hob-home');
  if (idx >= 0 && argv[idx + 1]) {
    return path.resolve(argv[idx + 1]);
  }
  if (process.env.HOB_HOME?.trim()) {
    return path.resolve(process.env.HOB_HOME.trim());
  }
  return path.join(os.homedir(), '.hob');
}

const hobHome = parseHobHome(process.argv.slice(2));
const targetPluginDir = path.join(hobHome, 'plugins', 'shinian');
const systemDir = path.join(hobHome, 'system');
const pluginsRegistryPath = path.join(systemDir, 'plugins.json');

// 1. 保持 bridge.mjs 与 scripts/shinian-mcp-stdio.mjs 逐字节同步
fs.copyFileSync(BRIDGE_SRC, BRIDGE_IN_PLUGIN);

// 2. 校验插件清单基本完整性
const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_SRC, 'plugin.json'), 'utf8'));
const mcp = JSON.parse(fs.readFileSync(path.join(PLUGIN_SRC, 'mcp.json'), 'utf8'));
const permissions = manifest?.extensions?.['com.hob.plugins']?.permissions ?? [];
const mcpServers = Object.keys(mcp?.mcpServers ?? {});

// 3. 复制插件目录到 ~/.hob/plugins/shinian
fs.mkdirSync(targetPluginDir, { recursive: true });
for (const file of ['plugin.json', 'mcp.json', 'bridge.mjs', 'icon.svg']) {
  fs.copyFileSync(path.join(PLUGIN_SRC, file), path.join(targetPluginDir, file));
}

// 4. 安全注册/更新 ~/.hob/system/plugins.json（保留其它插件与已保存配置）
fs.mkdirSync(systemDir, { recursive: true });
let doc = { plugins: [] };
if (fs.existsSync(pluginsRegistryPath)) {
  const raw = fs.readFileSync(pluginsRegistryPath, 'utf8');
  // 首次安装留一份备份
  const backupPath = path.join(systemDir, 'plugins.json.before-shinian.bak');
  if (!fs.existsSync(backupPath)) {
    fs.writeFileSync(backupPath, raw, 'utf8');
  }
  doc = JSON.parse(raw);
  if (!Array.isArray(doc.plugins)) doc.plugins = [];
}

const existingIdx = doc.plugins.findIndex((p) => p && p.id === 'shinian');
const prev = existingIdx >= 0 ? doc.plugins[existingIdx] : null;
const entry = {
  id: 'shinian',
  version: String(manifest.version || '0.2.0'),
  source: 'local',
  sourceName: '本地安装',
  enabled: prev ? Boolean(prev.enabled) : true,
  tools: prev && typeof prev.tools === 'object' && prev.tools ? prev.tools : {},
  approvedCapabilities: {
    providers: [],
    permissions: [...permissions].sort(),
    mcpServers: [...mcpServers].sort(),
  },
  config:
    prev && typeof prev.config === 'object' && prev.config
      ? prev.config
      : { SHINIAN_MCP_URL: 'auto' },
};

if (existingIdx >= 0) {
  doc.plugins[existingIdx] = entry;
} else {
  doc.plugins.push(entry);
}

const tmpPath = `${pluginsRegistryPath}.shinian.tmp`;
fs.writeFileSync(tmpPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
fs.renameSync(tmpPath, pluginsRegistryPath);

console.log(
  JSON.stringify(
    {
      ok: true,
      action: existingIdx >= 0 ? 'updated' : 'installed',
      hobHome,
      pluginDir: targetPluginDir,
      registryPath: pluginsRegistryPath,
      version: entry.version,
      mcpServers,
      nextSteps: [
        '1. 启动拾念桌面版，前往「设置 → 联网与 Agent 接入」，点击「签发新令牌」（按需勾选 read / write 作用域），复制 shn_... 令牌；',
        '2. 打开或重启 Hob，进入「插件」页面找到「拾念 SHINIAN 外脑」，将令牌粘贴到「拾念 Agent Token」加密输入框保存；',
        '3. 即可直接对 Hob 说：「帮我查一下拾念里关于 ROS 的笔记」或「把这段思路记到拾念里」。',
      ],
    },
    null,
    2,
  ),
);
