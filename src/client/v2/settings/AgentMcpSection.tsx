import { useCallback, useEffect, useMemo, useState } from 'react';
import api, { ApiError, resolveApiTransportMode } from '../../api';
import type {
  AgentAuditLogItem,
  AgentScope,
  AgentTokensOverviewResponse,
  NetworkSearchTestResponse,
  NetworkSettingsView,
} from '../../types';
import Button from '../ui/Button';
import Pill from '../ui/Pill';
import styles from './AgentMcpSection.module.css';

type SnippetTab = 'mcp_http' | 'mcp_stdio' | 'rest_openapi';

function formatTime(ms: number | null): string {
  if (!ms) return '尚未使用';
  try {
    return new Date(ms).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return String(ms);
  }
}

function errMsg(err: unknown, fallback: string): string {
  if (err instanceof ApiError && typeof err.body?.message === 'string') return err.body.message;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export default function AgentMcpSection() {
  // 1. L3 联网策略与搜索配置
  const [net, setNet] = useState<NetworkSettingsView | null>(null);
  const [netLoading, setNetLoading] = useState(true);
  const [netSaving, setNetSaving] = useState(false);
  const [netMsg, setNetMsg] = useState<string | null>(null);
  const [netErr, setNetErr] = useState<string | null>(null);
  const [customUrl, setCustomUrl] = useState('');
  const [customKey, setCustomKey] = useState('');
  const [probeQuery, setProbeQuery] = useState('Model Context Protocol');
  const [probing, setProbing] = useState(false);
  const [probeRes, setProbeRes] = useState<NetworkSearchTestResponse | null>(null);

  // 2. Agent Token 与 MCP Server
  const [overview, setOverview] = useState<AgentTokensOverviewResponse | null>(null);
  const [auditLogs, setAuditLogs] = useState<AgentAuditLogItem[]>([]);
  const [tokenName, setTokenName] = useState('');
  const [tokenNote, setTokenNote] = useState('');
  const [scopeRead, setScopeRead] = useState(true);
  const [scopeWrite, setScopeWrite] = useState(true);
  const [scopeDelete, setScopeDelete] = useState(false);
  const [creatingToken, setCreatingToken] = useState(false);
  const [freshSecret, setFreshSecret] = useState<{ name: string; secretToken: string } | null>(null);
  const [agentMsg, setAgentMsg] = useState<string | null>(null);
  const [agentErr, setAgentErr] = useState<string | null>(null);
  const [snippetTab, setSnippetTab] = useState<SnippetTab>('mcp_http');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setNetLoading(true);
    try {
      const [netView, tokView, auditView] = await Promise.all([
        api.getNetworkSettings(),
        api.getAgentTokensOverview(),
        api.getAgentAuditLogs(30),
      ]);
      setNet(netView);
      setCustomUrl(netView.customSearchUrl ?? '');
      setOverview(tokView);
      setAuditLogs(auditView.items ?? []);
    } catch (err) {
      setNetErr(errMsg(err, '加载联网与 Agent 配置失败。'));
    } finally {
      setNetLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleCopy = async (key: string, text: string) => {
    const ok = await copyText(text);
    if (ok) {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 2000);
    }
  };

  const handleToggleWebAccess = async () => {
    if (!net || netSaving) return;
    setNetSaving(true);
    setNetMsg(null);
    setNetErr(null);
    try {
      const updated = await api.updateNetworkSettings({ webAccessEnabled: !net.webAccessEnabled });
      setNet(updated);
      setNetMsg(updated.webAccessEnabled ? '已开启联网搜索与外部研究（L3）。' : '已关闭联网搜索与外部研究，仅保留本机/大模型连接。');
    } catch (err) {
      setNetErr(errMsg(err, '更新联网开关失败。'));
    } finally {
      setNetSaving(false);
    }
  };

  const handleSaveCustomSearch = async () => {
    setNetSaving(true);
    setNetMsg(null);
    setNetErr(null);
    try {
      const updated = await api.updateNetworkSettings({
        customSearchUrl: customUrl.trim() || null,
        ...(customKey.trim() ? { customSearchKey: customKey.trim() } : {}),
      });
      setNet(updated);
      setCustomKey('');
      setNetMsg(updated.customSearchUrl ? '已保存自定义搜索服务地址与密钥。' : '已恢复使用内置免 Key 公开网页搜索。');
    } catch (err) {
      setNetErr(errMsg(err, '保存自定义搜索配置失败。'));
    } finally {
      setNetSaving(false);
    }
  };

  const handleClearCustomKey = async () => {
    setNetSaving(true);
    setNetMsg(null);
    setNetErr(null);
    try {
      const updated = await api.updateNetworkSettings({ clearCustomSearchKey: true });
      setNet(updated);
      setCustomKey('');
      setNetMsg('已清除自定义搜索 API Key。');
    } catch (err) {
      setNetErr(errMsg(err, '清除密钥失败。'));
    } finally {
      setNetSaving(false);
    }
  };

  const handleProbeWeb = async () => {
    setProbing(true);
    setProbeRes(null);
    setNetErr(null);
    try {
      const res = await api.testNetworkSearch(probeQuery.trim() || 'Model Context Protocol', 3);
      setProbeRes(res);
    } catch (err) {
      setProbeRes({ ok: false, error: errMsg(err, '联网测试失败。') });
    } finally {
      setProbing(false);
    }
  };

  const handleCreateToken = async () => {
    const cleanName = tokenName.trim();
    if (!cleanName) {
      setAgentErr('请先填写 Agent 名称，例如 Grok Bot / Hob / Muse。');
      return;
    }
    const scopes: AgentScope[] = [];
    if (scopeRead) scopes.push('read');
    if (scopeWrite) scopes.push('write');
    if (scopeDelete) scopes.push('delete');
    if (scopes.length === 0) scopes.push('read');

    setCreatingToken(true);
    setAgentErr(null);
    setAgentMsg(null);
    try {
      const created = await api.createAgentToken({
        name: cleanName,
        scopes,
        note: tokenNote.trim() || null,
      });
      setFreshSecret({ name: created.token.name, secretToken: created.secretToken });
      setTokenName('');
      setTokenNote('');
      setScopeDelete(false);
      setAgentMsg(`已为「${created.token.name}」签发专属令牌，请立即复制保存。`);
      await loadAll();
    } catch (err) {
      setAgentErr(errMsg(err, '创建令牌失败。'));
    } finally {
      setCreatingToken(false);
    }
  };

  const handleToggleToken = async (id: string, enabled: boolean) => {
    setAgentErr(null);
    try {
      await api.updateAgentToken(id, { enabled: !enabled });
      await loadAll();
    } catch (err) {
      setAgentErr(errMsg(err, '切换令牌状态失败。'));
    }
  };

  const handlePairSync = async (id: string, name: string) => {
    if (!window.confirm(`允许「${name}」复制工作空间中的同步记录吗？具有写入权限的设备也能同步修改和删除。请仅授权自己保管的设备令牌。`)) return;
    setAgentErr(null);
    setAgentMsg(null);
    try {
      const result = await api.pairAgentTokenSync(id);
      setAgentMsg(result.message);
      await loadAll();
    } catch (err) {
      setAgentErr(errMsg(err, '设备配对失败。'));
    }
  };

  const handleRevokeToken = async (id: string, name: string) => {
    if (!window.confirm(`确认吊销「${name}」的访问令牌？吊销后该 Agent 将立即失去读写拾念的权限且无法恢复。`)) {
      return;
    }
    setAgentErr(null);
    try {
      await api.revokeAgentToken(id);
      setAgentMsg(`已吊销令牌「${name}」。`);
      await loadAll();
    } catch (err) {
      setAgentErr(errMsg(err, '吊销令牌失败。'));
    }
  };

  const handleDeleteToken = async (id: string) => {
    setAgentErr(null);
    try {
      await api.deleteAgentToken(id);
      await loadAll();
    } catch (err) {
      setAgentErr(errMsg(err, '移除记录失败。'));
    }
  };

  const sampleToken = freshSecret?.secretToken ?? 'shn_请替换为上方生成的Token';
  const mcpHttpUrl = overview?.endpoints.mcpHttpUrl ?? 'http://127.0.0.1:3000/mcp';
  const restBaseUrl = overview?.endpoints.restBaseUrl ?? 'http://127.0.0.1:3000/api/agent/v1';
  const openApiUrl = overview?.endpoints.openApiUrl ?? 'http://127.0.0.1:3000/api/agent/v1/openapi.json';

  const snippetText = useMemo(() => {
    if (snippetTab === 'mcp_http') {
      return JSON.stringify(
        {
          mcpServers: {
            shinian: {
              transport: 'streamable-http',
              url: mcpHttpUrl,
              headers: {
                Authorization: `Bearer ${sampleToken}`,
              },
            },
          },
        },
        null,
        2,
      );
    }
    if (snippetTab === 'mcp_stdio') {
      return JSON.stringify(
        {
          mcpServers: {
            shinian: {
              command: 'node',
              args: ['scripts/shinian-mcp-stdio.mjs'],
              env: {
                SHINIAN_MCP_URL: 'auto',
                SHINIAN_AGENT_TOKEN: sampleToken,
              },
            },
          },
        },
        null,
        2,
      );
    }
    return [
      `# OpenAPI 3.1 Schema 地址（可直接导入支持 OpenAPI/HTTP Tool 的 Agent）`,
      `# ${openApiUrl}`,
      ``,
      `# 1. 验证连通与令牌权限`,
      `curl -H "Authorization: Bearer ${sampleToken}" "${restBaseUrl}/whoami"`,
      ``,
      `# 2. 全文搜索文章与笔记`,
      `curl -H "Authorization: Bearer ${sampleToken}" "${restBaseUrl}/search?q=成长"`,
      ``,
      `# 3. 创建一篇新文章`,
      `curl -X POST "${restBaseUrl}/notes" \\`,
      `  -H "Authorization: Bearer ${sampleToken}" \\`,
      `  -H "Content-Type: application/json" \\`,
      `  -d '{"title":"来自 Agent 的记录","content":"今天完成了 MCP 外脑联调。"}'`,
    ].join('\n');
  }, [snippetTab, mcpHttpUrl, openApiUrl, restBaseUrl, sampleToken]);

  return (
    <section className={styles.section}>
      <div>
        <h1>联网搜索与外部工具接入</h1>
        <p className={styles.lead}>
          {resolveApiTransportMode() === 'standalone'
            ? '静态体验版不提供联网搜索或工具授权。请在桌面版或自托管服务中配置 MCP 或 OpenAPI 接入。'
            : '在这里管理联网搜索、网页读取和外部工具的权限。兼容工具可通过 MCP 或 OpenAPI 按授权访问记录。'}
          后续计划接入 Personal Agent，协助你跨应用跟进任务。
        </p>
      </div>

      {/* 卡片 1：L3 联网搜索与外部研究 */}
      <div className={styles.card}>
        <div className={styles.cardHead}>
          <h2>1. 实时联网搜索与外部研究（L3）</h2>
          {net && (
            <Pill kind={net.effectiveAllowed ? 'done' : net.offlineOnly ? 'fail' : 'idle'}>
              {net.effectiveAllowed ? 'L3 联网已开启' : net.offlineOnly ? '已强制离线（L1）' : 'L3 已关闭（仅 L1/L2）'}
            </Pill>
          )}
        </div>

        <div className={styles.toggleRow}>
          <div className={styles.toggleInfo}>
            <h3>允许实时联网搜索、网页正文抓取与外部研究</h3>
            <p>
              {netLoading
                ? '正在读取联网策略…'
                : net?.reason ?? '开启后即可在首页勾选「联网」进行实时搜索/读网页，同时彻底放行「外部探索」「GitHub 对比检索 / 重新检索」。'}
            </p>
          </div>
          <Button
            variant={net?.webAccessEnabled ? 'ghost' : 'primary'}
            disabled={netLoading || netSaving || Boolean(net?.offlineOnly)}
            onClick={() => void handleToggleWebAccess()}
            data-testid="settings-web-access-toggle"
          >
            {netSaving ? '保存中…' : net?.webAccessEnabled ? '关闭联网' : '开启联网'}
          </Button>
        </div>

        <div className={styles.fieldGrid}>
          <div className={styles.field}>
            <label htmlFor="shinian-custom-search-url">自定义搜索引擎地址（可选，留空即用内置免 Key 引擎）</label>
            <input
              id="shinian-custom-search-url"
              className={styles.input}
              placeholder="如 https://api.tavily.com/search 或自建 SearXNG /search"
              value={customUrl}
              onChange={(e) => setCustomUrl(e.target.value)}
            />
          </div>
          <div className={styles.field}>
            <label htmlFor="shinian-custom-search-key">
              自定义搜索 API Key（AES-256-GCM 加密保存{net?.hasCustomSearchKey ? ' · 已配置' : ''}）
            </label>
            <input
              id="shinian-custom-search-key"
              className={styles.input}
              type="password"
              placeholder={net?.hasCustomSearchKey ? '已保存，留空保持不变；输入新值则覆盖' : '仅 Tavily 等需要 Key 的服务填写'}
              value={customKey}
              onChange={(e) => setCustomKey(e.target.value)}
            />
          </div>
        </div>

        <div className={styles.actions}>
          <Button variant="ghost" disabled={netSaving} onClick={() => void handleSaveCustomSearch()}>
            保存搜索配置
          </Button>
          {net?.hasCustomSearchKey && (
            <Button variant="ghost" disabled={netSaving} onClick={() => void handleClearCustomKey()}>
              清除搜索 Key
            </Button>
          )}
        </div>

        <div className={styles.probeRow}>
          <input
            className={`${styles.input} ${styles.probeInput}`}
            value={probeQuery}
            onChange={(e) => setProbeQuery(e.target.value)}
            placeholder="输入任意关键词测试真实联网搜索…"
          />
          <Button
            variant="primary"
            disabled={probing}
            onClick={() => void handleProbeWeb()}
            data-testid="settings-web-test-btn"
          >
            {probing ? '联网检索中…' : '立即测试联网搜索'}
          </Button>
        </div>

        {netMsg && <p className={styles.noticeOk}>{netMsg}</p>}
        {netErr && <p className={styles.noticeErr}>{netErr}</p>}

        {probeRes && (
          <div className={`${styles.testBox} ${probeRes.ok ? styles.testOk : styles.testFail}`}>
            {probeRes.ok ? (
              <>
                <div>
                  <strong>联网正常</strong> · 引擎：<code>{probeRes.engine}</code> · 耗时 {probeRes.elapsedMs} ms · 命中{' '}
                  {probeRes.items?.length ?? 0} 条
                  {probeRes.note ? `（${probeRes.note}）` : ''}
                </div>
                {probeRes.items && probeRes.items.length > 0 && (
                  <ol className={styles.hitList}>
                    {probeRes.items.map((item, idx) => (
                      <li key={idx}>
                        <div>{item.title}</div>
                        <div className={styles.hitUrl}>{item.url}</div>
                      </li>
                    ))}
                  </ol>
                )}
              </>
            ) : (
              <div>联网测试失败：{probeRes.error}</div>
            )}
          </div>
        )}
      </div>

      {/* 卡片 2：Agent Token 权限管理 */}
      <div className={styles.card}>
        <div className={styles.cardHead}>
          <h2>2. 外部工具访问令牌（Bearer Token）</h2>
          <Pill kind="active">{overview?.tokens.filter((t) => t.enabled).length ?? 0} 个生效中</Pill>
        </div>

        <p className={styles.note}>
          为每个工具单独创建令牌，只勾选需要的权限。写入或删除会改变记录。此处的内容权限与设备同步授权分开管理。
        </p>

        <div className={styles.fieldGrid}>
          <div className={styles.field}>
            <label htmlFor="agent-token-name">Agent 名称</label>
            <input
              id="agent-token-name"
              className={styles.input}
              placeholder="例如：Grok Bot / 魔改 Hob / Muse"
              value={tokenName}
              onChange={(e) => setTokenName(e.target.value)}
            />
          </div>
          <div className={styles.field}>
            <label htmlFor="agent-token-note">备注（可选）</label>
            <input
              id="agent-token-note"
              className={styles.input}
              placeholder="例如：日常总结自动写入文章与今日清单"
              value={tokenNote}
              onChange={(e) => setTokenNote(e.target.value)}
            />
          </div>
        </div>

        <div className={styles.scopeGroup}>
          <label className={styles.scopeCheck}>
            <input type="checkbox" checked={scopeRead} onChange={(e) => setScopeRead(e.target.checked)} />
            <span>
              <strong>read</strong>（搜索、读取文章/日记/主题/今日实况）
            </span>
          </label>
          <label className={styles.scopeCheck}>
            <input
              type="checkbox"
              checked={scopeWrite}
              onChange={(e) => {
                setScopeWrite(e.target.checked);
                if (e.target.checked) setScopeRead(true);
              }}
            />
            <span>
              <strong>write</strong>（新建、修改、归档文章、写日记、排今日待办）
            </span>
          </label>
          <label className={styles.scopeCheck}>
            <input
              type="checkbox"
              checked={scopeDelete}
              onChange={(e) => {
                setScopeDelete(e.target.checked);
                if (e.target.checked) setScopeRead(true);
              }}
            />
            <span>
              <strong>delete</strong>（永久物理删除文章，仍需显式 confirm=true）
            </span>
          </label>
        </div>

        <div className={styles.actions}>
          <Button
            variant="primary"
            disabled={creatingToken}
            onClick={() => void handleCreateToken()}
            data-testid="agent-token-create-btn"
          >
            {creatingToken ? '生成中…' : '+ 生成新的 Agent Token'}
          </Button>
        </div>

        {agentMsg && <p className={styles.noticeOk}>{agentMsg}</p>}
        {agentErr && <p className={styles.noticeErr}>{agentErr}</p>}

        {freshSecret && (
          <div className={styles.secretBanner} data-testid="agent-token-secret-banner">
            <strong>请立即复制「{freshSecret.name}」的访问令牌（关闭后不再显示明文）：</strong>
            <div className={styles.secretCode}>{freshSecret.secretToken}</div>
            <div className={styles.actions}>
              <Button
                variant="primary"
                onClick={() => void handleCopy('fresh-secret', freshSecret.secretToken)}
              >
                {copiedKey === 'fresh-secret' ? '已复制 Token' : '复制明文 Token'}
              </Button>
              <Button variant="ghost" onClick={() => setFreshSecret(null)}>
                我已保存，收起明文
              </Button>
            </div>
          </div>
        )}

        <div className={styles.tokenList}>
          {(overview?.tokens ?? []).length === 0 ? (
            <p className={styles.note}>尚未创建访问令牌。需要连接外部工具时，可在上方选择权限并生成令牌。</p>
          ) : (
            (overview?.tokens ?? []).map((tok) => (
              <div key={tok.id} className={styles.tokenRow}>
                <div className={styles.tokenMeta}>
                  <div className={styles.tokenTitle}>
                    <span>{tok.name}</span>
                    <span className={styles.monoSmall}>{tok.tokenPrefix}</span>
                    <Pill kind={tok.revokedAt ? 'fail' : tok.enabled ? 'done' : 'idle'}>
                      {tok.revokedAt ? '已吊销' : tok.enabled ? '生效中' : '已暂停'}
                    </Pill>
                    {tok.scopes.map((s) => (
                      <Pill key={s} kind={s === 'delete' ? 'partial' : 'active'}>
                        {s}
                      </Pill>
                    ))}
                  </div>
                  <div className={styles.monoSmall}>
                    创建于 {formatTime(tok.createdAt)} · 最近调用：{formatTime(tok.lastUsedAt)}
                    {tok.note ? ` · ${tok.note}` : ''}
                  </div>
                </div>
                <div className={styles.actions}>
                  {!tok.revokedAt && (
                    <>
                      {tok.enabled && tok.scopes.includes('read') && !tok.scopes.includes('sync') && (
                        <Button variant="ghost" onClick={() => void handlePairSync(tok.id, tok.name)}>配对为同步设备</Button>
                      )}
                      <Button variant="ghost" onClick={() => void handleToggleToken(tok.id, tok.enabled)}>
                        {tok.enabled ? '暂停' : '启用'}
                      </Button>
                      <Button variant="ghost" onClick={() => void handleRevokeToken(tok.id, tok.name)}>
                        吊销
                      </Button>
                    </>
                  )}
                  {tok.revokedAt && (
                    <Button variant="ghost" onClick={() => void handleDeleteToken(tok.id)}>
                      移除记录
                    </Button>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      </div>

      {/* 卡片 3：内置 MCP Server 与 OpenAPI 接入配置 */}
      <div className={styles.card}>
        <div className={styles.cardHead}>
          <h2>3. 接入端点与一键配置模板（支持 MCP HTTP / Stdio / OpenAPI）</h2>
          <Pill kind="active">{overview ? overview.availableTools.length + ' 个可用工具' : '工具列表'}</Pill>
        </div>

        <div className={styles.endpointGrid}>
          <div className={styles.endpointRow}>
            <span className={styles.endpointLabel}>MCP Streamable HTTP</span>
            <code className={styles.endpointCode}>{mcpHttpUrl}</code>
            <Button variant="ghost" onClick={() => void handleCopy('ep-mcp', mcpHttpUrl)}>
              {copiedKey === 'ep-mcp' ? '已复制' : '复制'}
            </Button>
          </div>
          <div className={styles.endpointRow}>
            <span className={styles.endpointLabel}>REST Agent API</span>
            <code className={styles.endpointCode}>{restBaseUrl}</code>
            <Button variant="ghost" onClick={() => void handleCopy('ep-rest', restBaseUrl)}>
              {copiedKey === 'ep-rest' ? '已复制' : '复制'}
            </Button>
          </div>
          <div className={styles.endpointRow}>
            <span className={styles.endpointLabel}>OpenAPI 3.1 Schema</span>
            <code className={styles.endpointCode}>{openApiUrl}</code>
            <Button variant="ghost" onClick={() => void handleCopy('ep-oa', openApiUrl)}>
              {copiedKey === 'ep-oa' ? '已复制' : '复制'}
            </Button>
          </div>
        </div>

        <p className={styles.note}>
          提示：本地桌面版端口在每次重启时动态分配，适合本机即时测试；若要让手机/云端的 Grok Bot、Hob 或 Muse 7×24 稳定访问，请使用仓库根目录的{' '}
          <code>docker-compose.yml</code> 一键部署到云服务器（固定域名 + HTTPS）。
        </p>

        <div className={styles.tabs}>
          <button
            type="button"
            className={`${styles.tabBtn} ${snippetTab === 'mcp_http' ? styles.tabBtnActive : ''}`}
            onClick={() => setSnippetTab('mcp_http')}
          >
            MCP Streamable HTTP（推荐）
          </button>
          <button
            type="button"
            className={`${styles.tabBtn} ${snippetTab === 'mcp_stdio' ? styles.tabBtnActive : ''}`}
            onClick={() => setSnippetTab('mcp_stdio')}
          >
            MCP Stdio 本地桥接
          </button>
          <button
            type="button"
            className={`${styles.tabBtn} ${snippetTab === 'rest_openapi' ? styles.tabBtnActive : ''}`}
            onClick={() => setSnippetTab('rest_openapi')}
          >
            OpenAPI / HTTP Tool
          </button>
        </div>

        <pre className={styles.codeBlock}>{snippetText}</pre>
        <div className={styles.actions}>
          <Button variant="ghost" onClick={() => void handleCopy('snippet', snippetText)}>
            {copiedKey === 'snippet' ? '已复制配置代码' : '一键复制当前配置'}
          </Button>
        </div>
      </div>

      {/* 卡片 4：Agent 操作审计日志 */}
      <div className={styles.card}>
        <div className={styles.cardHead}>
          <h2>4. 外部 Agent 操作审计记录</h2>
          <Button variant="ghost" onClick={() => void loadAll()}>
            刷新记录
          </Button>
        </div>

        {auditLogs.length === 0 ? (
          <p className={styles.note}>暂无外部 Agent 调用记录。Agent 接入后，所有读、写、改、删动作都会实时显示在这里。</p>
        ) : (
          <div className={styles.auditList}>
            {auditLogs.map((log) => (
              <div key={log.id} className={styles.auditRow}>
                <span className={styles.monoSmall}>{formatTime(log.createdAt)}</span>
                <span>{log.tokenName ?? '未知令牌'}</span>
                <span className={styles.monoSmall}>
                  [{log.transport === 'mcp_http' ? 'MCP' : 'REST'}] {log.action}
                </span>
                <span>
                  <Pill kind={log.status === 'ok' ? 'done' : 'fail'}>{log.status}</Pill>{' '}
                  {log.summary ?? log.targetRef ?? ''}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
