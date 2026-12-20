// 拾念 SHINIAN v0.1 - AI 模型设置页
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api, { ApiError } from '../api';
import type { AiSettings } from '../types';
import {
  CALENDAR_COLOR_PRESETS,
  DEFAULT_CALENDAR_COLOR,
  useCalendarColor,
  useLongTermMemoryEnabled,
} from '../v2/preferences';
import ToolsMcpSettingsSection from '../v2/companion/ToolsMcpSettingsSection';
import prefStyles from './SettingsPrefs.module.css';
import {
  AI_CONFIG_STATUS_LABEL,
  aiErrorText,
  formatTime,
  getAiConfigStatus,
} from '../types';

function errorMessage(e: unknown, fallback: string): string {
  if (e instanceof ApiError) {
    return e.body?.message || aiErrorText(e.body?.error, fallback);
  }
  return fallback;
}

export default function SettingsAiPage() {
  const [settings, setSettings] = useState<AiSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [modelId, setModelId] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [replaceKey, setReplaceKey] = useState(true);
  const [enabled, setEnabled] = useState(true);
  const [allowLocal, setAllowLocal] = useState(false);

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<{ field?: string; message: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [testing, setTesting] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);

  const [clearOpen, setClearOpen] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState<string | null>(null);
  const [calendarColor, setCalendarColor] = useCalendarColor();
  const [longTermMemoryEnabled, setLongTermMemoryEnabled, memorySettingMeta] =
    useLongTermMemoryEnabled();
  const [memorySummary, setMemorySummary] = useState<{
    active: number;
    candidate: number;
    history: number;
    hasMore: boolean;
  } | null>(null);
  const [memorySummaryError, setMemorySummaryError] = useState<string | null>(null);

  // GitHub Token（可选，研究一下）
  const [github, setGithub] = useState<{
    configured: boolean;
    hasToken: boolean;
    tokenFingerprint: string | null;
    updatedAt: number | null;
    apiBase: string;
    note: string;
  } | null>(null);
  const [githubLoading, setGithubLoading] = useState(true);
  const [githubError, setGithubError] = useState<string | null>(null);
  const [githubToken, setGithubToken] = useState('');
  const [githubSaving, setGithubSaving] = useState(false);
  const [githubNotice, setGithubNotice] = useState<string | null>(null);
  const [githubTest, setGithubTest] = useState<{
    login: string;
    scopes: string | null;
    rate: { limit: number | null; remaining: number | null; resetAt: number | null };
    apiBase: string;
  } | null>(null);
  const [githubTestError, setGithubTestError] = useState<string | null>(null);
  const [githubTesting, setGithubTesting] = useState(false);
  const [githubClearOpen, setGithubClearOpen] = useState(false);
  const [githubClearing, setGithubClearing] = useState(false);

  const config = settings?.config ?? null;
  const status = getAiConfigStatus(config);
  const test = config?.test ?? null;

  const dirty = config
    ? name !== config.name ||
      baseUrl !== config.baseUrl ||
      modelId !== config.modelId ||
      enabled !== config.enabled ||
      allowLocal !== config.allowLocal ||
      apiKey.trim().length > 0
    : Boolean(
        name.trim() ||
          baseUrl.trim() ||
          modelId.trim() ||
          apiKey.trim() ||
          !enabled ||
          allowLocal
      );

  useEffect(() => {
    load();
    loadGithub();
    api
      .listMemories({ limit: 100 })
      .then((res) => {
        const items = res.items ?? [];
        setMemorySummary({
          active: items.filter((m) => m.status === 'active').length,
          candidate: items.filter((m) => m.status === 'candidate').length,
          history: items.filter(
            (m) => m.status === 'disabled' || m.status === 'expired' || m.status === 'superseded'
          ).length,
          hasMore: res.nextOffset !== null && res.nextOffset !== undefined,
        });
        setMemorySummaryError(null);
      })
      .catch((e) => {
        setMemorySummary(null);
        setMemorySummaryError(errorMessage(e, '暂无法从服务端读取个人记忆统计。'));
      });
  }, []);

  async function loadGithub() {
    setGithubLoading(true);
    setGithubError(null);
    try {
      setGithub(await api.getGithubSettings());
    } catch (e) {
      setGithubError(errorMessage(e, '无法读取 GitHub 设置'));
    } finally {
      setGithubLoading(false);
    }
  }

  async function saveGithub(e: React.FormEvent) {
    e.preventDefault();
    if (githubSaving || !githubToken.trim()) return;
    setGithubSaving(true);
    setGithubNotice(null);
    setGithubError(null);
    setGithubTest(null);
    setGithubTestError(null);
    try {
      const res = await api.saveGithubToken(githubToken.trim());
      setGithub({
        configured: res.configured,
        hasToken: res.hasToken,
        tokenFingerprint: res.tokenFingerprint,
        updatedAt: res.updatedAt,
        apiBase: res.apiBase,
        note: res.note,
      });
      setGithubToken('');
      setGithubNotice('GitHub Token 已加密保存；只会在读取公开仓库时发送给 GitHub API。');
    } catch (error) {
      setGithubError(errorMessage(error, '保存 GitHub Token 失败'));
    } finally {
      setGithubSaving(false);
    }
  }

  async function testGithub() {
    if (githubTesting || !github?.hasToken) return;
    setGithubTesting(true);
    setGithubTestError(null);
    setGithubNotice(null);
    try {
      setGithubTest(await api.testGithubToken());
    } catch (error) {
      setGithubTest(null);
      setGithubTestError(errorMessage(error, 'GitHub 连接测试失败'));
    } finally {
      setGithubTesting(false);
    }
  }

  async function clearGithub() {
    setGithubClearing(true);
    setGithubError(null);
    try {
      await api.deleteGithubToken();
      setGithub({
        configured: false,
        hasToken: false,
        tokenFingerprint: null,
        updatedAt: null,
        apiBase: github?.apiBase ?? 'https://api.github.com',
        note: '不填写 Token 时使用 GitHub 公开读取额度。',
      });
      setGithubTest(null);
      setGithubClearOpen(false);
      setGithubNotice('GitHub Token 已清除；之后会使用匿名公开读取。');
    } catch (error) {
      setGithubError(errorMessage(error, '清除 GitHub Token 失败'));
    } finally {
      setGithubClearing(false);
    }
  }

  useEffect(() => {
    if (!dirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [dirty]);

  async function load() {
    setLoading(true);
    setLoadError(null);
    try {
      const data = await api.getAiSettings();
      applySettings(data);
    } catch (e) {
      setLoadError(errorMessage(e, '无法读取 AI 设置'));
    } finally {
      setLoading(false);
    }
  }

  function applySettings(data: AiSettings) {
    setSettings(data);
    const c = data.config;
    setName(c?.name ?? '');
    setBaseUrl(c?.baseUrl ?? '');
    setModelId(c?.modelId ?? '');
    setEnabled(c?.enabled ?? true);
    setAllowLocal(c?.allowLocal ?? false);
    setApiKey('');
    setReplaceKey(!c?.hasApiKey);
    setFieldError(null);
    setSaveError(null);
    setTestError(null);
  }

  function clearFeedback() {
    setNotice(null);
    setSaveError(null);
    setFieldError(null);
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (saving || testing || !dirty) return;
    setSaveError(null);

    const trimmedName = name.trim();
    const trimmedBase = baseUrl.trim();
    const trimmedModel = modelId.trim();

    if (!trimmedName) {
      setFieldError({ field: 'name', message: '请填写配置名称。' });
      return;
    }
    if (trimmedName.length > 40) {
      setFieldError({ field: 'name', message: '配置名称不能超过 40 个字符。' });
      return;
    }
    if (!trimmedBase) {
      setFieldError({ field: 'baseUrl', message: '请填写 Base URL。' });
      return;
    }
    if (!trimmedModel) {
      setFieldError({ field: 'modelId', message: '请填写 Model ID。' });
      return;
    }
    if (trimmedModel.length > 120) {
      setFieldError({ field: 'modelId', message: 'Model ID 不能超过 120 个字符。' });
      return;
    }
    if (!config?.hasApiKey && !apiKey.trim()) {
      setFieldError({ field: 'apiKey', message: '首次保存需要填写 API Key。' });
      return;
    }

    setSaving(true);
    setNotice(null);
    setSaveError(null);
    setFieldError(null);
    try {
      const res = await api.saveAiSettings({
        name: trimmedName,
        baseUrl: trimmedBase,
        modelId: trimmedModel,
        apiKey: apiKey.trim() ? apiKey : undefined,
        enabled,
        allowLocal,
      });
      applySettings(res);
      const nextTest = res.config?.test;
      setNotice(
        nextTest?.stale
          ? '设置已保存。地址、模型或密钥有变化，连接测试已标记为过期。'
          : '设置已保存。'
      );
    } catch (e) {
      if (e instanceof ApiError && e.status === 400) {
        setFieldError({
          field: e.body?.field,
          message: e.body?.message || '设置格式不正确，请检查。',
        });
      } else {
        setSaveError(errorMessage(e, '保存失败，请重试'));
      }
    } finally {
      setSaving(false);
    }
  }

  async function runTest() {
    if (!config || testing) return;
    if (dirty) {
      setTestError('有未保存的修改，请先保存后再测试。');
      return;
    }
    if (!config.enabled) {
      setTestError('配置已停用，测试前请先启用并保存。');
      return;
    }
    setTesting(true);
    setTestError(null);
    setNotice(null);
    try {
      const res = await api.testAiSettings();
      setSettings((prev) => (prev ? { ...prev, config: res.config } : prev));
      setNotice(res.test.status === 'success' ? '连接测试成功。' : '连接测试失败，请查看测试结果。');
    } catch (e) {
      setTestError(errorMessage(e, '连接测试失败，请稍后重试'));
    } finally {
      setTesting(false);
    }
  }

  async function clearConfig() {
    if (clearing) return;
    setClearing(true);
    setClearError(null);
    try {
      await api.deleteAiSettings();
      const prev = settings;
      applySettings({
        configured: false,
        config: null,
        masterKey: prev?.masterKey ?? { path: 'db/master.key', exists: false },
        limits: prev?.limits ?? {
          maxCaptureChars: 4000,
          maxConstraintChars: 200,
          timeoutMs: 60000,
        },
      });
      setClearOpen(false);
      setNotice('AI 配置已清除。生成历史仍保留。');
    } catch (e) {
      setClearError(errorMessage(e, '清除失败，请重试'));
    } finally {
      setClearing(false);
    }
  }

  if (loading) {
    return (
      <div className="page settings-page">
        <p className="muted" role="status">加载中…</p>
      </div>
    );
  }

  if (!settings) {
    return (
      <div className="page settings-page">
        <div className="crumb"><Link to="/settings">← 返回设置</Link></div>
        <h1 className="page-title">AI 模型</h1>
        <p className="error-msg" role="alert">{loadError || '无法读取 AI 设置'}</p>
        <button className="btn" onClick={load}>重试</button>
      </div>
    );
  }

  return (
    <div className="page settings-page">
      <div className="crumb"><Link to="/settings">← 返回设置</Link></div>

      <div className="settings-head">
        <div>
          <h1 className="page-title">模型、记忆与工具设置</h1>
          <p className="page-subtitle" data-testid="settings-privacy-scope-note">
            当前版本定位为<strong>单实例、单用户自部署 Beta</strong>（不支持安全的多租户公共部署）。个人记录主要保存在你部署的拾念实例中；启用外部 AI 模型、外部研究服务或第三方工具时，经过授权的相关信息会被发送给对应服务。API 密钥与工具凭据加密保存在当前实例中，你可在此及每次对话中管理具体权限。
          </p>
        </div>
        <span className={`ai-status-badge status-${status}`} role="status">
          {AI_CONFIG_STATUS_LABEL[status]}
        </span>
      </div>

      {status === 'unconfigured' && (
        <p className="hint" role="status">
          还没有可用的模型配置：生成回答与生成替代词都会被禁用，检索和核对来源不受影响。
          填好下面四项并保存，再点「测试连接」确认能通即可。
        </p>
      )}

      {dirty && (
        <div className="unsaved-banner" role="status">
          <span>有未保存的修改。</span>
          <button type="submit" form="ai-settings-form" className="btn primary small" disabled={saving}>
            保存修改
          </button>
        </div>
      )}

      {notice && <p className="save-ok" role="status">{notice}</p>}

      <form id="ai-settings-form" className="settings-form" onSubmit={save} noValidate>
        <section className="section">
          <h3>基本信息</h3>
          <label className="field">
            <span>配置名称</span>
            <input
              type="text"
              value={name}
              maxLength={40}
              placeholder="例如：DeepSeek"
              onChange={(e) => {
                setName(e.target.value);
                clearFeedback();
              }}
            />
            {fieldError?.field === 'name' && <span className="field-error" role="alert">{fieldError.message}</span>}
          </label>

          <label className="field">
            <span>Base URL</span>
            <input
              type="url"
              value={baseUrl}
              placeholder="https://api.deepseek.com/v1"
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => {
                setBaseUrl(e.target.value);
                clearFeedback();
              }}
            />
            <span className="field-hint">
              填写 OpenAI 兼容服务根地址，例如 https://api.openai.com/v1。末尾斜杠会自动处理；未写 /v1 时会自动补上。
            </span>
            <span className="field-hint">
              也支持 https://api.deepseek.com/v1、http://127.0.0.1:11434/v1（本机地址需勾选下方允许）。
            </span>
            {fieldError?.field === 'baseUrl' && <span className="field-error" role="alert">{fieldError.message}</span>}
          </label>

          <label className="field">
            <span>Model ID</span>
            <input
              type="text"
              value={modelId}
              maxLength={120}
              placeholder="例如：deepseek-chat"
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => {
                setModelId(e.target.value);
                clearFeedback();
              }}
            />
            {fieldError?.field === 'modelId' && <span className="field-error" role="alert">{fieldError.message}</span>}
          </label>

          {config?.hasApiKey ? (
            <div className="key-block">
              <div className="key-row">
                <span className="key-state">API Key 已配置</span>
                {!replaceKey ? (
                  <button
                    type="button"
                    className="btn small"
                    onClick={() => {
                      setReplaceKey(true);
                      setNotice(null);
                    }}
                  >
                    替换密钥
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn small"
                    onClick={() => {
                      setReplaceKey(false);
                      setApiKey('');
                      setFieldError(null);
                    }}
                  >
                    取消替换
                  </button>
                )}
              </div>
              {replaceKey && (
                <label className="field">
                  <span>新 API Key</span>
                  <input
                    type="password"
                    value={apiKey}
                    placeholder="输入新的 API Key"
                    autoComplete="new-password"
                    onChange={(e) => {
                      setApiKey(e.target.value);
                      clearFeedback();
                    }}
                  />
                  <span className="field-hint">留空保存则保留原密钥。</span>
                  {fieldError?.field === 'apiKey' && <span className="field-error" role="alert">{fieldError.message}</span>}
                </label>
              )}
            </div>
          ) : (
            <label className="field">
              <span>API Key</span>
              <input
                type="password"
                value={apiKey}
                placeholder="输入 API Key"
                autoComplete="new-password"
                onChange={(e) => {
                  setApiKey(e.target.value);
                  clearFeedback();
                }}
              />
              <span className="field-hint">仅用于本机调用模型；保存后只显示「已配置」。</span>
              {fieldError?.field === 'apiKey' && <span className="field-error" role="alert">{fieldError.message}</span>}
            </label>
          )}

          <label className="checkbox-field">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => {
                setEnabled(e.target.checked);
                clearFeedback();
              }}
            />
            <span>
              <strong>启用这个配置</strong>
              <span className="field-hint">停用后「帮我试一步」不会调用模型。</span>
            </span>
          </label>

          <label className="checkbox-field">
            <input
              type="checkbox"
              checked={allowLocal}
              onChange={(e) => {
                setAllowLocal(e.target.checked);
                clearFeedback();
              }}
            />
            <span>
              <strong>允许本机/内网地址</strong>
              <span className="field-hint">
                仅在连接 Ollama 等本机服务时勾选。公网地址不需要开启。
              </span>
            </span>
          </label>

          {saveError && <p className="error-msg" role="alert">{saveError}</p>}
          {fieldError && !fieldError.field && <p className="error-msg" role="alert">{fieldError.message}</p>}

          <div className="form-actions">
            <button className="btn primary" type="submit" disabled={!dirty || saving || testing}>
              {saving ? '保存中…' : '保存设置'}
            </button>
            {dirty && <span className="hint">修改尚未保存</span>}
          </div>
        </section>
      </form>

      <section className="section test-panel" aria-live="polite">
        <div className="section-head">
          <h3>连接测试</h3>
          {test && (
            <span
              className={`ai-status-badge small status-${
                test.stale ? 'stale' : test.status === 'success' ? 'success' : 'failure'
              }`}
            >
              {test.stale
                ? AI_CONFIG_STATUS_LABEL.stale
                : test.status === 'success'
                  ? AI_CONFIG_STATUS_LABEL.success
                  : AI_CONFIG_STATUS_LABEL.failure}
            </span>
          )}
        </div>
        <p className="hint">将发送一次固定短请求，可能产生少量模型费用。</p>
        <div className="row-actions">
          <button
            className="btn"
            type="button"
            onClick={runTest}
            disabled={!config || !config.enabled || dirty || testing || saving}
          >
            {testing ? '测试中…' : '测试连接'}
          </button>
          {dirty && <span className="hint">有未保存的修改，请先保存后再测试。</span>}
          {!config && <span className="hint">保存配置后才能测试。</span>}
          {config && !config.enabled && <span className="hint">配置已停用，测试前请先启用并保存。</span>}
        </div>
        {testError && <p className="error-msg" role="alert">{testError}</p>}

        {test ? (
          <div className={`test-result ${test.status}${test.stale ? ' stale' : ''}`}>
            {test.stale && (
              <p className="stale-note">地址、模型或密钥已变更，这份结果不再代表当前配置，请重新测试。</p>
            )}
            <dl className="test-meta">
              <div>
                <dt>实际模型</dt>
                <dd>{test.modelId}</dd>
              </div>
              <div>
                <dt>测试时间</dt>
                <dd>{formatTime(test.testedAt)}</dd>
              </div>
              <div>
                <dt>耗时</dt>
                <dd>{test.durationMs} ms</dd>
              </div>
              <div>
                <dt>地址</dt>
                <dd className="break-all">{test.baseUrl}</dd>
              </div>
            </dl>
            {test.status === 'failure' && (
              <div className="test-failure">
                <p>
                  <strong>{aiErrorText(test.errorCode, '连接失败')}</strong>
                </p>
                {test.errorDetail && <p className="test-detail">{test.errorDetail}</p>}
              </div>
            )}
          </div>
        ) : (
          <p className="muted">尚未测试。保存配置后可测试连接。</p>
        )}
      </section>

      <section className="section github-settings" aria-live="polite">
        <div className="section-head">
          <h3>GitHub 公开读取（研究一下）</h3>
          <span className={`ai-status-badge small status-${github?.hasToken ? 'success' : 'stale'}`}>
            {github?.hasToken ? '已配置 Token' : '匿名读取'}
          </span>
        </div>
        <p className="hint">
          不配置 Token 也能读取 GitHub 公开仓库，但匿名额度较低；配置后只在请求 GitHub API 时使用，
          不会发送给模型。Token 与 API Key 同样使用 AES-256-GCM 加密保存在本机。
        </p>
        {githubLoading && <p className="muted">正在读取 GitHub 设置…</p>}
        {githubError && <p className="error-msg" role="alert">{githubError}</p>}
        {github && (
          <>
            <dl className="test-meta">
              <div>
                <dt>接口地址</dt>
                <dd className="break-all">{github.apiBase}</dd>
              </div>
              <div>
                <dt>Token</dt>
                <dd>
                  {github.hasToken
                    ? `已配置（指纹 ${github.tokenFingerprint ?? '—'}，${github.updatedAt ? formatTime(github.updatedAt) : '—'}）`
                    : '未配置，使用匿名公开额度'}
                </dd>
              </div>
            </dl>
            {github.hasToken && (
              <div className="row-actions">
                <button className="btn" type="button" onClick={testGithub} disabled={githubTesting}>
                  {githubTesting ? '测试中…' : '测试 Token'}
                </button>
                <button className="btn danger-outline" type="button" onClick={() => setGithubClearOpen(true)}>
                  清除 Token…
                </button>
              </div>
            )}
            {githubTestError && <p className="error-msg" role="alert">{githubTestError}</p>}
            {githubTest && (
              <div className="test-result success">
                <dl className="test-meta">
                  <div><dt>登录账号</dt><dd>{githubTest.login}</dd></div>
                  <div><dt>Scopes</dt><dd>{githubTest.scopes || '（未返回）'}</dd></div>
                  <div>
                    <dt>剩余额度</dt>
                    <dd>{githubTest.rate.remaining ?? '未知'} / {githubTest.rate.limit ?? '未知'}</dd>
                  </div>
                  <div>
                    <dt>额度重置</dt>
                    <dd>{githubTest.rate.resetAt ? formatTime(githubTest.rate.resetAt) : '未知'}</dd>
                  </div>
                </dl>
              </div>
            )}
            <form className="settings-form" onSubmit={saveGithub}>
              <label className="field">
                <span>{github.hasToken ? '替换 GitHub Token' : 'GitHub Token（可选）'}</span>
                <input
                  type="password"
                  value={githubToken}
                  placeholder={github.hasToken ? '输入新 Token 以替换' : 'github_pat_… 或 ghp_…'}
                  autoComplete="new-password"
                  spellCheck={false}
                  onChange={(e) => {
                    setGithubToken(e.target.value);
                    setGithubNotice(null);
                  }}
                />
                <span className="field-hint">
                  公开仓库只需只读权限；建议使用 fine-grained token，并只授予 Public repositories 读取。
                </span>
              </label>
              {githubNotice && <p className="save-ok" role="status">{githubNotice}</p>}
              <div className="form-actions">
                <button className="btn primary" type="submit" disabled={githubSaving || !githubToken.trim()}>
                  {githubSaving ? '保存中…' : github.hasToken ? '替换 Token' : '保存 Token'}
                </button>
              </div>
            </form>
            <p className="hint">
              GitHub 未检测到许可证时，只代表仓库没有 LICENSE 文件，不代表可以直接商用；依赖许可证和你的具体使用方式仍需单独判断。
            </p>
          </>
        )}
        {github?.hasToken && (
          <p className="hint">
            本机 API Key 与 GitHub Token 的主密钥都位于 db/master.key；备份时需一并保留。
          </p>
        )}
      </section>

      {githubClearOpen && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="clear-github-title">
          <div className="modal">
            <h3 id="clear-github-title">清除 GitHub Token？</h3>
            <p>之后研究一下会改用匿名公开读取，额度更低。已获取的仓库资料不会受影响。</p>
            <div className="row-actions">
              <button className="btn danger" type="button" onClick={clearGithub} disabled={githubClearing}>
                {githubClearing ? '清除中…' : '确认清除'}
              </button>
              <button className="btn" type="button" onClick={() => setGithubClearOpen(false)} disabled={githubClearing}>
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      <section id="calendar-color" className="section info-section" aria-label="周期回顾日程表颜色偏好">
        <h3>周期回顾偏好</h3>
        <p className="hint">
          自定义「周期回顾」中念头日程表有念头日期的点亮颜色（保存在本机）。
        </p>
        <div className={prefStyles.prefGroup}>
          <div className={prefStyles.prefRow}>
            <span className={prefStyles.prefLabel}>日程表有念头时点亮颜色（无念头固定为灰色）</span>
            <div className={prefStyles.swatchBar}>
              {CALENDAR_COLOR_PRESETS.map((preset) => {
                const active = calendarColor === preset.value;
                return (
                  <button
                    key={preset.value}
                    type="button"
                    className={`${prefStyles.swatch}${active ? ' ' + prefStyles.swatchActive : ''}`}
                    style={{ backgroundColor: preset.value, color: preset.value }}
                    title={preset.name}
                    aria-label={`选择颜色 ${preset.name}`}
                    aria-pressed={active}
                    onClick={() => setCalendarColor(preset.value)}
                  />
                );
              })}
              <label className={prefStyles.customColorLabel}>
                <input
                  type="color"
                  className={prefStyles.colorPicker}
                  value={calendarColor}
                  aria-label="自定义日程表点亮颜色"
                  onChange={(e) => setCalendarColor(e.target.value)}
                />
                <span>自定义</span>
                <span className={prefStyles.hexText}>{calendarColor.toUpperCase()}</span>
              </label>
              {calendarColor !== DEFAULT_CALENDAR_COLOR && (
                <button
                  type="button"
                  className="btn small"
                  onClick={() => setCalendarColor(DEFAULT_CALENDAR_COLOR)}
                >
                  恢复默认蓝
                </button>
              )}
            </div>
            <div className={prefStyles.previewBar} aria-label="日程表颜色实时预览">
              <span className={prefStyles.previewItem}>
                <span className={`${prefStyles.previewCell} ${prefStyles.previewCellGray}`} aria-hidden="true" />
                无念头（灰色）
              </span>
              <span className={prefStyles.previewItem}>
                <span
                  className={prefStyles.previewCell}
                  style={{
                    backgroundColor: calendarColor,
                    boxShadow: `0 0 10px ${calendarColor}66`,
                  }}
                  aria-hidden="true"
                />
                有念头（当前点亮色）
              </span>
            </div>
          </div>
        </div>
      </section>

      <section className="section info-section" data-testid="settings-memory-section">
        <div className="section-head">
          <h3>个人记忆与上下文控制</h3>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {memorySummary && memorySummary.candidate > 0 && (
              <Link to="/memories?tab=candidate" className="btn small" data-testid="settings-open-candidates">
                待确认候选 ({memorySummary.candidate})
              </Link>
            )}
            <Link to="/memories" className="btn small" data-testid="settings-open-memories">
              个人记忆管理 →
            </Link>
          </div>
        </div>
        <p className="info-text">
          管理拾念跨会话可参考的偏好、阶段目标与知识结论。所有记忆均保存在服务端并绑定真实来源，支持搜索、编辑、确认/拒绝候选、停用、恢复与删除。
          {memorySummary
            ? ` 当前有效记忆 ${memorySummary.active}${memorySummary.hasMore ? '+' : ''} 条，候选记忆 ${memorySummary.candidate}${memorySummary.hasMore ? '+' : ''} 条，历史与停用记忆 ${memorySummary.history}${memorySummary.hasMore ? '+' : ''} 条。`
            : memorySummaryError
              ? ` ${memorySummaryError}`
              : ''}
        </p>
        <label className="checkbox-row" style={{ marginTop: 10, marginBottom: 6 }}>
          <input
            type="checkbox"
            checked={longTermMemoryEnabled}
            disabled={memorySettingMeta.saving}
            onChange={(e) => void setLongTermMemoryEnabled(e.target.checked)}
            data-testid="settings-memory-toggle"
          />
          <span>
            账户级全局启用长期个人记忆（服务端持久化，跨浏览器一致生效
            {memorySettingMeta.confirmationState === 'pending_confirm'
              ? ' · 界面已切换，等待后端确认…'
              : memorySettingMeta.confirmationState === 'confirmed'
                ? ' · 后端已确认'
                : memorySettingMeta.confirmationState === 'unverified'
                  ? ' · 后端未确认'
                  : ''}
            ）
          </span>
        </label>
        <p className="hint" role="status" data-testid="settings-memory-confirm-state" style={{ marginTop: 0 }}>
          {memorySettingMeta.confirmationState === 'pending_confirm'
            ? '正在等待服务端确认此次授权变更…'
            : memorySettingMeta.confirmationState === 'confirmed'
              ? `服务端已确认：当前${longTermMemoryEnabled ? '允许使用个人记忆' : '已关闭个人记忆'}${
                  memorySettingMeta.lastConfirmedAt
                    ? `（确认于 ${formatTime(memorySettingMeta.lastConfirmedAt)}）`
                    : ''
                }。关闭后后续请求立即遵守；已发往模型的历史请求数据不会被虚构撤回。`
              : memorySettingMeta.confirmationState === 'failed'
                ? '上次切换未获服务端确认，界面已保持服务端原授权状态，请重试。'
                : memorySettingMeta.confirmationState === 'unverified'
                  ? memorySettingMeta.syncError || '暂无法连接本地后端核实个人记忆设置。'
                  : '正在同步服务端个人记忆设置…'}
          {(memorySettingMeta.confirmationState === 'failed' ||
            memorySettingMeta.confirmationState === 'unverified') && (
            <>
              {' '}
              <button
                type="button"
                className="btn small"
                onClick={() => void memorySettingMeta.refresh()}
              >
                重新核实
              </button>
            </>
          )}
        </p>
        {memorySettingMeta.error && (
          <p className="error-msg" role="alert" style={{ marginTop: 4 }}>
            {memorySettingMeta.error}
          </p>
        )}
        <p className="hint" data-testid="settings-context-boundaries">
          <strong>明确区分 5 类信息范围与服务端授权边界：</strong>
          <br />
          1. <strong>个人记忆</strong>：已确认的个人记忆（<code>memory:*</code>）及当前主题下的「已确认决定」。有效授权 = <strong>账户级全局总闸门 ∧ 单次请求开关 ∧ 场景策略</strong>。全局关闭或单轮携带 <code>useMemory: false</code> 时，服务端出站门禁强制拦截所有个人记忆（含主题已确认决定、记忆派生历史回传、工具检索与个性化研究），单次请求或研究模式无法扩大授权。
          <br />
          2. <strong>当前会话上下文</strong>：当前输入及正在进行的对话轮次；历史消息回传附带服务端签发的 HMAC 来源令牌，关闭记忆时含记忆派生或缺少可信令牌的历史由服务端自动扣留（界面历史保持完整显示）。
          <br />
          3. <strong>当前主题信息</strong>：普通聊天模式带主题仅读取主题基本信息；显式进入上下文讨论或规划时才读取计划进度、近期行动与未解问题等最新业务状态（关闭个人记忆时不含已确认决定）。
          <br />
          4. <strong>历史记录检索</strong>：按当前对话意图与场景检索的念头、行动、经验、计划原文与知识关联，独立于个人记忆开关；如需完全不调用外部 AI，请使用首页「直记念头（免 AI）」；如需只基于手动点选条目提问，请使用「手动勾选依据问记录」。
          <br />
          5. <strong>用户主动选中的资料</strong>：你在对话或资料页显式点选的 PDF、网页或记录，仅在你主动选择时附带。
          <br />
          <strong>服务端持久化说明</strong>：账户级全局个人记忆开关持久化于服务端数据库（<code>GET/PUT /api/settings/memory</code>，跨浏览器一致生效），不再依赖单浏览器本地偏好；单条记忆的「确认 / 停用 / 恢复 / 删除」同样直接持久化于服务端数据库。
        </p>
      </section>

      <ToolsMcpSettingsSection />

      <section className="section info-section" data-testid="settings-backup-boundary-section">
        <h3>主密钥与数据备份边界</h3>
        <p className="info-text">
          API Key、GitHub Token 与 MCP 访问凭据均使用 AES-256-GCM 加密后保存在当前实例数据库中；主密钥独立存放于 <code>db/master.key</code>，不存入数据库。
        </p>
        <p className="hint break-all" data-testid="settings-master-key-status">
          主密钥路径：<code>{settings.masterKey.path}</code>
          {settings.masterKey.exists
            ? '（文件已存在 · 缺失或更换将导致已加密密钥无法解密）'
            : '（尚未生成 · 首次保存 API Key 时创建）'}
        </p>
        <p className="hint" data-testid="settings-backup-boundary-note">
          <strong>正式完整灾备前提（停机 / 写入冻结）与普通 JSON 导出边界：</strong>
          <br />
          · <strong>正式完整灾备必须先停止服务及所有后台写入</strong>（或采用等价全局写入冻结），再在部署主机执行 <code>node scripts/backup-all.mjs --offline</code> 生成完整备份包，并使用 <code>scripts/restore-backup.mjs</code> 恢复到全新目录。
          <br />
          · <strong>文件完整性 ≠ 跨数据库一致性</strong>：控制库与业务库是两个独立 SQLite 文件，<strong>未冻结的在线独立快照（<code>--online</code>）可能产生跨库混合时点（<code>mixed-point-in-time</code>），不能作为全局一致恢复点</strong>；默认不带参数执行时若探针检测到写入活动将直接拒绝（退出码 2）。
          <br />
          · <strong>普通 JSON 导出 ≠ 完整灾备</strong>：浏览器中的「导出文本记录 (JSON)」（<code>/api/export</code>）仅导出业务文本记录快照，<strong>不包含上传的 PDF 原始附件与主密钥</strong>，不能替代完整灾备；早期单库或无附件旧包亦不能升级为完整灾备。
          <br />
          · <strong>主密钥独立保管</strong>：备份默认不包含明文主密钥（仅记指纹），请将 <code>db/master.key</code> 单独离线保管；恢复时若缺少匹配主密钥，业务数据与附件仍可恢复，但已加密的模型密钥与工具凭据无法解密，需重新配置。详见 <code>docs/backup-restore.md</code>。
        </p>
      </section>

      {config && (
        <section className="section danger-zone">
          <h3>清除配置</h3>
          <p className="muted">删除当前模型配置和已保存的加密 API Key。生成历史会保留。</p>
          <button type="button" className="btn danger-outline" onClick={() => setClearOpen(true)}>
            清除配置…
          </button>
        </section>
      )}

      {clearOpen && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="clear-ai-title">
          <div className="modal">
            <h3 id="clear-ai-title">清除 AI 配置？</h3>
            <p>将删除配置名称、Base URL、Model ID 和已保存的加密 API Key。</p>
            <p className="muted">已有生成记录会保留。此操作不可撤销；之后可重新填写配置。</p>
            {clearError && <p className="error-msg" role="alert">{clearError}</p>}
            <div className="row-actions">
              <button
                type="button"
                className="btn danger"
                onClick={clearConfig}
                disabled={clearing}
              >
                {clearing ? '清除中…' : '确认清除'}
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => setClearOpen(false)}
                disabled={clearing}
                autoFocus
              >
                取消
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
