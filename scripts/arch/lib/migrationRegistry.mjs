/**
 * 拾念 SHINIAN · ARCH-001H / ARCH-001H.1 迁移单一事实源与 Git 字节保真统一导出门面。
 *
 * 严格无环分层：
 *   - ./migrationAuthority.mjs    纯 A/B/C/D 权威源与磁盘/清单核验（无 Git 依赖）
 *   - ./migrationGitFidelity.mjs  Git 对象层、.gitattributes 与 --git-tree 纯只读严检
 */

export * from './migrationAuthority.mjs';
export * from './migrationGitFidelity.mjs';
