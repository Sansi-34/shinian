// 拾念 · 个人界面偏好与账户级全局记忆设置同步（TASK-009C-01B §08）
// 注意：
// 1. 账户级全局长期记忆开关已迁移至服务端持久化（GET / PUT /api/settings/memory），跨浏览器一致生效；
// 2. 迁移规则严禁静默扩大用户已有授权：仅当旧 localStorage 为显式关闭且服务端仍为默认开启时才同步收敛为关闭；
// 3. 正式个人记忆与候选记忆 100% 存储于服务端数据库，绝不使用 localStorage 冒充长期记忆。
import { useCallback, useEffect, useState } from 'react';
import api from '../api';

export const DEFAULT_CALENDAR_COLOR = '#2c5282';

export const CALENDAR_COLOR_PRESETS = [
  { name: '石板蓝（默认）', value: '#2c5282' },
  { name: '松烟青', value: '#2f6f5e' },
  { name: '墨灰', value: '#3f3f46' },
  { name: '赭石金', value: '#b45309' },
  { name: '靛紫', value: '#5b3a8a' },
  { name: '绛红', value: '#992b24' },
] as const;

const COLOR_KEY = 'shinian.calendar-color';
const MODELS_KEY = 'shinian.recent-models';
const LEGACY_MEMORY_ENABLED_KEY = 'shinian.long-term-memory-enabled';
const MEMORY_MIGRATED_KEY = 'shinian.long-term-memory-migrated.v1';
const MCP_ENABLED_KEY = 'shinian.mcp-tools-enabled';
const LEGACY_LOCAL_CANDIDATES_KEY = 'shinian.memory-candidates.v1';
const FONT_SCALE_KEY = 'shinian.font-scale.v1';
const MOTION_PREF_KEY = 'shinian.motion-pref.v1';
const PREF_EVENT = 'shinian:prefs-changed';
const MEMORY_SETTING_EVENT = 'shinian:server-memory-setting-changed';

export type FontScale = 'compact' | 'standard' | 'comfortable';
export type MotionPref = 'system' | 'reduce';

export function readFontScale(): FontScale {
  try {
    const raw = localStorage.getItem(FONT_SCALE_KEY);
    if (raw === 'compact' || raw === 'standard' || raw === 'comfortable') return raw;
  } catch {
    /* ignore */
  }
  return 'standard';
}

export function applyFontScaleToDocument(scale: FontScale): void {
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.dataset.fontScale = scale;
  }
}

export function readMotionPref(): MotionPref {
  try {
    const raw = localStorage.getItem(MOTION_PREF_KEY);
    if (raw === 'system' || raw === 'reduce') return raw;
  } catch {
    /* ignore */
  }
  return 'system';
}

export function applyMotionPrefToDocument(pref: MotionPref): void {
  if (typeof document !== 'undefined' && document.documentElement) {
    if (pref === 'reduce') {
      document.documentElement.dataset.reduceMotion = 'true';
    } else {
      delete document.documentElement.dataset.reduceMotion;
    }
  }
}

export function prefersReducedMotionNow(): boolean {
  if (readMotionPref() === 'reduce') return true;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }
  return false;
}

// 启动时同步应用个人阅读字号与减少动态效果设置，避免首屏跳变
applyFontScaleToDocument(readFontScale());
applyMotionPrefToDocument(readMotionPref());

// 主动清理旧版残留的浏览器本地候选记忆缓存，确保状态完全以服务端数据库为准
try {
  if (typeof localStorage !== 'undefined') {
    localStorage.removeItem(LEGACY_LOCAL_CANDIDATES_KEY);
  }
} catch {
  /* ignore */
}

export function readRecentModelIds(): string[] {
  try {
    const raw = localStorage.getItem(MODELS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 20);
  } catch {
    return [];
  }
}

export function rememberRecentModelId(modelId: string): string[] {
  const id = modelId.trim();
  if (!id) return readRecentModelIds();
  const next = [id, ...readRecentModelIds().filter((m) => m !== id)].slice(0, 20);
  try {
    localStorage.setItem(MODELS_KEY, JSON.stringify(next));
  } catch {
    /* ignore */
  }
  return next;
}

export function normalizeHexColor(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_CALENDAR_COLOR;
  const trimmed = raw.trim();
  return /^#[0-9a-fA-F]{6}$/.test(trimmed) ? trimmed.toLowerCase() : DEFAULT_CALENDAR_COLOR;
}

export function readCalendarColor(): string {
  try {
    return normalizeHexColor(localStorage.getItem(COLOR_KEY));
  } catch {
    return DEFAULT_CALENDAR_COLOR;
  }
}

export function useCalendarColor(): [string, (hex: string) => void] {
  const [color, setColor] = useState<string>(readCalendarColor);

  useEffect(() => {
    const sync = () => setColor(readCalendarColor());
    window.addEventListener(PREF_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(PREF_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);

  function update(next: string) {
    const safe = normalizeHexColor(next);
    try {
      localStorage.setItem(COLOR_KEY, safe);
    } catch {
      /* ignore */
    }
    setColor(safe);
    window.dispatchEvent(new Event(PREF_EVENT));
  }

  return [color, update];
}

function readLegacyLocalMemoryDisabled(): boolean {
  try {
    const raw = localStorage.getItem(LEGACY_MEMORY_ENABLED_KEY);
    return raw === '0' || raw === 'false';
  } catch {
    return false;
  }
}

function clearLegacyLocalMemoryKey(): void {
  try {
    localStorage.removeItem(LEGACY_MEMORY_ENABLED_KEY);
    localStorage.setItem(MEMORY_MIGRATED_KEY, '1');
  } catch {
    /* ignore */
  }
}

export type MemorySettingConfirmationState =
  | 'syncing'
  | 'confirmed'
  | 'pending_confirm'
  | 'failed'
  | 'unverified';

let cachedServerMemoryEnabled: boolean | null = null;
let pendingServerMemoryEnabled: boolean | null = null;
let serverMemorySynced = false;
let serverMemorySaving = false;
let serverMemoryConfirmationState: MemorySettingConfirmationState = 'syncing';
let serverMemoryLastConfirmedAt: number | null = null;
let serverMemoryError: string | null = null;
let serverMemorySyncError: string | null = null;
let inflightSync: Promise<boolean> | null = null;

function formatMemorySettingError(err: unknown, fallback: string): string {
  const anyErr = err as { status?: number; body?: { message?: string; error?: string }; message?: string };
  if (anyErr?.status === 401) return '登录会话已失效，后端未确认此次修改，请重新登录后重试。';
  if (anyErr?.status === 403) return '请求被服务端拒绝，长期记忆授权未被修改。';
  if (anyErr?.status === 0 || anyErr?.message === 'Failed to fetch' || err instanceof TypeError) {
    return '无法连接本地后端服务，长期记忆授权变更未获服务端确认。';
  }
  if (typeof anyErr?.body?.message === 'string' && anyErr.body.message.trim()) {
    return anyErr.body.message.trim();
  }
  if (typeof anyErr?.message === 'string' && anyErr.message.trim()) {
    return anyErr.message.trim();
  }
  return fallback;
}

function notifyMemorySettingChanged() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(MEMORY_SETTING_EVENT));
  }
}

/**
 * 从服务端同步账户级全局长期记忆开关（GET /api/settings/memory）。
 * 迁移边界：若本浏览器旧 localStorage 明确关闭过（0/false）且服务端仍为默认 true，
 * 为避免静默扩大用户已有授权，仅执行单向收紧迁移（PUT false）并清除旧本地项；
 * 绝不用旧本地 true 去覆盖服务端已关闭状态。
 */
export async function syncLongTermMemorySetting(): Promise<boolean> {
  if (inflightSync) return inflightSync;
  if (!serverMemorySynced && !serverMemorySaving) {
    serverMemoryConfirmationState = 'syncing';
    notifyMemorySettingChanged();
  }
  inflightSync = (async () => {
    try {
      const res = await api.getMemorySettings();
      let authoritative = Boolean(res.longTermMemoryEnabled);

      let alreadyMigrated = false;
      try {
        alreadyMigrated = localStorage.getItem(MEMORY_MIGRATED_KEY) === '1';
      } catch {
        alreadyMigrated = true;
      }

      if (!alreadyMigrated && readLegacyLocalMemoryDisabled() && authoritative === true) {
        try {
          const tightened = await api.updateMemorySettings(false);
          authoritative = Boolean(tightened.longTermMemoryEnabled);
          clearLegacyLocalMemoryKey();
        } catch {
          // 迁移写入失败时保守保持关闭态，绝不静默扩大授权
          authoritative = false;
        }
      } else if (!alreadyMigrated) {
        clearLegacyLocalMemoryKey();
      }

      cachedServerMemoryEnabled = authoritative;
      serverMemorySynced = true;
      serverMemoryLastConfirmedAt = Date.now();
      serverMemorySyncError = null;
      if (!serverMemorySaving) {
        serverMemoryConfirmationState = 'confirmed';
        serverMemoryError = null;
      }
      notifyMemorySettingChanged();
      return authoritative;
    } catch (err) {
      // 未登录或后端暂不可达时绝不伪造服务端已确认状态
      serverMemorySyncError = formatMemorySettingError(
        err,
        '暂无法连接本地后端核实长期记忆设置，当前状态尚未获后端确认。'
      );
      if (!serverMemorySaving && !serverMemorySynced) {
        serverMemoryConfirmationState = 'unverified';
      }
      notifyMemorySettingChanged();
      return readLongTermMemoryEnabled();
    } finally {
      inflightSync = null;
    }
  })();
  return inflightSync;
}

/**
 * 读取用于请求收窄的长期记忆状态：
 * - 若用户刚刚发起「关闭」且正在等待后端确认，立即按关闭态保守收窄后续请求；
 * - 若用户刚刚发起「开启」但尚未获得后端确认，仍保持先前确认值不提前扩大授权。
 */
export function readLongTermMemoryEnabled(): boolean {
  if (pendingServerMemoryEnabled === false) return false;
  if (cachedServerMemoryEnabled !== null) return cachedServerMemoryEnabled;
  // 服务端尚未返回前的保守初始值：若本机旧偏好曾明确关闭则默认按关闭渲染，避免短暂误开
  return !readLegacyLocalMemoryDisabled();
}

/** 界面显示值：立即反映用户刚切换的目标态（同时通过 confirmationState 明确标示是否已获后端确认）。 */
export function readDisplayedLongTermMemoryEnabled(): boolean {
  if (pendingServerMemoryEnabled !== null) return pendingServerMemoryEnabled;
  return readLongTermMemoryEnabled();
}

export async function writeLongTermMemoryEnabled(enabled: boolean): Promise<boolean> {
  pendingServerMemoryEnabled = enabled;
  serverMemorySaving = true;
  serverMemoryConfirmationState = 'pending_confirm';
  serverMemoryError = null;
  notifyMemorySettingChanged();
  try {
    const res = await api.updateMemorySettings(enabled);
    cachedServerMemoryEnabled = Boolean(res.longTermMemoryEnabled);
    pendingServerMemoryEnabled = null;
    serverMemorySynced = true;
    serverMemoryLastConfirmedAt = Date.now();
    serverMemoryConfirmationState = 'confirmed';
    serverMemoryError = null;
    serverMemorySyncError = null;
    clearLegacyLocalMemoryKey();
    return cachedServerMemoryEnabled;
  } catch (err) {
    // 后端未确认时立即回退显示值并明确反馈失败，绝不假装成功
    pendingServerMemoryEnabled = null;
    serverMemoryConfirmationState = 'failed';
    serverMemoryError = formatMemorySettingError(
      err,
      '保存账户级全局长期记忆设置失败，后端未确认此次更改，请重试。'
    );
    throw err;
  } finally {
    serverMemorySaving = false;
    notifyMemorySettingChanged();
  }
}

export type LongTermMemorySettingMeta = {
  synced: boolean;
  saving: boolean;
  error: string | null;
  syncError: string | null;
  confirmationState: MemorySettingConfirmationState;
  confirmedValue: boolean | null;
  pendingValue: boolean | null;
  lastConfirmedAt: number | null;
  source: 'server';
  refresh: () => Promise<boolean>;
};

export function useLongTermMemoryEnabled(): [
  boolean,
  (enabled: boolean) => Promise<void>,
  LongTermMemorySettingMeta,
] {
  const [enabled, setEnabled] = useState<boolean>(readDisplayedLongTermMemoryEnabled);
  const [synced, setSynced] = useState<boolean>(serverMemorySynced);
  const [saving, setSaving] = useState<boolean>(serverMemorySaving);
  const [confirmationState, setConfirmationState] = useState<MemorySettingConfirmationState>(
    serverMemoryConfirmationState
  );
  const [confirmedValue, setConfirmedValue] = useState<boolean | null>(cachedServerMemoryEnabled);
  const [pendingValue, setPendingValue] = useState<boolean | null>(pendingServerMemoryEnabled);
  const [lastConfirmedAt, setLastConfirmedAt] = useState<number | null>(serverMemoryLastConfirmedAt);
  const [error, setError] = useState<string | null>(serverMemoryError);
  const [syncError, setSyncError] = useState<string | null>(serverMemorySyncError);

  useEffect(() => {
    const syncLocal = () => {
      setEnabled(readDisplayedLongTermMemoryEnabled());
      setSynced(serverMemorySynced);
      setSaving(serverMemorySaving);
      setConfirmationState(serverMemoryConfirmationState);
      setConfirmedValue(cachedServerMemoryEnabled);
      setPendingValue(pendingServerMemoryEnabled);
      setLastConfirmedAt(serverMemoryLastConfirmedAt);
      setError(serverMemoryError);
      setSyncError(serverMemorySyncError);
    };
    const onFocusOrVisible = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void syncLongTermMemorySetting();
      }
    };
    window.addEventListener(MEMORY_SETTING_EVENT, syncLocal);
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);
    void syncLongTermMemorySetting();
    return () => {
      window.removeEventListener(MEMORY_SETTING_EVENT, syncLocal);
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
    };
  }, []);

  const update = useCallback(async (next: boolean) => {
    try {
      await writeLongTermMemoryEnabled(next);
    } catch {
      /* 错误已写入 serverMemoryError 并通过事件同步到界面，绝不伪装成功 */
    }
  }, []);

  return [
    enabled,
    update,
    {
      synced,
      saving,
      error,
      syncError,
      confirmationState,
      confirmedValue,
      pendingValue,
      lastConfirmedAt,
      source: 'server',
      refresh: syncLongTermMemorySetting,
    },
  ];
}

export function readMcpToolsEnabled(): boolean {
  try {
    const raw = localStorage.getItem(MCP_ENABLED_KEY);
    return raw === '1' || raw === 'true';
  } catch {
    return false;
  }
}

export function writeMcpToolsEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(MCP_ENABLED_KEY, enabled ? '1' : '0');
  } catch {
    /* ignore */
  }
  window.dispatchEvent(new Event(PREF_EVENT));
}

export function useMcpToolsEnabled(): [boolean, (enabled: boolean) => void] {
  const [enabled, setEnabled] = useState<boolean>(readMcpToolsEnabled);

  useEffect(() => {
    const sync = () => setEnabled(readMcpToolsEnabled());
    window.addEventListener(PREF_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(PREF_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);

  function update(next: boolean) {
    writeMcpToolsEnabled(next);
    setEnabled(next);
  }

  return [enabled, update];
}

export function useFontScale(): [FontScale, (next: FontScale) => void] {
  const [scale, setScale] = useState<FontScale>(() => {
    const initial = readFontScale();
    applyFontScaleToDocument(initial);
    return initial;
  });

  useEffect(() => {
    applyFontScaleToDocument(scale);
  }, [scale]);

  useEffect(() => {
    const sync = () => {
      const next = readFontScale();
      applyFontScaleToDocument(next);
      setScale(next);
    };
    window.addEventListener(PREF_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(PREF_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);

  function update(next: FontScale) {
    try {
      localStorage.setItem(FONT_SCALE_KEY, next);
    } catch {
      /* ignore */
    }
    applyFontScaleToDocument(next);
    setScale(next);
    window.dispatchEvent(new Event(PREF_EVENT));
  }

  return [scale, update];
}

export function useMotionPref(): [MotionPref, (next: MotionPref) => void] {
  const [pref, setPref] = useState<MotionPref>(() => {
    const initial = readMotionPref();
    applyMotionPrefToDocument(initial);
    return initial;
  });

  useEffect(() => {
    applyMotionPrefToDocument(pref);
  }, [pref]);

  useEffect(() => {
    const sync = () => {
      const next = readMotionPref();
      applyMotionPrefToDocument(next);
      setPref(next);
    };
    window.addEventListener(PREF_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(PREF_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);

  function update(next: MotionPref) {
    try {
      localStorage.setItem(MOTION_PREF_KEY, next);
    } catch {
      /* ignore */
    }
    applyMotionPrefToDocument(next);
    setPref(next);
    window.dispatchEvent(new Event(PREF_EVENT));
  }

  return [pref, update];
}
