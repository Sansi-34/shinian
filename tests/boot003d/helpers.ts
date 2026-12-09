/**
 * DESKTOP-BOOT-003D · A 项纯逻辑单元测试的共享工具。
 *
 * 只用 `node:fs` / `node:os` 在系统临时目录里造**隔离的合成目录**：
 * 不打开任何真实数据库、不连接网络、不启动 Electron / Fastify / Core 进程。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const createdRoots: string[] = [];

/**
 * 建一个唯一的临时根目录。
 *
 * 默认名字里带中文与空格：这正是「中文及空格路径处理」用例要覆盖的输入，
 * 同时也保证后续所有基于它的路径（锁文件、密钥目录、构建产物目录）都在同口径下受测。
 */
export function makeTempRoot(label = '拾念 003d 单元 测试'): string {
  // 还原 Windows 8.3 短名（如 GitHub Runner 的 RUNNER~1 → runneradmin）及 macOS /var 符号链接
  const baseTmp = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(baseTmp, `${label}-`));
  createdRoots.push(root);
  return root;
}

/** 递归删除本文件创建的全部临时目录（测试收尾/进程退出时调用）。 */
export function cleanupTempRoots(): void {
  while (createdRoots.length > 0) {
    const root = createdRoots.pop();
    if (root === undefined) continue;
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言结论（临时目录由 OS 兜底回收）。
    }
  }
}

/** 确保目录存在并返回该目录。 */
export function ensureDir(dirPath: string): string {
  fs.mkdirSync(dirPath, { recursive: true });
  return dirPath;
}

/** 写文本文件（自动建父目录）。 */
export function writeTextFile(filePath: string, content: string): string {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}
