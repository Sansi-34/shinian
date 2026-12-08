/**
 * 拾念 SHINIAN · Core 进程级运行时状态（DESKTOP-001A）
 *
 * 与 `runtimeConfig.ts` 的分工：
 *   - `runtimeConfig.ts`：纯类型 + 纯函数，零可变状态；
 *   - 本文件：**进程内唯一**的可变运行时状态（离线门禁开关、启动模式、自动启动抑制标记）
 *     与几个纯判定辅助（回环地址识别）。
 *
 * 导入本模块零副作用（只声明模块级变量，不读 env、不建目录、不开库、不读密钥）。
 *
 * 使用者：
 *  - `src/server/index.ts`：`createApp()` 写入 runtimeMode / offlineOnly / instanceId；
 *  - `src/server/aiProvider.ts`：请求期读取 `getOfflineOnly()` 做远程地址拒绝；
 *  - `src/core/desktopCoreEntry.ts`：`suppressCoreAutostart()` 抑制 Web 自启动分支。
 *
 * 状态：UNVERIFIED — 本轮仅源码与静态检查。
 */
import type { RuntimeMode } from './runtimeConfig';

let currentRuntimeMode: RuntimeMode | null = null;
let offlineOnlyActive = false;
let currentInstanceId: string | null = null;
let coreAutostartSuppressed = false;

/** 写入启动模式（由 createApp 调用）。 */
export function setRuntimeMode(mode: RuntimeMode): void {
  currentRuntimeMode = mode;
}

/** 读取启动模式；未装配时为 null。 */
export function getRuntimeMode(): RuntimeMode | null {
  return currentRuntimeMode;
}

/** 写入离线门禁开关（由 createApp 依据 `resolveOfflineOnly()` 结果调用）。 */
export function setOfflineOnly(value: boolean): void {
  offlineOnlyActive = value;
}

/** 读取离线门禁开关；缺省 false（= Web 现状，不做任何新增拦截）。 */
export function getOfflineOnly(): boolean {
  return offlineOnlyActive;
}

/** 记录 Core 实例身份（由 createApp 调用，供 `getCoreInstanceId()` 复用，不新造第二套身份）。 */
export function setCoreInstanceId(instanceId: string | null): void {
  currentInstanceId = instanceId;
}

/** 读取当前 Core 实例身份。 */
export function getRuntimeInstanceId(): string | null {
  return currentInstanceId;
}

/**
 * 抑制 `src/server/index.ts` 模块底部的"直接运行即 listen"自启动分支。
 *
 * 背景：桌面模式由 `desktopCoreEntry.ts` 在收到 init 消息后才 import 该模块，
 * 若自启动分支照常执行，就会用 env 里的仓库路径去开真实 `db/`（P0 级数据事故）。
 * 因此桌面入口在动态 import 之前调用本函数；另有 `SHINIAN_NO_AUTOSTART=1`
 * 与 `SHINIAN_RUNTIME_MODE=desktop` 两个环境变量作为等价的外部开关。
 */
export function suppressCoreAutostart(): void {
  coreAutostartSuppressed = true;
}

/** 是否应跳过多进程入口自启动（由 index.ts 在模块底部查询）。 */
export function isCoreAutostartSuppressed(env: NodeJS.ProcessEnv = process.env): boolean {
  if (coreAutostartSuppressed) return true;
  if (env.SHINIAN_NO_AUTOSTART === '1') return true;
  if (env.SHINIAN_RUNTIME_MODE === 'desktop') return true;
  return false;
}

/**
 * 判断主机名是否为**回环**地址（桌面离线模式的唯一放行口径）。
 *
 * 只认 127.0.0.0/8、::1、localhost 与 *.localhost（含 ::ffff:127.x）。
 * **内网地址（10/172.16-31/192.168/169.254、fc00::/7、fe80::/10）不算回环**，
 * 桌面离线模式下同样拒绝——避免"本机代理"被替换成局域网另一台机器。
 */
export function isLoopbackHostname(hostname: string): boolean {
  let host = hostname.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  host = host.replace(/\.$/, '');
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.startsWith('::ffff:')) {
    const mapped = host.slice('::ffff:'.length);
    if (/^\d+\.\d+\.\d+\.\d+$/.test(mapped)) return isLoopbackHostname(mapped);
  }
  if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
  if (/^127\.\d+\.\d+\.\d+$/.test(host)) {
    const octets = host.split('.').map((part) => Number(part));
    return octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255);
  }
  return false;
}

/** 判断完整 URL 是否指向回环地址（解析失败按"非回环"处理，fail closed）。 */
export function isLoopbackUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return isLoopbackHostname(url.hostname);
  } catch {
    return false;
  }
}
