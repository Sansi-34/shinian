/**
 * src/client/v2/SettingsV2Page.tsx
 * 桌面统一设置页（DESKTOP-001D §11）：
 * 严格按 9 大类别组织：
 *  1. 工作空间  2. 外观  3. AI 模型  4. 个人记忆  5. 隐私与数据授权
 *  6. 知识大脑  7. 数据导入导出  8. 备份与恢复  9. 关于拾念
 *
 * 纪律：
 *  - 明确区分本地存储、模型数据出站与应用隐私锁（绝不宣称数据库已加密）；
 *  - 主密钥保护降级/不可用时强制如实披露（修订 R2）；
 *  - 停机备份绑定真实 runOfflineBackup()，区分 dev-cli 与 packaged-unavailable，绝不伪装成功；
 *  - Personal Agent 与云同步明确标注暂不实现。
 */
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import api, { ApiError, resolveApiTransportMode } from '../api';
import type { AiSettings, AiTestResult } from '../types';
import { useDisplayTimezone } from '../scheduleTime';
import { useDesktop } from './desktop/DesktopContext';
import { useGraphVisualPrefs } from './desktop/graphPrefs';
import { pickPdfFileDesktop } from './desktop/desktopActions';
import type { PdfFilePick } from '../desktop/types';
import {
  CALENDAR_COLOR_PRESETS,
  useCalendarColor,
  useFontScale,
  useLongTermMemoryEnabled,
  useMotionPref,
  type FontScale,
  type MotionPref,
} from './preferences';
import { useV2Theme } from './theme';
import ToolsMcpSettingsSection from './companion/ToolsMcpSettingsSection';
import BackupRecoverySection from './settings/BackupRecoverySection';
import AgentMcpSection from './settings/AgentMcpSection';
import SyncSettingsSection from './settings/SyncSettingsSection';
import V2Shell from './V2Shell';
import Button from './ui/Button';
import Pill from './ui/Pill';
import Segment from './ui/Segment';
import MacSelect from './ui/MacSelect';
import styles from './SettingsV2Page.module.css';

type SectionKey =
  | 'workspace'
  | 'appearance'
  | 'ai'
  | 'agent'
  | 'sync'
  | 'memory'
  | 'privacy'
  | 'graph'
  | 'io'
  | 'backup'
  | 'about';

const SECTIONS: Array<{ key: SectionKey; label: string }> = [
  { key: 'workspace', label: '工作空间' },
  { key: 'appearance', label: '外观' },
  { key: 'ai', label: 'AI 模型' },
  { key: 'agent', label: '联网与 Agent 接入' },
  { key: 'sync', label: '多端同步' },
  { key: 'memory', label: '个人记忆' },
  { key: 'privacy', label: '隐私与数据授权' },
  { key: 'graph', label: '知识大脑' },
  { key: 'io', label: '数据导入导出' },
  { key: 'backup', label: '备份与恢复' },
  { key: 'about', label: '关于拾念' },
];

const TIMEZONES = [
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Asia/Singapore',
  'UTC',
  'Europe/London',
  'America/New_York',
  'America/Los_Angeles',
];

interface AiProviderPreset {
  readonly id: string;
  readonly label: string;
  readonly name: string;
  readonly baseUrl: string;
  readonly suggestedModels: readonly string[];
  readonly allowLocal: boolean;
  readonly keyOptional?: boolean;
  readonly hint?: string;
}

const AI_PROVIDER_PRESETS: readonly AiProviderPreset[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    suggestedModels: ['deepseek-chat', 'deepseek-reasoner'],
    allowLocal: false,
    hint: '推荐日常对话与时段规划使用 deepseek-chat，深度复杂推理可选 deepseek-reasoner（自动隐藏思考过程标签）。',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    suggestedModels: ['gpt-4.1-mini', 'gpt-4o-mini', 'gpt-4.1'],
    allowLocal: false,
  },
  {
    id: 'zhipu',
    label: '智谱 GLM',
    name: '智谱 GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    suggestedModels: ['glm-4.1-flash', 'glm-4.5-air', 'glm-4-flash', 'glm-4-plus'],
    allowLocal: false,
  },
  {
    id: 'dashscope',
    label: '阿里百炼 / 通义',
    name: '阿里百炼',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    suggestedModels: ['qwen-plus', 'qwen-max', 'qwen-turbo'],
    allowLocal: false,
  },
  {
    id: 'ark',
    label: '火山方舟 / 豆包',
    name: '火山方舟',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    suggestedModels: ['doubao-1-5-pro-32k-250115'],
    allowLocal: false,
    hint: '火山方舟的 Model ID 可直接填写模型名或控制台创建的接入点 ID（ep-...）。',
  },
  {
    id: 'moonshot',
    label: 'Moonshot / Kimi',
    name: 'Kimi',
    baseUrl: 'https://api.moonshot.cn/v1',
    suggestedModels: ['moonshot-v1-8k', 'moonshot-v1-32k'],
    allowLocal: false,
  },
  {
    id: 'siliconflow',
    label: '硅基流动',
    name: '硅基流动',
    baseUrl: 'https://api.siliconflow.cn/v1',
    suggestedModels: ['deepseek-ai/DeepSeek-V3', 'Qwen/Qwen2.5-72B-Instruct'],
    allowLocal: false,
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    suggestedModels: ['openai/gpt-4o-mini', 'anthropic/claude-sonnet-4', 'google/gemini-2.5-flash'],
    allowLocal: false,
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    name: 'Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    suggestedModels: ['gemini-2.5-flash', 'gemini-2.5-pro'],
    allowLocal: false,
  },
  {
    id: 'ollama',
    label: 'Ollama（本机）',
    name: 'Ollama 本机模型',
    baseUrl: 'http://127.0.0.1:11434/v1',
    suggestedModels: ['qwen2.5:14b', 'qwen2.5:7b', 'llama3.1:8b'],
    allowLocal: true,
    keyOptional: true,
    hint: '本机 Ollama 默认无需真实 API Key，点击「获取模型列表」即可自动读取本机已拉取的模型。',
  },
  {
    id: 'lmstudio',
    label: 'LM Studio（本机）',
    name: 'LM Studio 本机模型',
    baseUrl: 'http://127.0.0.1:1234/v1',
    suggestedModels: [],
    allowLocal: true,
    keyOptional: true,
    hint: '启动 LM Studio Local Server 后，点击「获取模型列表」即可直接选择当前加载的模型。',
  },
  {
    id: 'custom',
    label: '自定义兼容接口',
    name: '自定义中转站',
    baseUrl: '',
    suggestedModels: [],
    allowLocal: false,
    hint: '支持任意 OpenAI 兼容接口（New-API / One-API / 自建代理），填入 Base URL 与 API Key 后可点「获取模型列表」。',
  },
];

function looksLikeLocalUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h === '::1') return true;
    if (/^127\.|^10\.|^192\.168\.|^169\.254\./.test(h)) return true;
    const m = /^172\.(\d+)\./.exec(h);
    if (m) {
      const second = Number(m[1]);
      if (second >= 16 && second <= 31) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function errText(e: unknown, fallback: string): string {
  if (e instanceof ApiError && typeof e.body?.message === 'string') return e.body.message;
  if (e instanceof Error && e.message) return e.message;
  return fallback;
}

export default function SettingsV2Page({ defaultSection }: { defaultSection?: SectionKey }) {
  const [params, setParams] = useSearchParams();
  const sectionParam = params.get('section') as SectionKey | null;
  const activeSection: SectionKey =
    sectionParam && SECTIONS.some((s) => s.key === sectionParam)
      ? sectionParam
      : defaultSection ?? 'workspace';

  const setSection = (key: SectionKey) => {
    const next = new URLSearchParams(params);
    next.set('section', key);
    setParams(next, { replace: true });
  };

  const {
    workspace,
    appMeta,
    runtimeStatus,
    sidebarCollapsed,
    setSidebarCollapsed,
    rightPanelOpen,
    setRightPanelOpen,
    workspaceTransitionBusy,
    pushNotice,
  } = useDesktop();
  const isDesktop = workspace.mode === 'desktop';

  const [theme, setTheme] = useV2Theme();
  const [fontScale, setFontScale] = useFontScale();
  const [motionPref, setMotionPref] = useMotionPref();
  const [calendarColor, setCalendarColor] = useCalendarColor();
  const [tz, setTz] = useDisplayTimezone();
  const [graphPrefs, updateGraphPrefs] = useGraphVisualPrefs();
  const [longTermMemoryEnabled, updateLongTermMemory, memoryMeta] = useLongTermMemoryEnabled();

  // AI 模型真实配置状态
  const [aiSettings, setAiSettings] = useState<AiSettings | null>(null);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiName, setAiName] = useState('');
  const [aiBaseUrl, setAiBaseUrl] = useState('');
  const [aiModelId, setAiModelId] = useState('');
  const [aiApiKey, setAiApiKey] = useState('');
  const [aiEnabled, setAiEnabled] = useState(true);
  const [aiAllowLocal, setAiAllowLocal] = useState(false);
  const [aiSaving, setAiSaving] = useState(false);
  const [aiTesting, setAiTesting] = useState(false);
  const [aiDiscovering, setAiDiscovering] = useState(false);
  const [aiDiscoveredModels, setAiDiscoveredModels] = useState<Array<{ id: string; name?: string }>>([]);
  const [aiModelFilter, setAiModelFilter] = useState('');
  const [aiPresetHint, setAiPresetHint] = useState<string | null>(null);
  const [aiMessage, setAiMessage] = useState<string | null>(null);
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiTestRes, setAiTestRes] = useState<AiTestResult | null>(null);

  // GitHub 公开读取 Token 真实配置
  const [github, setGithub] = useState<Awaited<ReturnType<typeof api.getGithubSettings>> | null>(null);
  const [ghToken, setGhToken] = useState('');
  const [ghBusy, setGhBusy] = useState(false);
  const [ghNotice, setGhNotice] = useState<string | null>(null);

  // 全量文本导出 & 原生 PDF 选择探测
  const [exportingJson, setExportingJson] = useState(false);
  const [exportingMarkdown, setExportingMarkdown] = useState(false);
  const [pickedPdf, setPickedPdf] = useState<PdfFilePick | null>(null);
  const [pdfNotice, setPdfNotice] = useState<string | null>(null);
  const [sampleStatus, setSampleStatus] = useState<Awaited<ReturnType<typeof api.getSampleSeedStatus>> | null>(null);
  const [sampleBusy, setSampleBusy] = useState<'install' | 'clear' | null>(null);

  useEffect(() => {
    if (activeSection !== 'workspace' || resolveApiTransportMode() === 'standalone') return;
    let alive = true;
    void api.getSampleSeedStatus().then(
      (res) => { if (alive) setSampleStatus(res); },
      () => { if (alive) setSampleStatus(null); }
    );
    return () => {
      alive = false;
    };
  }, [activeSection]);

  useEffect(() => {
    if (activeSection !== 'ai') return;
    let alive = true;
    setAiLoading(true);
    setAiError(null);
    void Promise.all([
      api.getAiSettings().catch(() => null),
      api.getGithubSettings().catch(() => null),
    ]).then(([aiData, ghData]) => {
      if (!alive) return;
      if (aiData) {
        setAiSettings(aiData);
        setAiName(aiData.config?.name ?? '');
        setAiBaseUrl(aiData.config?.baseUrl ?? '');
        setAiModelId(aiData.config?.modelId ?? '');
        setAiEnabled(aiData.config?.enabled ?? true);
        setAiAllowLocal(aiData.config?.allowLocal ?? false);
        setAiApiKey('');
      }
      if (ghData) setGithub(ghData);
      setAiLoading(false);
    });
    return () => {
      alive = false;
    };
  }, [activeSection]);

  const matchedPreset =
    AI_PROVIDER_PRESETS.find((p) => p.baseUrl && aiBaseUrl.trim().toLowerCase().startsWith(p.baseUrl.toLowerCase())) ??
    null;

  function applyPreset(preset: AiProviderPreset) {
    setAiName(preset.name);
    if (preset.baseUrl) {
      setAiBaseUrl(preset.baseUrl);
    }
    setAiAllowLocal(preset.allowLocal);
    if (preset.suggestedModels.length > 0) {
      setAiModelId(preset.suggestedModels[0]!);
    } else if (preset.id === 'custom') {
      setAiModelId('');
    }
    setAiDiscoveredModels([]);
    setAiModelFilter('');
    setAiPresetHint(preset.hint ?? null);
    setAiError(null);
    setAiMessage(null);
  }

  function handleBaseUrlChange(nextUrl: string) {
    setAiBaseUrl(nextUrl);
    if (looksLikeLocalUrl(nextUrl) && !aiAllowLocal) {
      setAiAllowLocal(true);
    }
  }

  async function persistAiForm(): Promise<AiSettings> {
    const trimmedBaseUrl = aiBaseUrl.trim();
    const isLocal = aiAllowLocal || looksLikeLocalUrl(trimmedBaseUrl);
    const effectiveName = aiName.trim() || matchedPreset?.name || '自定义模型';
    const trimmedKey = aiApiKey.trim();
    const effectiveKey =
      trimmedKey || (!aiSettings?.config?.hasApiKey && isLocal ? 'local-no-key' : undefined);
    const res = await api.saveAiSettings({
      name: effectiveName,
      baseUrl: trimmedBaseUrl,
      modelId: aiModelId.trim(),
      apiKey: effectiveKey,
      enabled: aiEnabled,
      allowLocal: isLocal,
    });
    setAiSettings(res);
    setAiName(res.config?.name ?? effectiveName);
    setAiBaseUrl(res.config?.baseUrl ?? trimmedBaseUrl);
    setAiAllowLocal(res.config?.allowLocal ?? isLocal);
    setAiApiKey('');
    return res;
  }

  async function discoverModels() {
    if (aiDiscovering) return;
    const trimmedBaseUrl = aiBaseUrl.trim();
    if (!trimmedBaseUrl) {
      setAiError('请先选择服务商或填写 Base URL，再获取模型列表。');
      return;
    }
    const isLocal = aiAllowLocal || looksLikeLocalUrl(trimmedBaseUrl);
    if (isLocal && !aiAllowLocal) setAiAllowLocal(true);

    setAiDiscovering(true);
    setAiError(null);
    setAiMessage(null);
    try {
      const res = await api.discoverAiModels({
        baseUrl: trimmedBaseUrl,
        apiKey: aiApiKey.trim() || undefined,
        allowLocal: isLocal,
      });
      setAiDiscoveredModels(res.models);
      setAiModelFilter('');
      if (!aiModelId.trim() && res.models.length > 0) {
        setAiModelId(res.models[0]!.id);
      }
      setAiMessage(`已获取到 ${res.models.length} 个可用模型，点击下方标签即可填入 Model ID。`);
    } catch (err) {
      setAiError(errText(err, '获取模型列表失败，可直接手动输入 Model ID。'));
    } finally {
      setAiDiscovering(false);
    }
  }

  async function saveAi(e: React.FormEvent) {
    e.preventDefault();
    if (aiSaving) return;
    setAiSaving(true);
    setAiError(null);
    setAiMessage(null);
    try {
      await persistAiForm();
      setAiMessage('AI 模型配置已加密保存，可直接点击「测试连接」验证是否连通。');
    } catch (err) {
      setAiError(errText(err, '保存 AI 配置失败。'));
    } finally {
      setAiSaving(false);
    }
  }

  async function testAi() {
    if (aiTesting || aiSaving) return;
    setAiTesting(true);
    setAiError(null);
    setAiMessage(null);
    try {
      const hasDirtyChanges =
        !aiSettings?.configured ||
        aiName.trim() !== (aiSettings.config?.name ?? '') ||
        aiBaseUrl.trim() !== (aiSettings.config?.baseUrl ?? '') ||
        aiModelId.trim() !== (aiSettings.config?.modelId ?? '') ||
        aiEnabled !== (aiSettings.config?.enabled ?? true) ||
        aiAllowLocal !== (aiSettings.config?.allowLocal ?? false) ||
        aiApiKey.trim().length > 0;
      if (hasDirtyChanges) {
        await persistAiForm();
      }
      const res = await api.testAiSettings();
      setAiTestRes(res.test);
      if (res.test.status === 'success') {
        setAiMessage(`模型连接测试通过（${res.test.durationMs ?? 0}ms），现在可以前往首页直接使用 AI 对话。`);
      } else {
        setAiError(res.test.errorDetail ?? '连接测试未通过，请检查 Base URL、Model ID 或 API Key。');
      }
    } catch (err) {
      setAiError(errText(err, '模型连接测试失败。'));
    } finally {
      setAiTesting(false);
    }
  }

  async function clearAi() {
    if (aiSaving) return;
    setAiSaving(true);
    setAiError(null);
    try {
      await api.deleteAiSettings();
      setAiSettings(await api.getAiSettings());
      setAiName('');
      setAiBaseUrl('');
      setAiModelId('');
      setAiApiKey('');
      setAiTestRes(null);
      setAiMessage('已清除本地保存的 AI 模型配置。');
    } catch (err) {
      setAiError(errText(err, '清除 AI 配置失败。'));
    } finally {
      setAiSaving(false);
    }
  }

  async function saveGithubToken(e: React.FormEvent) {
    e.preventDefault();
    if (ghBusy || !ghToken.trim()) return;
    setGhBusy(true);
    setGhNotice(null);
    try {
      const res = await api.saveGithubToken(ghToken.trim());
      setGithub({
        configured: res.configured,
        hasToken: res.hasToken,
        tokenFingerprint: res.tokenFingerprint,
        updatedAt: res.updatedAt,
        apiBase: res.apiBase,
        note: res.note,
      });
      setGhToken('');
      setGhNotice('GitHub Token 已加密保存，仅用于公开仓库读取。');
    } catch (err) {
      setGhNotice(errText(err, '保存 GitHub Token 失败。'));
    } finally {
      setGhBusy(false);
    }
  }

  async function clearGithubToken() {
    if (ghBusy) return;
    setGhBusy(true);
    setGhNotice(null);
    try {
      await api.deleteGithubToken();
      setGithub(await api.getGithubSettings());
      setGhNotice('已清除 GitHub Token。');
    } catch (err) {
      setGhNotice(errText(err, '清除 GitHub Token 失败。'));
    } finally {
      setGhBusy(false);
    }
  }

  async function handleExportJson() {
    if (exportingJson) return;
    setExportingJson(true);
    try {
      const { blob, filename } = await api.exportData();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      pushNotice('ok', `已导出文本记录快照：${filename}`);
    } catch (err) {
      pushNotice('error', errText(err, '导出文本记录失败。'));
    } finally {
      setExportingJson(false);
    }
  }

  async function handleExportMarkdownVault() {
    if (exportingMarkdown) return;
    setExportingMarkdown(true);
    try {
      const { blob, filename, fileCount } = await api.exportMarkdownVault();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      pushNotice(
        'ok',
        fileCount !== null
          ? `已导出全库 Markdown Vault（共 ${fileCount} 个文件）：${filename}`
          : `已导出全库 Markdown Vault：${filename}`
      );
    } catch (err) {
      pushNotice('error', errText(err, '导出全库 Markdown Vault 失败。'));
    } finally {
      setExportingMarkdown(false);
    }
  }

  async function handlePickDesktopPdf() {
    setPdfNotice(null);
    const res = await pickPdfFileDesktop();
    if (!res.ok) {
      setPdfNotice(`${res.error.message}（${res.error.code}）`);
      return;
    }
    if (res.value === null) return;
    setPickedPdf(res.value);
    setPdfNotice(
      '已由主进程原生对话框校验选中文件元信息与 SHA-256。当前后端上传接口仍接收浏览器文件流，要将 PDF 正式入库请前往「个人资料」页导入。'
    );
  }

  const leftNav = (
    <div className={styles.navList}>
      {SECTIONS.map((s) => (
        <button
          key={s.key}
          type="button"
          className={`${styles.navItem} ${activeSection === s.key ? styles.navItemActive : ''}`}
          onClick={() => setSection(s.key)}
        >
          {s.label}
        </button>
      ))}
    </div>
  );

  const rightPanel = (
    <div className={styles.inspector}>
      <div className={styles.inspectorBlock}>
        <h3>三项核心边界区分</h3>
        <p>
          <strong>1. 本地存储</strong>：业务记录以明文 SQLite 保存在你选定的本地 Vault 目录。
        </p>
        <p>
          <strong>2. 模型数据出站</strong>：仅在你配置并显式触发 AI 时发送，受 P0-01 授权与来源披露控制。
        </p>
        <p>
          <strong>3. 应用隐私锁</strong>：即使未来开启应用界面锁，也不等同于 SQLite 数据库静态加密。
        </p>
      </div>

      {isDesktop && workspace.keyProtection && (
        <div className={styles.inspectorBlock}>
          <h3>本机主密钥信封</h3>
          <p>
            后端：<code>{workspace.keyProtection.backend}</code> · OS 安全存储：
            {workspace.keyProtection.osSecureAvailable ? '可用' : '不可用'}
          </p>
          {workspace.keyProtection.degraded && (
            <p className={styles.warnInline}>当前处于降级保护路径：{workspace.keyProtection.reason}</p>
          )}
        </div>
      )}

      <div className={styles.inspectorBlock}>
        <h3>规划边界说明</h3>
        <p>Personal Agent 受控接入与可选云同步暂不实现，当前聚焦纯本地优先桌面体验。</p>
      </div>
    </div>
  );

  return (
    <V2Shell
      left={leftNav}
      leftTitle="设置"
      right={rightPanel}
      rightTitle="安全与边界"
      statusLeft={`设置 · ${SECTIONS.find((s) => s.key === activeSection)?.label ?? ''}`}
      statusRight={<span>{isDesktop ? '桌面模式' : 'Web 兼容模式'}</span>}
    >
      <div className={styles.page}>
        {/* 1. 工作空间 */}
        {activeSection === 'workspace' && (
          <section className={styles.section}>
            <h1>工作空间（Vault）</h1>
            <p className={styles.lead}>
              你的个人知识、念头、主题、实践、经验与个人记忆默认保存在本机自选目录中，不强迫使用云端服务器或 Docker。
            </p>
            {!isDesktop ? (
              <div className={styles.card}>
                <h2>Web 兼容模式</h2>
                <p className={styles.note}>
                  多工作空间切换与原生目录授权仅在拾念 Electron 桌面客户端中提供。当前浏览器实例直接读取服务端配置的数据目录。
                </p>
              </div>
            ) : (
              <>
                <div className={styles.card}>
                  <div className={styles.rowBetween}>
                    <h2>当前本地工作空间</h2>
                    <Pill kind={runtimeStatus.badgeKind}>
                      {runtimeStatus.badgeLabel}
                    </Pill>
                  </div>
                  {workspace.vault ? (
                    <dl className={styles.kv}>
                      <dt>名称</dt>
                      <dd>{workspace.vault.label ?? '（未命名）'}</dd>
                      <dt>本地路径</dt>
                      <dd className={styles.mono}>{workspace.vault.vaultPath}</dd>
                      <dt>版本</dt>
                      <dd>
                        Vault v{workspace.vault.formatVersion} · Schema v{workspace.vault.schemaVersion}
                      </dd>
                      <dt>密钥指纹</dt>
                      <dd className={styles.mono}>{workspace.vault.masterKeyFingerprint.slice(0, 18)}…</dd>
                    </dl>
                  ) : (
                    <p className={styles.note}>当前尚未打开活跃工作空间。</p>
                  )}
                  {workspace.vault?.isSyncFolder && (
                    <p className={styles.warnBox}>
                      警告：当前目录位于同步盘（{workspace.vault.syncFolderKind ?? '同步目录'}），请勿在多台设备同时打开写入，以免损坏 SQLite 数据库。
                    </p>
                  )}
                  {workspace.hotSwitchDisabled ? (
                    <>
                      <p className={styles.note} data-testid="settings-single-vault-guide">
                        当前版本（V0.1）采用「一个应用进程对应一个活动工作空间」方案，暂不提供运行中热切换。
                        如需更换或新建工作空间，请通过窗口关闭按钮或系统菜单安全退出拾念，待本地核心退出与排他锁释放后重新启动再选择。
                      </p>
                      <div className={styles.actions}>
                        <Link to="/workspace" className={styles.linkBtn}>
                          查看工作空间状态与退出重启指引 →
                        </Link>
                      </div>
                    </>
                  ) : (
                    <div className={styles.actions}>
                      <Button
                        variant="primary"
                        disabled={workspaceTransitionBusy}
                        onClick={() => workspace.openExistingVault()}
                      >
                        打开已有工作空间…
                      </Button>
                      <Button
                        variant="ghost"
                        disabled={workspaceTransitionBusy}
                        onClick={() => workspace.createNewVault()}
                      >
                        创建新工作空间…
                      </Button>
                      <Link to="/workspace" className={styles.linkBtn}>
                        进入完整工作空间管理 →
                      </Link>
                    </div>
                  )}
                </div>
              </>
            )}

            {sampleStatus && (
              <div className={styles.card}>
                <div className={styles.rowBetween}>
                  <h2>新手体验样本（随时可一键清除）</h2>
                  <Pill kind={sampleStatus.installed ? 'active' : 'idle'}>
                    {sampleStatus.installed ? `已装载 ${sampleStatus.totalRecords} 条样本` : '未装载'}
                  </Pill>
                </div>
                <p className={styles.note}>
                  体验样本完整串联了「主题 → 念头 → 实践 → 经验 → 成长日记 → 计划日程 → 待确认记忆候选」，全程本地写入且不调用模型。清除时严格按样本 ID 精确删除，绝不影响你自己写下的任何记录。
                </p>
                <div className={styles.actions}>
                  {!sampleStatus.installed ? (
                    <Button
                      variant="primary"
                      disabled={sampleBusy !== null}
                      onClick={() => {
                        if (sampleBusy) return;
                        setSampleBusy('install');
                        void api
                          .installSampleSeed(tz)
                          .then((res) => {
                            setSampleStatus(res.status);
                            pushNotice('ok', `已加载 ${res.status.totalRecords} 条成长体验样本，欢迎去首页、成长日记或知识大脑体验。`);
                          })
                          .catch((err) => pushNotice('error', errText(err, '加载体验样本失败。')))
                          .finally(() => setSampleBusy(null));
                      }}
                    >
                      {sampleBusy === 'install' ? '正在装载…' : '加载成长体验样本'}
                    </Button>
                  ) : (
                    <Button
                      variant="ghost"
                      disabled={sampleBusy !== null}
                      onClick={() => {
                        if (sampleBusy) return;
                        setSampleBusy('clear');
                        void api
                          .clearSampleSeed()
                          .then((res) => {
                            setSampleStatus(res.status);
                            pushNotice('ok', `已彻底清除 ${res.deletedCount} 条体验样本记录，你的真实数据完好保留。`);
                          })
                          .catch((err) => pushNotice('error', errText(err, '清除体验样本失败。')))
                          .finally(() => setSampleBusy(null));
                      }}
                    >
                      {sampleBusy === 'clear' ? '正在清除…' : '一键彻底清除体验样本'}
                    </Button>
                  )}
                </div>
              </div>
            )}
          </section>
        )}

        {/* 2. 外观 */}
        {activeSection === 'appearance' && (
          <section className={styles.section}>
            <h1>外观与桌面布局</h1>
            <p className={styles.lead}>为每天长时间静心阅读与思考而设计：纯平表面、克制对比、零发光干扰。</p>

            <div className={styles.card}>
              <div className={styles.settingRow}>
                <div>
                  <h3>界面主题</h3>
                  <p>浅色采用温润暖宣纸与墨色；深色采用沉稳中性炭灰。</p>
                </div>
                <Segment
                  ariaLabel="界面主题"
                  items={[
                    { value: 'paper' as const, label: '纸墨浅色' },
                    { value: 'dark' as const, label: '静夜深色' },
                  ]}
                  value={theme}
                  onChange={setTheme}
                />
              </div>

              <div className={styles.settingRow}>
                <div>
                  <h3>正文阅读字号</h3>
                  <p>适配不同屏幕 DPI 与长时间中文阅读舒适度，立即生效。</p>
                </div>
                <Segment
                  ariaLabel="正文阅读字号"
                  items={[
                    { value: 'compact' as FontScale, label: '紧凑' },
                    { value: 'standard' as FontScale, label: '标准' },
                    { value: 'comfortable' as FontScale, label: '舒展' },
                  ]}
                  value={fontScale}
                  onChange={setFontScale}
                />
              </div>

              <div className={styles.settingRow}>
                <div>
                  <h3>动态效果（可访问性）</h3>
                  <p>减少页面过渡、列表入场与知识大脑缩放动画，降低视觉疲劳。</p>
                </div>
                <Segment
                  ariaLabel="动态效果设置"
                  items={[
                    { value: 'system' as MotionPref, label: '跟随系统' },
                    { value: 'reduce' as MotionPref, label: '减少动态效果' },
                  ]}
                  value={motionPref}
                  onChange={setMotionPref}
                />
              </div>

              <div className={styles.settingRow}>
                <div>
                  <h3>左侧导航栏</h3>
                  <p>可随时用 Ctrl/⌘ + B 在完整导航与窄图标栏之间切换。</p>
                </div>
                <Segment
                  ariaLabel="左侧导航栏"
                  items={[
                    { value: 'expanded', label: '展开导航' },
                    { value: 'collapsed', label: '折叠图标' },
                  ]}
                  value={sidebarCollapsed ? 'collapsed' : 'expanded'}
                  onChange={(v) => setSidebarCollapsed(v === 'collapsed')}
                />
              </div>

              <div className={styles.settingRow}>
                <div>
                  <h3>右侧上下文面板</h3>
                  <p>可按需展开（Ctrl/⌘ + \），在专注写作时随时收起。</p>
                </div>
                <Segment
                  ariaLabel="右侧上下文面板"
                  items={[
                    { value: 'open', label: '默认展开' },
                    { value: 'closed', label: '默认收起' },
                  ]}
                  value={rightPanelOpen ? 'open' : 'closed'}
                  onChange={(v) => setRightPanelOpen(v === 'open')}
                />
              </div>

              <div className={styles.settingRow}>
                <div>
                  <h3>日程与回顾显示时区</h3>
                  <p>决定「今天」、日程安排与阶段回顾按哪一时区划分日期。</p>
                </div>
                <MacSelect
                  value={tz}
                  ariaLabel="显示时区"
                  onChange={(v) => setTz(v)}
                  options={TIMEZONES.map((z) => ({ value: z, label: z }))}
                />
              </div>

              <div className={styles.settingRowCol}>
                <div>
                  <h3>回顾日历点亮色</h3>
                  <p>用于阶段回顾日历视图中的柔和标记色。</p>
                </div>
                <div className={styles.swatches}>
                  {CALENDAR_COLOR_PRESETS.map((c) => (
                    <button
                      key={c.value}
                      type="button"
                      className={`${styles.swatch} ${calendarColor === c.value ? styles.swatchActive : ''}`}
                      onClick={() => setCalendarColor(c.value)}
                    >
                      <span className={styles.swatchDot} style={{ background: c.value }} />
                      <span>{c.name}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </section>
        )}

        {/* 3. AI 模型（macOS Tahoe 系统设置分组卡片 UI） */}
        {activeSection === 'ai' && (
          <section className={styles.section} data-testid="settings-ai-section">
            <h1>AI 模型</h1>
            <p className={styles.lead}>
              自带密钥（BYOK）：无模型时所有本地笔记、时段清单、图谱与早报均离线可用；接入云端或本机模型后，仅在你主动对话时发送授权上下文。
            </p>

            {appMeta?.offlineOnly && (
              <div className={styles.warnBox} role="status">
                当前已通过 <code>SHINIAN_OFFLINE_ONLY=1</code> 启用严格离线模式：仅允许连接本机回环地址模型。
              </div>
            )}

            {/* 顶部连接状态横幅卡 + 原生胶囊开关 */}
            <div className={styles.macAiStatusCard}>
              <div className={styles.macAiStatusLeft}>
                <span
                  className={`${styles.macStatusDot} ${
                    aiSettings?.configured && aiEnabled ? styles.macStatusDotActive : ''
                  }`}
                  aria-hidden="true"
                />
                <div>
                  <div className={styles.macAiStatusTitle}>
                    {aiLoading
                      ? '正在读取模型配置…'
                      : aiSettings?.configured
                        ? `${aiEnabled ? '已启用' : '已暂停'} · ${aiSettings.config?.name || '当前模型'}${
                            aiSettings.config?.modelId ? ` (${aiSettings.config.modelId})` : ''
                          }`
                        : '尚未配置 AI 模型'}
                  </div>
                  <div className={styles.macAiStatusSub}>
                    {aiTestRes
                      ? `最近连接测试：${aiTestRes.status === 'success' ? '通过' : '未通过'}${
                          aiTestRes.durationMs ? ` · ${aiTestRes.durationMs}ms` : ''
                        }`
                      : '支持 OpenAI 兼容云端接口与 Ollama / LM Studio 本机模型'}
                  </div>
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={aiEnabled}
                aria-label="启用此模型配置"
                className={`${styles.macSwitch} ${aiEnabled ? styles.macSwitchOn : ''}`}
                onClick={() => setAiEnabled((v) => !v)}
              >
                <span className={styles.macSwitchThumb} />
              </button>
            </div>

            {/* 分组 1：服务商快选胶囊 */}
            <div className={styles.card}>
              <div className={styles.rowBetween}>
                <h2>常用服务商预设</h2>
                <span className={styles.mutedTag}>点击一键填入标准接口地址</span>
              </div>
              <div className={styles.presetGrid}>
                {AI_PROVIDER_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className={`${styles.presetChip} ${matchedPreset?.id === preset.id ? styles.presetChipActive : ''}`}
                    onClick={() => applyPreset(preset)}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
              {aiPresetHint && <p className={styles.note}>{aiPresetHint}</p>}
            </div>

            {/* 分组 2：macOS Inset Grouped 键值配置表单 */}
            <form className={styles.section} onSubmit={(e) => void saveAi(e)}>
              <div className={styles.macFormGroup}>
                <div className={styles.macFormRow}>
                  <div className={styles.macFormRowLabel}>
                    <span className={styles.macFormRowTitle}>配置名称</span>
                    <span className={styles.macFormRowHint}>显示在输入舱右下角</span>
                  </div>
                  <input
                    className={styles.macInput}
                    value={aiName}
                    onChange={(e) => setAiName(e.target.value)}
                    placeholder="如：DeepSeek / 硅基流动 / Ollama 本机"
                    maxLength={40}
                  />
                </div>

                <div className={styles.macFormRow}>
                  <div className={styles.macFormRowLabel}>
                    <span className={styles.macFormRowTitle}>接口地址</span>
                    <span className={styles.macFormRowHint}>兼容 /v1、/api/v3 等</span>
                  </div>
                  <input
                    className={styles.macInput}
                    value={aiBaseUrl}
                    onChange={(e) => handleBaseUrlChange(e.target.value)}
                    placeholder="https://api.deepseek.com/v1 或 http://127.0.0.1:11434/v1"
                  />
                </div>

                <div className={styles.macFormRow}>
                  <div className={styles.macFormRowLabel}>
                    <span className={styles.macFormRowTitle}>API 密钥</span>
                    <span className={styles.macFormRowHint}>AES-256-GCM 本地加密</span>
                  </div>
                  <input
                    type="password"
                    className={styles.macInput}
                    value={aiApiKey}
                    onChange={(e) => setAiApiKey(e.target.value)}
                    placeholder={
                      aiSettings?.config?.hasApiKey
                        ? '已加密保存（留空保持原密钥）'
                        : aiAllowLocal || looksLikeLocalUrl(aiBaseUrl)
                          ? '本机模型通常可留空'
                          : 'sk-...'
                    }
                    autoComplete="off"
                  />
                </div>

                <div className={styles.macFormRow}>
                  <div className={styles.macFormRowLabel}>
                    <span className={styles.macFormRowTitle}>模型 ID</span>
                    <span className={styles.macFormRowHint}>可手填或自动拉取</span>
                  </div>
                  <div className={styles.macModelInputWrap}>
                    <input
                      className={styles.macInput}
                      value={aiModelId}
                      onChange={(e) => setAiModelId(e.target.value)}
                      placeholder="如：deepseek-chat / gpt-4.1-mini / qwen2.5:14b"
                      maxLength={120}
                    />
                    <button
                      type="button"
                      className={styles.macDiscoverBtn}
                      disabled={aiDiscovering || !aiBaseUrl.trim()}
                      onClick={() => void discoverModels()}
                    >
                      {aiDiscovering ? '拉取中…' : '获取模型列表'}
                    </button>
                  </div>
                </div>

                {(aiDiscoveredModels.length > 0 || (matchedPreset && matchedPreset.suggestedModels.length > 0)) && (
                  <div className={styles.macFormRow}>
                    <div className={styles.macFormRowLabel}>
                      <span className={styles.macFormRowTitle}>
                        {aiDiscoveredModels.length > 0 ? '可用模型' : '推荐模型'}
                      </span>
                      <span className={styles.macFormRowHint}>点击即可填入</span>
                    </div>
                    <div className={styles.modelPickerBox}>
                      <div className={styles.modelPickerHead}>
                        <span>
                          {aiDiscoveredModels.length > 0
                            ? `已从接口发现 ${aiDiscoveredModels.length} 个模型`
                            : `${matchedPreset?.label} 常用模型`}
                        </span>
                        {aiDiscoveredModels.length > 0 && (
                          <button
                            type="button"
                            className={styles.modelChip}
                            onClick={() => {
                              setAiDiscoveredModels([]);
                              setAiModelFilter('');
                            }}
                          >
                            收起
                          </button>
                        )}
                      </div>
                      {aiDiscoveredModels.length > 10 && (
                        <input
                          className={`${styles.macInput} ${styles.modelFilterInput}`}
                          value={aiModelFilter}
                          onChange={(e) => setAiModelFilter(e.target.value)}
                          placeholder="筛选模型（如 deepseek / gpt / qwen / claude）…"
                        />
                      )}
                      <div className={styles.modelChips}>
                        {(aiDiscoveredModels.length > 0
                          ? aiDiscoveredModels
                              .filter((m) =>
                                !aiModelFilter.trim()
                                  ? true
                                  : m.id.toLowerCase().includes(aiModelFilter.trim().toLowerCase()) ||
                                    (m.name ?? '').toLowerCase().includes(aiModelFilter.trim().toLowerCase())
                              )
                              .slice(0, 80)
                              .map((m) => m.id)
                          : (matchedPreset?.suggestedModels ?? [])
                        ).map((modelId) => (
                          <button
                            key={modelId}
                            type="button"
                            className={`${styles.modelChip} ${aiModelId.trim() === modelId ? styles.modelChipActive : ''}`}
                            onClick={() => setAiModelId(modelId)}
                          >
                            {modelId}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                )}

                <div className={styles.macToggleRow}>
                  <div className={styles.macFormRowLabel}>
                    <span className={styles.macFormRowTitle}>允许连接本机 / 内网服务</span>
                    <span className={styles.macFormRowHint}>
                      连接 Ollama（127.0.0.1:11434）、LM Studio 或局域网自建推理网关时开启
                    </span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={aiAllowLocal}
                    aria-label="允许连接到本机或内网服务地址"
                    className={`${styles.macSwitch} ${aiAllowLocal ? styles.macSwitchOn : ''}`}
                    onClick={() => setAiAllowLocal((v) => !v)}
                  >
                    <span className={styles.macSwitchThumb} />
                  </button>
                </div>
              </div>

              {aiError && <p className={styles.errBox}>{aiError}</p>}
              {aiMessage && <p className={styles.okBox}>{aiMessage}</p>}

              <div className={styles.macActionBar}>
                <div className={styles.macActionLeft}>
                  <button type="submit" className={styles.macPrimaryBtn} disabled={aiSaving}>
                    {aiSaving ? '保存中…' : '保存配置'}
                  </button>
                  <button
                    type="button"
                    className={styles.macSecondaryBtn}
                    disabled={aiTesting || aiSaving || (!aiBaseUrl.trim() && !aiSettings?.configured)}
                    onClick={() => void testAi()}
                  >
                    {aiTesting ? '正在测试…' : '保存并测试连接'}
                  </button>
                </div>
                {aiSettings?.configured && (
                  <button
                    type="button"
                    className={styles.macDangerTextBtn}
                    disabled={aiSaving}
                    onClick={() => void clearAi()}
                  >
                    清除模型配置
                  </button>
                )}
              </div>
            </form>

            {/* 分组 3：GitHub 公开仓库读取 Token（可选） */}
            <div className={styles.macFormGroup}>
              <div className={styles.macFormRow}>
                <div className={styles.macFormRowLabel}>
                  <span className={styles.macFormRowTitle}>GitHub Token</span>
                  <span className={styles.macFormRowHint}>
                    {github?.hasToken ? '已配置（提高开源检索限额）' : '可选，默认使用匿名公开限额'}
                  </span>
                </div>
                <form className={styles.macModelInputWrap} onSubmit={(e) => void saveGithubToken(e)}>
                  <input
                    type="password"
                    className={styles.macInput}
                    value={ghToken}
                    onChange={(e) => setGhToken(e.target.value)}
                    placeholder={github?.hasToken ? `已保存（${github.tokenFingerprint ?? ''}）` : 'github_pat_... 或 ghp_...'}
                    autoComplete="off"
                  />
                  <button
                    type="submit"
                    className={styles.macDiscoverBtn}
                    disabled={ghBusy || !ghToken.trim()}
                  >
                    保存
                  </button>
                  {github?.hasToken && (
                    <button
                      type="button"
                      className={styles.macDangerTextBtn}
                      disabled={ghBusy}
                      onClick={() => void clearGithubToken()}
                    >
                      清除
                    </button>
                  )}
                </form>
              </div>
            </div>
            {ghNotice && <p className={styles.note}>{ghNotice}</p>}
          </section>
        )}

        {/* 4. 个人记忆 */}
        {activeSection === 'memory' && (
          <section className={styles.section}>
            <h1>个人记忆</h1>
            <p className={styles.lead}>个人记忆由你主动确认生效，绝不由 AI 静默写入或绕过全局开关私自发送。</p>

            <div className={styles.card}>
              <div className={styles.settingRow}>
                <div>
                  <h3>允许个人记忆参与 AI 成长伙伴对话</h3>
                  <p>
                    服务端权威持久化开关（GET/PUT /api/settings/memory）。关闭后后续请求立即遵守，绝不虚构撤回已发送给模型的数据。
                  </p>
                </div>
                <input
                  type="checkbox"
                  className={styles.bigCheck}
                  checked={longTermMemoryEnabled}
                  disabled={memoryMeta.saving}
                  onChange={(e) => void updateLongTermMemory(e.target.checked)}
                  data-testid="v2-settings-memory-toggle"
                />
              </div>
              <p className={styles.note} role="status" data-testid="v2-settings-memory-confirm-state">
                {memoryMeta.confirmationState === 'pending_confirm'
                  ? '界面已更新，正在等待后端确认此次授权变更…'
                  : memoryMeta.confirmationState === 'confirmed'
                    ? `后端已确认：当前${longTermMemoryEnabled ? '允许使用个人记忆' : '已关闭个人记忆'}。若存在进行中的多轮工具（Agent）请求，服务端会在下一轮发送前复检并阻断后续未授权出站；单轮已发请求不会虚构撤回。`
                    : memoryMeta.confirmationState === 'unverified'
                      ? memoryMeta.syncError || '暂无法连接本地后端核实个人记忆设置。'
                      : memoryMeta.confirmationState === 'failed'
                        ? '后端未确认上次更改，已保持原授权状态。'
                        : '正在读取服务端个人记忆设置…'}
              </p>
              {memoryMeta.error && <p className={styles.errBox}>{memoryMeta.error}</p>}
              <div className={styles.actions}>
                {(memoryMeta.confirmationState === 'failed' ||
                  memoryMeta.confirmationState === 'unverified') && (
                  <Button variant="ghost" onClick={() => void memoryMeta.refresh()}>
                    重新核实服务端状态
                  </Button>
                )}
                <Link to="/memories" className={styles.linkBtn}>
                  打开个人记忆管理库（审阅候选 / 停用 / 编辑） →
                </Link>
              </div>
            </div>
          </section>
        )}

        {/* 5. 隐私与数据授权 */}
        {activeSection === 'privacy' && (
          <section className={styles.section}>
            <h1>隐私与数据授权</h1>
            <p className={styles.lead}>清晰界定本地静态存储、外部模型出站授权、密钥保护与受控工具边界。</p>

            <div className={styles.card}>
              <h2>三层安全边界说明</h2>
              <ul className={styles.bulletList}>
                <li>
                  <strong>本地存储（明文 SQLite）</strong>：你的工作空间数据保存在本机 <code>.shinian/control.sqlite</code> 与 <code>tenant.sqlite</code>。
                  <strong>应用隐私锁不等于数据库静态加密</strong>，全盘静态加密请依赖操作系统磁盘加密（如 Windows BitLocker / macOS FileVault）。
                </li>
                <li>
                  <strong>模型数据出站授权（P0-01）</strong>：全部业务出站通道均受显式服务端授权（grant + ledger）与发送时 fail-closed 复检把关，每次 AI 回复如实披露实际引用、实际发送、检索候选与被扣留来源。
                </li>
                <li>
                  <strong>主密钥信封与恢复</strong>：
                  {isDesktop && workspace.keyProtection
                    ? `当前主密钥信封后端为 ${workspace.keyProtection.backend}（OS 安全存储：${
                        workspace.keyProtection.osSecureAvailable ? '可用' : '不可用'
                      }${workspace.keyProtection.degraded ? ` · 已降级：${workspace.keyProtection.reason}` : ''}）。可前往「备份与恢复」导出或导入加密恢复密钥信封。`
                    : '仅用于加密保存 AI / GitHub / MCP 凭据，不加密业务数据库表。'}
                </li>
                <li>
                  <strong>Personal Agent 与云同步</strong>：暂不实现，拾念不会在后台监控屏幕、记录键盘或静默同步你的 Vault。
                </li>
              </ul>

              {isDesktop &&
                workspace.keyProtection &&
                (workspace.keyProtection.degraded || workspace.keyProtection.backend === 'none') && (
                  <div className={workspace.keyProtection.backend === 'none' ? styles.errBox : styles.warnBox} role="alert">
                    <strong>
                      {workspace.keyProtection.backend === 'none' ? '无法安全保存主密钥' : '主密钥保护强度已降低'}
                    </strong>
                    ：{workspace.keyProtection.reason || '请检查本机系统安全存储可用性。'}
                  </div>
                )}
            </div>

            <div className={styles.card}>
              <h2>受控工具与第三方 MCP（P0-03 正式范围）</h2>
              <p className={styles.note}>
                拾念在正式支持范围内维持第三方工具与 MCP 执行关闭。下方保留既有只读工具与审计明细视图：
              </p>
              <ToolsMcpSettingsSection />
            </div>
          </section>
        )}

        {/* 6. 知识大脑 */}
        {activeSection === 'graph' && (
          <section className={styles.section}>
            <h1>知识大脑</h1>
            <p className={styles.lead}>调整神经元式细小节点的默认视觉密度与缩放显现阈值；所有连线均来自真实记录关系。</p>

            <div className={styles.card}>
              <div className={styles.settingRow}>
                <div>
                  <h3>节点细腻程度</h3>
                  <p>精致微点（4.5–10.5px）最适合上百节点星群；标准微点（6–12px）略易点选。</p>
                </div>
                <Segment
                  ariaLabel="节点尺寸档位"
                  items={[
                    { value: 'fine' as const, label: '精致微点' },
                    { value: 'balanced' as const, label: '标准微点' },
                  ]}
                  value={graphPrefs.nodeScale}
                  onChange={(v) => updateGraphPrefs({ nodeScale: v })}
                />
              </div>

              <div className={styles.settingRow}>
                <div>
                  <h3>文字标签显现缩放阈值</h3>
                  <p>全景缩览时自动隐藏常规标签保持清爽，放大超过该倍率时渐现。</p>
                </div>
                <Segment
                  ariaLabel="标签显现阈值"
                  items={[
                    { value: '0.9', label: '90%' },
                    { value: '1.15', label: '115%' },
                    { value: '1.45', label: '145%' },
                  ]}
                  value={String(graphPrefs.labelZoomThreshold)}
                  onChange={(v) => updateGraphPrefs({ labelZoomThreshold: Number(v) })}
                />
              </div>

              <label className={styles.checkRow}>
                <input
                  type="checkbox"
                  checked={graphPrefs.defaultIncludeArchived}
                  onChange={(e) => updateGraphPrefs({ defaultIncludeArchived: e.target.checked })}
                />
                <span>进入知识大脑时默认包含已归档记录</span>
              </label>

              <label className={styles.checkRow}>
                <input
                  type="checkbox"
                  checked={graphPrefs.defaultPhysics}
                  onChange={(e) => updateGraphPrefs({ defaultPhysics: e.target.checked })}
                />
                <span>默认开启轻量拖拽物理牵引</span>
              </label>

              <div className={styles.actions}>
                <Link to="/graph" className={styles.linkBtn}>
                  立即前往知识大脑查看效果 →
                </Link>
              </div>
            </div>
          </section>
        )}

        {/* 7. 数据导入导出 */}
        {activeSection === 'io' && (
          <section className={styles.section}>
            <h1>数据导入与开放格式导出</h1>
            <p className={styles.lead}>你的数据完全属于你，可随时导出为开放可读格式；不含主密钥与加密凭据。</p>

            <div className={styles.card}>
              <h2>导出开放格式</h2>
              <div className={styles.actions}>
                <Button variant="primary" disabled={exportingMarkdown} onClick={() => void handleExportMarkdownVault()}>
                  {exportingMarkdown ? '打包 Markdown 中…' : '导出全库 Markdown Vault (ZIP)'}
                </Button>
                <Button variant="ghost" disabled={exportingJson} onClick={() => void handleExportJson()}>
                  {exportingJson ? '导出中…' : '导出全量文本记录 (JSON)'}
                </Button>
                <Link to="/topics" className={styles.linkBtn}>
                  前往主题页导出单主题 Markdown ZIP →
                </Link>
              </div>
              <p className={styles.note}>
                说明：全库 Markdown Vault 导出为标准 UTF-8 文件夹树（含念头、实践、经验、主题双链、成长日记、个人记忆、计划、日程、资料索引与伙伴对话，可直接用 Obsidian / Typora / VS Code 打开）；两种开放格式导出均不含 PDF 附件原件、主密钥与凭据，不替代「停机完整灾备」。
              </p>
            </div>

            <div className={styles.card}>
              <h2>个人资料导入</h2>
              <div className={styles.actions}>
                <Link to="/resources" className={styles.linkBtn}>
                  打开个人资料导入文本 / PDF / 网页 →
                </Link>
                {isDesktop && (
                  <Button variant="ghost" onClick={() => void handlePickDesktopPdf()}>
                    校验原生 PDF 选择通道（IPC）
                  </Button>
                )}
              </div>
              {pickedPdf && (
                <p className={styles.mono}>
                  已选：{pickedPdf.name}（{(pickedPdf.size / 1024).toFixed(1)} KB · sha256:{pickedPdf.sha256.slice(0, 16)}…）
                </p>
              )}
              {pdfNotice && <p className={styles.note}>{pdfNotice}</p>}
            </div>
          </section>
        )}

        {/* 3.5 联网搜索与 Personal Agent / MCP 接入 */}
        {activeSection === 'agent' && <AgentMcpSection />}

        {/* 3.6 多端联网双向同步（桌面 ↔ 云端 / 移动端 PWA / 小程序） */}
        {activeSection === 'sync' && <SyncSettingsSection />}

        {/* 8. 备份与恢复 */}
        {activeSection === 'backup' && <BackupRecoverySection />}

        {/* 9. 关于拾念 */}
        {activeSection === 'about' && (
          <section className={styles.section}>
            <h1>关于拾念 SHINIAN</h1>
            <div className={styles.card}>
              <p className={styles.philosophy}>「拾念不是管理人生的软件，而是帮助用户理解自己人生的软件。」</p>
              <p className={styles.lead}>让想法自由生长，让行动自然发生，让成长有迹可循。</p>
              <p className={styles.aboutDesc}>拾念是一款 <strong>Local-first 开源 AI 个人成长软件</strong>：数据优先存于本机，围绕「念头 → 实践 → 经验 → 成长日记 → 伙伴复盘」建立闭环，支持全文检索、知识星图、受控 Personal Agent（MCP）与自托管多端同步。</p>
              <div className={styles.aboutFlow}>{['念头捕捉', '小步实践', '经验沉淀', '成长日记', '伙伴复盘'].map((s, i) => <span key={s} className={styles.aboutFlowItem}>{i > 0 && <span className={styles.aboutFlowArrow}>→</span>}<span className={styles.aboutFlowChip}>{s}</span></span>)}</div>
            </div>
            <div className={styles.card}>
              <div className={styles.rowBetween}><h2>开源仓库与作品</h2><Pill kind="done">MIT 开源</Pill></div>
              <dl className={styles.kv}>
                <dt>代码仓库</dt><dd><a className={styles.linkBtn} href="https://github.com/Sansi-34/shinian" target="_blank" rel="noreferrer">github.com/Sansi-34/shinian ↗</a></dd>
                <dt>开源协议</dt><dd>MIT License（支持自托管与二次开发）</dd>
                <dt>反馈与动态</dt><dd><a className={styles.linkBtn} href="https://github.com/Sansi-34/shinian/issues" target="_blank" rel="noreferrer">GitHub Issues ↗</a>{' · '}<a className={styles.linkBtn} href="https://github.com/Sansi-34/shinian/releases" target="_blank" rel="noreferrer">Releases ↗</a></dd>
              </dl>
            </div>
            <div className={styles.card} data-testid="about-beta-group-card">
              <div className={styles.rowBetween}><h2>内测反馈群</h2><Pill kind="partial">筹备中</Pill></div>
              <div className={styles.aboutBetaBox}>
                <span className={styles.aboutBetaBadge}>内测交流</span>
                <p className={styles.aboutDesc}>内测反馈群正在筹备开放，后续将在此处提供群二维码与邀请入口，欢迎先通过 <a className={styles.linkBtn} href="https://github.com/Sansi-34/shinian/issues" target="_blank" rel="noreferrer">GitHub Issues ↗</a> 提交建议或反馈问题。</p>
              </div>
            </div>
            <div className={styles.card}>
              <h2>运行环境</h2>
              <dl className={styles.kv}>
                <dt>运行模式</dt><dd>{isDesktop ? 'Electron 本地桌面客户端' : 'Web 本地免密模式'}</dd>
                {appMeta && (<><dt>应用版本</dt><dd className={styles.mono}>{appMeta.appVersion}</dd><dt>Electron</dt><dd className={styles.mono}>{appMeta.electronVersion}</dd><dt>系统平台</dt><dd className={styles.mono}>{appMeta.platform}</dd><dt>离线门禁</dt><dd>{appMeta.offlineOnly ? '已强制离线（offlineOnly）' : '未强制离线'}</dd></>)}
              </dl>
              <div className={styles.actions}><Link to="/settings/legacy" className={styles.linkBtn}>打开经典全量 AI 设置视图（兼容保留） →</Link></div>
            </div>
          </section>
        )}
      </div>
    </V2Shell>
  );
}
