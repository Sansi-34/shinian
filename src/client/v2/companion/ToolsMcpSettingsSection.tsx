// 拾念 · 辅助设置：受控工具清单与外部 MCP 连接管理（对接 TASK-008C 真实接口）
// 收纳于 /settings/ai 页面中，不占据日常主界面空间；零模拟数据。
import { useCallback, useEffect, useState } from 'react';
import api, { ApiError } from '../../api';
import type {
  McpServerItem,
  RegisteredToolItem,
  ToolExecutionAuditItem,
} from '../../types';
import { formatTime } from '../../types';
import { useMcpToolsEnabled } from '../preferences';
import { toolHumanLabel } from './CompanionToolStatus';

function errMsg(e: unknown, fallback: string): string {
  if (e instanceof ApiError) {
    const code = String(e.body?.error ?? '');
    if (code === 'mcp_server_name_taken') return '已存在同名的 MCP 服务，请换一个名称。';
    if (code === 'invalid_endpoint') return '请填写合法的 http:// 或 https:// 服务端地址。';
    if (code === 'local_url_forbidden' || code === 'ssrf_blocked') {
      return '当前实例默认禁止连接内网或本机 MCP 地址（需服务端开启 SHINIAN_MCP_ALLOW_LOCAL=1）。';
    }
    if (code === 'mcp_execution_disabled') {
      return '当前服务端默认禁止执行第三方 MCP 工具。';
    }
    return e.body?.message || `${fallback}（${code || e.status}）`;
  }
  return fallback;
}

function auditStatusLabel(permissionStatus: string, executionStatus: string, errorCode?: string | null): string {
  if (errorCode === 'mcp_execution_disabled' || permissionStatus === 'mcp_execution_disabled') {
    return '当前禁止执行（服务端关闭外部 MCP 执行）';
  }
  if (errorCode === 'mcp_external_write_unverified') {
    return '当前禁止执行（外部写操作闸门未开启）';
  }
  if (errorCode === 'mcp_schema_unsupported') {
    return '已拦截（工具参数 Schema 含不支持约束）';
  }
  if (errorCode === 'mcp_schema_missing') {
    return '已拦截（工具未声明参数 Schema）';
  }
  if (errorCode === 'tool_invalid_arguments' || errorCode === 'tool_arguments_too_large') {
    return '已拦截（参数未通过 Schema/体积校验）';
  }
  if (errorCode === 'data_scope_denied') {
    return '已拦截（超出当前授权主题范围）';
  }
  if (errorCode === 'memory_access_denied') {
    return '已拦截（长期记忆未授权）';
  }
  if (errorCode === 'tool_not_authorized' || permissionStatus === 'denied') {
    return '已拦截（未获本轮执行授权）';
  }
  return `${permissionStatus} / ${executionStatus}`;
}

export default function ToolsMcpSettingsSection() {
  const [mcpEnabledInChat, setMcpEnabledInChat] = useMcpToolsEnabled();
  const [allTools, setAllTools] = useState<RegisteredToolItem[]>([]);
  const [internalTools, setInternalTools] = useState<RegisteredToolItem[]>([]);
  const [mcpAllowLocal, setMcpAllowLocal] = useState(false);
  const [mcpExecutionEnabled, setMcpExecutionEnabled] = useState(false);
  const [mcpWriteExecutionEnabled, setMcpWriteExecutionEnabled] = useState(false);
  const [servers, setServers] = useState<McpServerItem[]>([]);
  const [executions, setExecutions] = useState<ToolExecutionAuditItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [showInternal, setShowInternal] = useState(false);
  const [showAudit, setShowAudit] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newEndpoint, setNewEndpoint] = useState('');
  const [newToken, setNewToken] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [toolsRes, srvRes, execRes] = await Promise.all([
        api.listTools(),
        api.listMcpServers(),
        api.listToolExecutions({ limit: 8 }).catch(() => ({ items: [] as ToolExecutionAuditItem[] })),
      ]);
      setAllTools(toolsRes.tools ?? []);
      setInternalTools(toolsRes.internalCatalog ?? []);
      setMcpAllowLocal(Boolean(toolsRes.mcpAllowLocal));
      setMcpExecutionEnabled(Boolean(toolsRes.mcpExecutionEnabled));
      setMcpWriteExecutionEnabled(Boolean(toolsRes.mcpWriteExecutionEnabled));
      setServers(srvRes.servers ?? []);
      setExecutions(execRes.items ?? []);
    } catch (e) {
      setError(errMsg(e, '读取工具与 MCP 配置失败'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleAddServer(e: React.FormEvent) {
    e.preventDefault();
    if (!newName.trim() || !newEndpoint.trim() || busyId) return;
    setBusyId('create');
    setError(null);
    setNotice(null);
    try {
      await api.createMcpServer({
        name: newName.trim(),
        endpoint: newEndpoint.trim(),
        token: newToken.trim() || undefined,
        enabled: true,
      });
      setNewName('');
      setNewEndpoint('');
      setNewToken('');
      setAddOpen(false);
      setNotice(
        mcpExecutionEnabled
          ? '外部 MCP 服务已配置，可点击「测试并发现工具」拉取工具清单。'
          : '外部 MCP 服务已配置。你可以测试连接并发现工具，但当前服务端默认禁止执行第三方 MCP 工具。'
      );
      await load();
    } catch (err) {
      setError(errMsg(err, '添加 MCP 服务失败'));
    } finally {
      setBusyId(null);
    }
  }

  async function handleTestServer(srv: McpServerItem) {
    setBusyId(srv.id);
    setError(null);
    setNotice(null);
    try {
      const res = await api.testMcpServer(srv.id);
      if (!mcpExecutionEnabled) {
        setNotice(
          `已连接「${srv.name}」，已发现 ${res.tools.length} 个工具。注意：连接与发现成功不代表允许执行，当前服务端禁止执行第三方 MCP 工具。`
        );
      } else if (!mcpWriteExecutionEnabled) {
        setNotice(
          `已连接「${srv.name}」，已发现 ${res.tools.length} 个工具（服务端未开启外部写操作放行，未核验工具当前仍禁止执行）。`
        );
      } else {
        setNotice(`已连接「${srv.name}」，已发现 ${res.tools.length} 个工具，请核对下方各工具的执行授权状态。`);
      }
      await load();
    } catch (err) {
      setError(errMsg(err, `连接「${srv.name}」失败`));
      await load();
    } finally {
      setBusyId(null);
    }
  }

  async function handleToggleServer(srv: McpServerItem) {
    setBusyId(srv.id);
    setError(null);
    try {
      await api.updateMcpServer(srv.id, { enabled: !srv.enabled });
      await load();
    } catch (err) {
      setError(errMsg(err, '切换服务状态失败'));
    } finally {
      setBusyId(null);
    }
  }

  async function handleDeleteServer(srv: McpServerItem) {
    setBusyId(srv.id);
    setError(null);
    try {
      await api.deleteMcpServer(srv.id);
      setNotice(`已移除外部服务「${srv.name}」。`);
      await load();
    } catch (err) {
      setError(errMsg(err, '移除服务失败'));
    } finally {
      setBusyId(null);
    }
  }

  async function handleToggleSingleTool(serverId: string, toolName: string, nextEnabled: boolean) {
    setBusyId(`${serverId}:${toolName}`);
    setError(null);
    try {
      await api.toggleMcpServerTool(serverId, toolName, nextEnabled);
      await load();
    } catch (err) {
      setError(errMsg(err, '更新工具启用状态失败'));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="section info-section" data-testid="settings-tools-mcp-section">
      <div className="section-head">
        <h3>工具能力与外部连接（MCP）</h3>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn small"
            onClick={() => setShowInternal((v) => !v)}
            data-testid="settings-toggle-internal-tools"
          >
            {showInternal ? '收起内置能力' : `查看内置能力 (${internalTools.length})`}
          </button>
          <button
            type="button"
            className="btn small"
            onClick={() => setAddOpen((v) => !v)}
            data-testid="settings-add-mcp-btn"
          >
            {addOpen ? '取消添加' : '+ 添加外部 MCP'}
          </button>
        </div>
      </div>

      <p className="info-text">
        AI 伙伴在需要查询记录、主题或可用时间时，会在受控范围内使用内置只读工具。所有正式业务修改（计划、日程、记忆、知识关联）均不开放给模型直接写入，必须经过你的明确确认。使用第三方外部 MCP 工具时，相关查询参数可能会发送给该外部服务端点。
      </p>

      {/* 服务端真实外部 MCP 执行总闸门状态（严禁将连接成功伪装成执行授权） */}
      <div
        style={{
          marginTop: 10,
          marginBottom: 10,
          padding: '9px 12px',
          borderRadius: 8,
          border: '1px solid var(--line)',
          background: 'var(--sunk)',
          fontSize: 12.5,
          lineHeight: 1.55,
        }}
        data-testid="settings-mcp-execution-policy"
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 4 }}>
          <strong>外部 MCP 部署闸门与执行权限：</strong>
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              padding: '1px 8px',
              borderRadius: 999,
              fontSize: 11.5,
              fontWeight: 600,
              border: '1px solid var(--line)',
              background: mcpExecutionEnabled && mcpWriteExecutionEnabled ? 'var(--accent-soft)' : 'var(--raise)',
              color: mcpExecutionEnabled && mcpWriteExecutionEnabled ? 'var(--accent)' : 'var(--ink-2)',
            }}
            data-testid="settings-mcp-policy-badge"
          >
            {!mcpExecutionEnabled
              ? '当前禁止执行（双闸门均关闭）'
              : mcpWriteExecutionEnabled
                ? '部署允许执行（仍需本轮授权）'
                : '当前禁止执行（仅开执行闸门，写操作闸门关闭）'}
          </span>
          <span className="muted" style={{ fontSize: 11.5, color: 'var(--ink-2)' }} data-testid="settings-mcp-gates-detail">
            执行总闸门：{mcpExecutionEnabled ? '开启' : '关闭'} · 写操作闸门：
            {mcpWriteExecutionEnabled ? '开启' : '关闭'}
          </span>
        </div>
        <span style={{ color: 'var(--ink-2)' }}>
          {!mcpExecutionEnabled
            ? '服务端默认关闭第三方 MCP 工具执行（SHINIAN_ALLOW_MCP_EXECUTION 与 SHINIAN_ALLOW_MCP_WRITE_EXECUTION 均未开启）。你仍可配置、测试连接并发现工具，但所有外部调用均会被执行器拒绝；「已连接 / 已发现工具」绝不代表「允许执行」。'
            : !mcpWriteExecutionEnabled
              ? '服务端仅开启了 SHINIAN_ALLOW_MCP_EXECUTION=1，但未开启 SHINIAN_ALLOW_MCP_WRITE_EXECUTION=1；外部工具自述只读不可核验，部署级执行资格（executable）仍为禁止，所有外部调用均被拒绝。'
              : '服务端两道部署闸门均已开启。部署允许执行仍不等于自动放行，仅在下方勾选对话授权、服务已连接且本轮服务端签发授权包含该工具并通过参数 Schema 校验时才允许执行。'}
        </span>
      </div>

      <label
        className="checkbox-row"
        style={{
          marginTop: 6,
          marginBottom: 8,
          opacity: mcpExecutionEnabled && mcpWriteExecutionEnabled ? 1 : 0.65,
        }}
      >
        <input
          type="checkbox"
          checked={mcpExecutionEnabled && mcpWriteExecutionEnabled ? mcpEnabledInChat : false}
          disabled={!mcpExecutionEnabled || !mcpWriteExecutionEnabled}
          onChange={(e) => setMcpEnabledInChat(e.target.checked)}
          data-testid="settings-mcp-chat-toggle"
        />
        <span>
          {mcpExecutionEnabled && mcpWriteExecutionEnabled
            ? '允许对话在需要时调用下方已授权执行的外部 MCP 工具（默认关闭，需主动开启）'
            : '允许对话调用外部 MCP 工具（当前服务端禁止执行，此项已锁定不可开启）'}
        </span>
      </label>

      {!mcpAllowLocal && (
        <p className="hint" style={{ marginTop: 6, lineHeight: 1.6 }}>
          网络边界：当前服务端默认拦截本机/内网 MCP 地址；如需连接本地 MCP 服务，请在启动环境变量中显式设置{' '}
          <code
            style={{
              whiteSpace: 'nowrap',
              padding: '1px 6px',
              borderRadius: 4,
              border: '1px solid var(--line)',
              background: 'var(--sunk)',
              color: 'var(--ink)',
            }}
          >
            SHINIAN_MCP_ALLOW_LOCAL=1
          </code>
          。
        </p>
      )}

      {notice && (
        <p className="ok-msg" role="status" style={{ marginTop: 8 }}>
          {notice}
        </p>
      )}
      {error && (
        <p className="error-msg" role="alert" style={{ marginTop: 8 }}>
          {error}
        </p>
      )}

      {addOpen && (
        <form
          onSubmit={handleAddServer}
          style={{
            marginTop: 12,
            padding: 12,
            borderRadius: 8,
            border: '1px solid var(--line)',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
          data-testid="settings-mcp-form"
        >
          <div className="field">
            <label>服务名称</label>
            <input
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="例如：文献检索服务"
              maxLength={100}
              required
            />
          </div>
          <div className="field">
            <label>HTTP Endpoint 地址</label>
            <input
              type="url"
              value={newEndpoint}
              onChange={(e) => setNewEndpoint(e.target.value)}
              placeholder="https://example.com/mcp"
              maxLength={2000}
              required
            />
          </div>
          <div className="field">
            <label>访问凭据 Token（可选，AES-256-GCM 加密存储）</label>
            <input
              type="password"
              value={newToken}
              onChange={(e) => setNewToken(e.target.value)}
              placeholder="Bearer Token（如无需鉴权可留空）"
            />
          </div>
          <div className="row-actions">
            <button type="submit" className="btn primary" disabled={busyId === 'create'}>
              {busyId === 'create' ? '保存中…' : '保存外部连接'}
            </button>
          </div>
        </form>
      )}

      {!loading && servers.length > 0 && (
        <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
          {servers.map((srv) => {
            const disabledSet = new Set(srv.disabledTools ?? []);
            const serverRegTools = allTools.filter((item) => item.source === 'mcp' && item.serverId === srv.id);
            const regByName = new Map<string, RegisteredToolItem>(
              serverRegTools.map((item) => [item.name, item])
            );
            const isToolEligible = (item: RegisteredToolItem) =>
              item.executable === true &&
              item.executionEligible !== false &&
              item.executionGateOpen !== false &&
              item.writeGateOpen !== false &&
              item.schemaStatus !== 'missing' &&
              item.schemaStatus !== 'unsupported' &&
              mcpExecutionEnabled &&
              mcpWriteExecutionEnabled;
            const executableByName = new Map<string, boolean>(
              serverRegTools.map((item) => [item.name, isToolEligible(item)])
            );
            const executableCount = serverRegTools.filter(isToolEligible).length;
            const missingSchemaCount = serverRegTools.filter((i) => i.schemaStatus === 'missing').length;
            const unsupportedSchemaCount = serverRegTools.filter((i) => i.schemaStatus === 'unsupported').length;
            const isConnected = srv.status === 'connected';
            const canExecuteServer =
              mcpExecutionEnabled &&
              mcpWriteExecutionEnabled &&
              srv.enabled &&
              isConnected &&
              executableCount > 0;
            const execDenyReason = !mcpExecutionEnabled
              ? '服务端默认禁止执行'
              : !mcpWriteExecutionEnabled
                ? '外部写操作边界未放行'
                : !srv.enabled
                  ? '服务已停用'
                  : !isConnected
                    ? '尚未连接'
                    : srv.tools.length === 0
                      ? '尚未发现工具'
                      : missingSchemaCount > 0 || unsupportedSchemaCount > 0
                        ? `Schema 缺失/不支持（缺 ${missingSchemaCount} · 不支持 ${unsupportedSchemaCount}）`
                        : '已发现工具均未允许执行';

            const pillStyle = (highlight = false, dashed = false): React.CSSProperties => ({
              display: 'inline-flex',
              alignItems: 'center',
              padding: '1px 7px',
              borderRadius: 999,
              fontSize: 11,
              border: `1px ${dashed ? 'dashed' : 'solid'} var(--line)`,
              background: highlight ? 'var(--accent-soft)' : 'var(--sunk)',
              color: highlight ? 'var(--accent)' : 'var(--ink-2)',
            });

            return (
              <div
                key={srv.id}
                style={{
                  padding: '10px 12px',
                  borderRadius: 8,
                  border: '1px solid var(--line)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                }}
                data-testid={`mcp-server-item-${srv.id}`}
              >
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 8,
                    flexWrap: 'wrap',
                  }}
                >
                  <div>
                    <strong>{srv.name}</strong>{' '}
                    <span className="muted" style={{ fontSize: 12 }}>
                      · {srv.endpoint}
                    </span>
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="btn small"
                      disabled={busyId === srv.id}
                      onClick={() => void handleTestServer(srv)}
                      data-testid={`mcp-server-test-${srv.id}`}
                    >
                      {busyId === srv.id ? '连接中…' : '测试并发现工具'}
                    </button>
                    <button
                      type="button"
                      className="btn small"
                      disabled={busyId === srv.id}
                      onClick={() => void handleToggleServer(srv)}
                    >
                      {srv.enabled ? '停用' : '启用'}
                    </button>
                    <button
                      type="button"
                      className="btn small danger-outline"
                      disabled={busyId === srv.id}
                      onClick={() => void handleDeleteServer(srv)}
                    >
                      移除
                    </button>
                  </div>
                </div>

                {/* 明确区分 5 种状态：已配置 / 已连接 / 已发现工具 / 允许执行 / 当前禁止执行 */}
                <div
                  style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}
                  data-testid="mcp-server-status-badges"
                >
                  <span style={pillStyle(false, false)} data-testid="mcp-badge-configured">
                    已配置{srv.enabled ? '' : '（已停用）'}
                  </span>
                  <span style={pillStyle(isConnected, !isConnected)} data-testid="mcp-badge-connection">
                    {isConnected ? '已连接' : srv.status === 'error' ? '连接异常' : '未连接'}
                  </span>
                  <span style={pillStyle(false, srv.tools.length === 0)} data-testid="mcp-badge-discovered">
                    {srv.tools.length > 0 ? `已发现工具 (${srv.tools.length})` : '尚未发现工具'}
                  </span>
                  <span
                    style={pillStyle(canExecuteServer, !canExecuteServer)}
                    data-testid="mcp-badge-execution"
                  >
                    {canExecuteServer
                      ? `允许执行 (${executableCount} 个工具)`
                      : `当前禁止执行（${execDenyReason}）`}
                  </span>
                </div>

                {srv.lastError && (
                  <p className="error-msg" style={{ margin: 0, fontSize: 12 }}>
                    最近错误：{srv.lastError}
                  </p>
                )}
                {srv.tools.length > 0 && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 4 }}>
                    {srv.tools.map((t) => {
                      const isToolOn = !disabledSet.has(t.name);
                      const reg = regByName.get(t.name);
                      const toolExecutable = executableByName.get(t.name) === true;
                      const schemaStatus =
                        reg?.schemaStatus ?? (t.schemaMissing ? 'missing' : undefined);
                      const schemaReason = reg?.schemaReason ?? null;
                      const statusDetail = !isToolOn
                        ? '已停用 · 当前禁止执行'
                        : schemaStatus === 'missing'
                          ? reg?.schemaLegacy
                            ? 'Schema 缺失（旧发现记录需重测）· 当前禁止执行'
                            : 'Schema 缺失 · 当前禁止执行'
                          : schemaStatus === 'unsupported'
                            ? 'Schema 不支持 · 当前禁止执行'
                            : !mcpExecutionEnabled || !mcpWriteExecutionEnabled
                              ? '部署禁止执行（当前禁止执行）'
                              : toolExecutable
                                ? '部署允许执行（需本轮授权）'
                                : '当前禁止执行';
                      const tooltip = [t.description, schemaReason].filter(Boolean).join(' ｜ ');
                      return (
                        <label
                          key={t.name}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 5,
                            fontSize: 12,
                            padding: '2px 8px',
                            borderRadius: 6,
                            border: `1px ${schemaStatus === 'missing' || schemaStatus === 'unsupported' ? 'dashed' : 'solid'} var(--line)`,
                          }}
                          title={tooltip}
                          data-testid={`mcp-tool-item-${t.name}`}
                          data-schema-status={schemaStatus ?? 'unknown'}
                          data-executable={toolExecutable ? 'true' : 'false'}
                        >
                          <input
                            type="checkbox"
                            checked={isToolOn}
                            disabled={busyId === `${srv.id}:${t.name}`}
                            onChange={(e) =>
                              void handleToggleSingleTool(srv.id, t.name, e.target.checked)
                            }
                          />
                          <span>{t.name}</span>
                          <span className="muted" style={{ fontSize: 11 }}>
                            · {statusDetail}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {showInternal && (
        <div
          style={{
            marginTop: 12,
            padding: '10px 12px',
            borderRadius: 8,
            border: '1px solid var(--line)',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
          data-testid="settings-internal-tools-list"
        >
          <strong style={{ fontSize: 12.5 }}>内置受控能力（服务端固定权限边界）</strong>
          {internalTools.map((tool) => (
            <div
              key={tool.id}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                gap: 8,
                fontSize: 12.5,
                padding: '3px 0',
                borderTop: '1px solid var(--line-subtle)',
              }}
            >
              <span>
                <strong>{toolHumanLabel(tool.id)}</strong> ·{' '}
                <span className="muted">{tool.description}</span>
              </span>
              <span className="muted" style={{ whiteSpace: 'nowrap' }}>
                {tool.readOnly ? '只读' : '仅提草案'}
              </span>
            </div>
          ))}
        </div>
      )}

      {executions.length > 0 && (
        <div style={{ marginTop: 10 }}>
          <button
            type="button"
            className="btn small"
            onClick={() => setShowAudit((v) => !v)}
          >
            {showAudit ? '收起最近调用记录' : `查看最近能力调用记录 (${executions.length})`}
          </button>
          {showAudit && (
            <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
              {executions.map((ex) => (
                <div
                  key={ex.id}
                  style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}
                >
                  <span>
                    {toolHumanLabel(ex.toolId)} ·{' '}
                    {auditStatusLabel(ex.permissionStatus, ex.executionStatus, ex.errorCode)}
                  </span>
                  <span className="muted">{formatTime(ex.createdAt)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
