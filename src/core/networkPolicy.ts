/**
 * 拾念 SHINIAN · 全局联网策略（DESKTOP-002 §6）
 *
 * 本模块定义"一次出站是否被允许"的**唯一判定入口**，供所有出站通道复用。
 * 设计目标：把"是否联网"从散落在各处的 ad-hoc 判断，收敛为一个可审计、可测试的策略。
 *
 * ─────────────────────────────────────────────────────────────
 * 等级定义（与 `toolRegistry.ts` 的 `RiskLevel: 'L0'..'L3'` 是**两个不同概念**）
 * ─────────────────────────────────────────────────────────────
 *   L0 纯离线基础功能      —— 念头/主题/实践/经验/知识浏览/检索/导出，绝不依赖网络
 *   L1 用户配置的本机模型  —— 仅回环地址（127.0.0.1 / ::1 / localhost）
 *   L2 用户授权的远程 BYOK —— 用户显式授权的远程模型端点
 *   L3 用户授权的联网研究  —— GitHub / Crossref / 第三方 MCP 等外部检索
 *
 * ⚠️ 命名冲突警示：`toolRegistry` 的 `RiskLevel`（L0 只读 / L1 草案 / L2 / L3 高风险）
 *    是**工具执行风险**，不是联网等级。两者不得互相赋值或比较。
 *
 * ─────────────────────────────────────────────────────────────
 * 默认姿态（P0-01 已收口后的统一口径）
 * ─────────────────────────────────────────────────────────────
 *   · desktop 模式：默认允许 L1（用户自配本机模型）与 L2（用户显式配置的远程 BYOK 模型），
 *     L3（联网研究/第三方 MCP）默认关闭需显式授权；未配置模型时不发外网；
 *     当 `offlineOnly` 生效（`SHINIAN_OFFLINE_ONLY=1`）时自动收紧到 L1，任何非回环目标一律拒绝
 *     （`desktop_offline_remote_blocked`）。
 *   · web 模式（自部署）：maxLevel = 3，且 `offlineOnly` 默认 false ⇒ **与改造前行为完全一致**。
 *     这一条是硬约束：本轮不得因新增策略而让既有 Web 功能回归。
 *
 * ─────────────────────────────────────────────────────────────
 * 纪律
 * ─────────────────────────────────────────────────────────────
 *   · 导入本模块**零副作用**：不读 env、不发请求、不建目录、不开库。
 *   · 授权状态是**进程内**可变状态（与 `runtimeState.ts` 同一定位），
 *     持久化由调用方负责（`app-config.json` / ai 设置），本模块不做磁盘 IO。
 *   · **本机地址不代表其服务一定不联网**（§5 明确要求）：L1 只约束"目标地址是本机"，
 *     不构成"该本机服务不会向上游转发"的保证。该风险由运行时审计承担，不在本模块伪装解决。
 *
 * 状态：UNVERIFIED — 本轮仅源码与静态检查，未发起任何真实出站。
 */
import { getOfflineOnly, isLoopbackUrl, getRuntimeMode } from './runtimeState';

/** 联网等级（0–3）。语义见文件头。 */
export type NetworkLevel = 0 | 1 | 2 | 3;

/**
 * 出站能力分类。调用方在发起请求时**必须**声明，用于映射到等级与授权开关。
 *
 * ARCH-001B B5：把原本混在 `research` 里的三种能力拆开——
 *  - `local-model`：本机模型服务（回环）
 *  - `remote-model`：远程 BYOK / OpenAI Compatible 端点
 *  - `research`：外部检索（GitHub / Crossref / MCP / 任意用户 URL 抓取）
 *  - `web-access`：网页正文读取与联网搜索（与外部研究分开授权）
 *  - `remote-sync`：多端增量同步（**与联网研究完全独立**，否则关掉研究就会误伤同步）
 */
export type NetworkCapability = 'local-model' | 'remote-model' | 'research' | 'web-access' | 'remote-sync';

/** 能力 → 所需等级。 */
export const NETWORK_LEVEL_OF: Readonly<Record<NetworkCapability, NetworkLevel>> = Object.freeze({
  'local-model': 1,
  'remote-model': 2,
  research: 3,
  'web-access': 3,
  'remote-sync': 3,
});

/** 用户授权开关（进程内视图；持久化由调用方负责）。 */
export interface NetworkGrants {
  /** L1：允许使用本机模型服务。 */
  readonly allowLocalModel: boolean;
  /** L2：允许使用远程 BYOK 模型。 */
  readonly allowRemoteModel: boolean;
  /** L3：允许联网研究。 */
  readonly allowResearch: boolean;
  /** L3：允许网页正文读取与联网搜索（与外部研究分开授权）。 */
  readonly allowWebAccess: boolean;
  /** L3：允许多端增量同步（与外部研究分开授权）。 */
  readonly allowRemoteSync: boolean;
}

/** 能力 → 对应的授权开关（**唯一映射**，判定与展示都读它，避免两处口径漂移）。 */
export const GRANT_OF: Readonly<Record<NetworkCapability, keyof NetworkGrants>> = Object.freeze({
  'local-model': 'allowLocalModel',
  'remote-model': 'allowRemoteModel',
  research: 'allowResearch',
  'web-access': 'allowWebAccess',
  'remote-sync': 'allowRemoteSync',
});

/**
 * 默认授权：非严格离线（offlineOnly=false）时默认放行 L1（本机模型）、L2（远程 BYOK 模型）
 * 与 L3（联网搜索/网页读取/外部研究），用户可随时在设置页一键关闭 L3 联网。
 * 未触发对应功能时不会发起任何外部请求；若显式开启 `offlineOnly`，则自动收紧到 L1。
 */
export const DEFAULT_NETWORK_GRANTS: NetworkGrants = Object.freeze({
  allowLocalModel: true,
  allowRemoteModel: true,
  allowResearch: true,
  allowWebAccess: true,
  allowRemoteSync: true,
});

let grants: NetworkGrants = DEFAULT_NETWORK_GRANTS;

/** 写入用户授权（由设置读写方调用；本模块不落盘）。 */
export function setNetworkGrants(next: Partial<NetworkGrants>): void {
  grants = {
    allowLocalModel: next.allowLocalModel ?? grants.allowLocalModel,
    allowRemoteModel: next.allowRemoteModel ?? grants.allowRemoteModel,
    allowResearch: next.allowResearch ?? grants.allowResearch,
    allowWebAccess: next.allowWebAccess ?? grants.allowWebAccess,
    allowRemoteSync: next.allowRemoteSync ?? grants.allowRemoteSync,
  };
}

/** 读取当前授权快照（供前端/诊断展示，不含任何敏感值）。 */
export function getNetworkGrants(): NetworkGrants {
  return grants;
}

/** 生效策略快照（可对外展示，用于前端"离线与联网策略"状态位）。 */
export interface NetworkPolicy {
  readonly runtimeMode: 'web' | 'desktop' | null;
  readonly offlineOnly: boolean;
  readonly maxLevel: NetworkLevel;
  readonly grants: NetworkGrants;
  /** 逐能力的最终结论（判定与前端展示共用同一份，保证「显示 = 实际执行」）。 */
  readonly capabilities: Readonly<Record<NetworkCapability, CapabilityDecision>>;
  /** 人类可读的判定依据，便于审计与排障。 */
  readonly reason: string;
}

export type CapabilityDecision = {
  readonly allowed: boolean;
  readonly level: NetworkLevel;
  readonly grant: keyof NetworkGrants;
  /** 拒绝原因代码（允许时为空）。 */
  readonly deniedBy: OutboundDeniedCode | null;
};

function levelFromGrants(g: NetworkGrants): NetworkLevel {
  // 标量 maxLevel 只表达「**数据/模型**访问等级」：研究或网页访问任一开启即为 L3。
  // `allowRemoteSync` **刻意不计入**：远端同步是正交的独立授权轴
  // （见 authorizeOutbound 里对 remote-sync 的单独判定），
  // 否则「关掉联网研究」不会让 maxLevel 从 3 降到 2，与用户可见的收紧语义冲突。
  if (g.allowResearch || g.allowWebAccess) return 3;
  if (g.allowRemoteModel) return 2;
  if (g.allowLocalModel) return 1;
  return 0;
}

function decideCapabilities(grants: NetworkGrants, offlineOnly: boolean): Record<NetworkCapability, CapabilityDecision> {
  const out = {} as Record<NetworkCapability, CapabilityDecision>;
  for (const capability of Object.keys(GRANT_OF) as NetworkCapability[]) {
    const grant = GRANT_OF[capability];
    const level = NETWORK_LEVEL_OF[capability];
    let deniedBy: OutboundDeniedCode | null = null;
    if (offlineOnly && level > 1) {
      deniedBy = 'desktop_offline_remote_blocked';
    } else if (!grants[grant]) {
      deniedBy = 'network_level_not_granted';
    }
    out[capability] = { allowed: deniedBy === null, level, grant, deniedBy };
  }
  return out;
}

/**
 * 解析当前生效策略。
 *
 * - web：`maxLevel = 3`（保持既有自部署行为），除非显式 `offlineOnly`。
 * - desktop：`maxLevel = min(授权等级, offlineOnly ? 1 : 3)`。
 *   `offlineOnly` 时即使授了 L2/L3 也不放行远程——离线口径优先于用户授权。
 *
 * 授权来源合并（进程内 `grants` 与环境变量取并集，且受 `offlineOnly` 上限约束）：
 *   · L1/L2：`DEFAULT_NETWORK_GRANTS` 默认开放用户主动配置的本机/远程 BYOK 模型（亦兼容 `SHINIAN_DESKTOP_ALLOW_REMOTE=1`）；
 *   · L3：`SHINIAN_ALLOW_RESEARCH=1`（默认关闭，需显式授权，桌面壳层默认硬置 `0`）；
 *   · `offlineOnly`：若启用，优先于用户授权，统一压低上限至 L1。
 */
export function resolveNetworkPolicy(): NetworkPolicy {
  const runtimeMode = getRuntimeMode();
  const offlineOnly = getOfflineOnly();

  if (runtimeMode !== 'desktop') {
    // Web/未装配：**必须同样尊重用户授权**（B5 修复点）。
    // 旧实现无条件给 maxLevel=3，于是「Web 里关掉联网研究」根本不生效——
    // 用户以为关了，实际仍会出网。默认授权全开，所以对默认用户行为零变化。
    const granted = levelFromGrants(grants);
    const maxLevel: NetworkLevel = (offlineOnly ? Math.min(granted, 1) : granted) as NetworkLevel;
    return {
      runtimeMode,
      offlineOnly,
      maxLevel,
      grants,
      capabilities: decideCapabilities(grants, offlineOnly),
      reason: offlineOnly
        ? 'web 模式下显式开启 SHINIAN_OFFLINE_ONLY=1，收紧到 L1'
        : `web 模式：按用户授权上限 = L${granted}`,
    };
  }

  const env = process.env;
  const effectiveGrants: NetworkGrants = {
    allowLocalModel: grants.allowLocalModel,
    allowRemoteModel: grants.allowRemoteModel || env.SHINIAN_DESKTOP_ALLOW_REMOTE === '1',
    allowResearch: grants.allowResearch || env.SHINIAN_ALLOW_RESEARCH === '1',
    allowWebAccess: grants.allowWebAccess || env.SHINIAN_ALLOW_RESEARCH === '1',
    allowRemoteSync: grants.allowRemoteSync,
  };
  const granted = levelFromGrants(effectiveGrants);
  const maxLevel: NetworkLevel = (offlineOnly ? Math.min(granted, 1) : granted) as NetworkLevel;

  return {
    runtimeMode,
    offlineOnly,
    maxLevel,
    grants: effectiveGrants,
    capabilities: decideCapabilities(effectiveGrants, offlineOnly),
    reason: offlineOnly
      ? `desktop 离线锁定：授权等级=${granted} 但 offlineOnly 生效，上限压到 L1`
      : `desktop 已显式放行远程：上限 = 授权 L${granted}`,
  };
}

/** 允许 / 拒绝。拒绝时 `code` 用于前端与日志映射，`detail` 不含量敏值。 */
export type OutboundDecision =
  | { readonly allowed: true; readonly level: NetworkLevel; readonly capability: NetworkCapability }
  | { readonly allowed: false; readonly code: OutboundDeniedCode; readonly detail: string; readonly capability: NetworkCapability };

export type OutboundDeniedCode =
  /** 等级未授权（L2/L3 未开）。 */
  | 'network_level_not_granted'
  /** 桌面离线模式下试图访问非回环地址。 */
  | 'desktop_offline_remote_blocked'
  /** 地址无法解析（交给上游做可达性错误处理，但这里不视为放行）。 */
  | 'network_target_unresolvable';

/**
 * **统一出站判定入口**。所有出站通道都应在真正 `fetch` 之前调用它。
 *
 * 判定顺序（fail-closed）：
 *   1. 能力所需的等级 > 生效上限 → 拒绝（`network_level_not_granted`）。
 *   2. `offlineOnly` 且目标非回环 → 拒绝（`desktop_offline_remote_blocked`）。
 *   3. 目标 URL 无法解析 → 拒绝（`network_target_unresolvable`），由调用方按可达性错误处理。
 *   4. 其余放行。
 *
 * 注意：本函数**不**替代 `assertRequestUrlAllowed()` 的私网/DNS 检查——
 * 那一层解决的是"目标是否在本机/内网"，本层解决的是"该等级是否被授权"。两层叠加使用。
 */
export function authorizeOutbound(input: {
  readonly url: string;
  readonly capability: NetworkCapability;
  readonly policy?: NetworkPolicy;
}): OutboundDecision {
  const policy = input.policy ?? resolveNetworkPolicy();
  const capability = input.capability;

  // 先解析目标：回环地址属于"本机"，其等级恒为 L1，与调用方声明的能力无关。
  // 否则一个声明为 remote-model 的调用方指向 127.0.0.1 时会被误判成 L2 而拒绝，
  // 与 §6「L1 = 用户配置的本机模型服务」冲突。
  let loopback: boolean;
  try {
    const parsed = new URL(input.url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return {
        allowed: false,
        code: 'network_target_unresolvable',
        capability,
        detail: `不支持的协议：${parsed.protocol}`,
      };
    }
    loopback = isLoopbackUrl(input.url);
  } catch {
    return {
      allowed: false,
      code: 'network_target_unresolvable',
      capability,
      detail: '地址无法解析为合法 URL。',
    };
  }

  const required: NetworkLevel = loopback ? 1 : NETWORK_LEVEL_OF[capability];

  // 顺序很重要（model-audit MAJOR-2）：离线拒绝必须**先于**等级拒绝，
  // 否则桌面离线时非回环目标会先命中 `network_level_not_granted`，
  // 遮蔽既有 `desktop_offline_remote_blocked` 语义，用户看到的错误码也随之漂移。
  if (policy.offlineOnly && !loopback) {
    return {
      allowed: false,
      code: 'desktop_offline_remote_blocked',
      capability,
      detail: '离线模式生效：只允许回环地址。该约束由 P0-01 未闭合而强制。',
    };
  }

  // B5：能力级授权（不是只看标量 maxLevel）。
  // 标量上限表达不了「关掉研究但保留同步」这类组合，所以逐能力判一次。
  const grantKey = GRANT_OF[capability];
  if (!loopback && !policy.grants[grantKey]) {
    return {
      allowed: false,
      code: 'network_level_not_granted',
      capability,
      detail: `该通道需要用户显式授权（${grantKey}），当前未授权。依据：${policy.reason}`,
    };
  }

  if (required > policy.maxLevel) {
    // remote-sync 有自己的授权轴（allowRemoteSync），不受数据/模型等级标量约束：
    // 同步既不是"模型调用"也不是"联网研究"，把它压在 L3 标量下会让
    // 「关掉研究」连带掐断多端同步（B5-03 已锁死的反例）。
    if (capability === 'remote-sync') {
      return { allowed: true, level: required, capability };
    }
    return {
      allowed: false,
      code: 'network_level_not_granted',
      capability,
      detail: `该通道需要 L${required}（${capability}${loopback ? '，回环目标' : ''}），当前策略上限为 L${policy.maxLevel}。依据：${policy.reason}`,
    };
  }

  return { allowed: true, level: required, capability };
}

/**
 * 基础功能（L0）的离线自证清单。
 *
 * §6 要求"念头、主题、实践、经验、知识浏览、检索、数据导出等基础功能不得依赖外网"。
 * 本常量把该要求固化为**可被静态检查引用**的清单，供审计脚本逐条核对
 * （见 `output/desktop-002/evidence/verify-l0.mjs`）。它本身不执行任何判定。
 */
export const L0_OFFLINE_BASELINE: readonly { readonly feature: string; readonly entry: string }[] = Object.freeze([
  { feature: '念头记录', entry: 'src/server/workspaceRoutes.ts' },
  { feature: '主题工作空间', entry: 'src/server/topicService.ts' },
  { feature: '实践与经验', entry: 'src/server/practiceService.ts' },
  { feature: '知识浏览与关系', entry: 'src/server/knowledgeService.ts' },
  { feature: '检索与搜索', entry: 'src/server/workspaceRoutes.ts' },
  { feature: '数据导出', entry: 'src/server/topicExportService.ts' },
  { feature: '记忆管理', entry: 'src/server/workspaceRoutes.ts' },
]);
