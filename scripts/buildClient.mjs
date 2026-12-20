import { fileURLToPath } from 'node:url';
import vitePackage from 'vite/package.json' with { type: 'json' };

// Vite 在读配置之前就检查 NODE_ENV / VITE_USER_NODE_ENV。只固定本次构建进程，保留 --mode 与所有 CLI 参数。
delete process.env.VITE_USER_NODE_ENV;
process.env.NODE_ENV = 'production';

// 独立站点模式不依赖被安全白名单排除的 .env.standalone，确保源码快照与工作区构建一致。
const cliArgs = process.argv.slice(2);
const isStandaloneMode = cliArgs.some((arg, index) => (
  arg === '--mode=standalone'
  || ((arg === '--mode' || arg === '-m') && cliArgs[index + 1] === 'standalone')
));
if (isStandaloneMode && process.env.VITE_SHINIAN_STANDALONE === undefined) {
  process.env.VITE_SHINIAN_STANDALONE = '1';
}

const cli = new URL(vitePackage.bin.vite, import.meta.resolve('vite/package.json'));
process.argv.splice(1, 1, fileURLToPath(cli), 'build');
await import(cli.href);
