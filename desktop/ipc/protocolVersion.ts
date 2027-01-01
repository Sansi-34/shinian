/**
 * SHINIAN-ARCH-001C · IPC 协议版本（零 electron 依赖）。
 *
 * 为什么单独成文件：`ipcValidators.ts` import 了 electron，无法在纯 Node 测试里加载。
 * 把「版本判定」抽成零依赖纯函数，就能让主进程与单测用**同一份**实现，
 * 而不是测试里另写一份规则（那样测试永远绿，规则却可能被改坏）。
 */

/**
 * IPC 协议版本。preload 与主进程是两个独立编译产物，版本可能错配；
 * 没有版本号时这种错配只会表现为「某通道莫名返回 undefined」，极难定位。
 */
export const IPC_PROTOCOL_VERSION = 1 as const;

/** 旧 preload（未声明版本）被容忍的下限。 */
export const IPC_PROTOCOL_MIN_ACCEPTED = 0 as const;

export type IpcProtocolCheckCode = 'ok' | 'ipc_protocol_missing' | 'ipc_protocol_mismatch';

export type IpcProtocolCheck = {
  readonly ok: boolean;
  readonly code: IpcProtocolCheckCode;
  readonly detail: string;
};

/**
 * 判断一次 invoke 的协议版本是否可接受。
 *
 * @param actual preload 声明的版本（`undefined` 表示旧桥未声明）
 * @param requiresProtocolVersion 该通道是否为写通道（要求显式版本）
 */
export function checkIpcProtocolVersion(input: {
  readonly actual: number | undefined;
  readonly requiresProtocolVersion: boolean;
}): IpcProtocolCheck {
  const declared = input.actual;
  const actual = declared ?? IPC_PROTOCOL_MIN_ACCEPTED;
  if (!Number.isInteger(actual) || actual < IPC_PROTOCOL_MIN_ACCEPTED || actual > IPC_PROTOCOL_VERSION) {
    return {
      ok: false,
      code: 'ipc_protocol_mismatch',
      detail: `IPC 协议版本不兼容（preload=${String(declared)}，主进程=${IPC_PROTOCOL_VERSION}）。`
        + '请完全退出拾念后重新启动；若仍失败，请重新安装本次版本（preload 与主进程必须来自同一次构建）。',
    };
  }
  if (input.requiresProtocolVersion && declared === undefined) {
    return {
      ok: false,
      code: 'ipc_protocol_missing',
      detail: '该写操作要求 preload 声明 IPC 协议版本；当前预加载脚本过旧，已拒绝写入。'
        + '请完全退出拾念后重新启动以加载新的预加载脚本。',
    };
  }
  return { ok: true, code: 'ok', detail: 'ok' };
}
