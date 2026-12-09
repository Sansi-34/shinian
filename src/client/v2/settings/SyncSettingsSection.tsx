import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api, { ApiError } from '../../api';
import type { SyncRemoteConfigView, SyncRunSummary, SyncTestResult } from '../../types';
import Button from '../ui/Button';
import Pill from '../ui/Pill';
import styles from './AgentMcpSection.module.css';

function fmtTime(ms: number | null): string {
  if (!ms) return '尚未同步';
  try {
    return new Date(ms).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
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

export default function SyncSettingsSection() {
  const [view, setView] = useState<SyncRemoteConfigView | null>(null);
  const [loading, setLoading] = useState(true);
  const [serverUrl, setServerUrl] = useState('');
  const [token, setToken] = useState('');
  const [deviceName, setDeviceName] = useState('');
  const [allowLocal, setAllowLocal] = useState(false);
  const [intervalSec, setIntervalSec] = useState(30);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [testRes, setTestRes] = useState<SyncTestResult | null>(null);
  const [runRes, setRunRes] = useState<SyncRunSummary | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await api.getSyncSettings();
      setView(data);
      setServerUrl(data.serverUrl ?? '');
      setDeviceName(data.deviceName);
      setAllowLocal(data.allowLocal);
      setIntervalSec(data.autoSyncIntervalSec);
    } catch (e) {
      setErr(errMsg(e, '加载同步配置失败。'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleSave = async (override?: { enabled?: boolean; resetCursors?: boolean; clearToken?: boolean }) => {
    setSaving(true);
    setMsg(null);
    setErr(null);
    try {
      const updated = await api.updateSyncSettings({
        serverUrl: serverUrl.trim() || null,
        ...(token.trim() ? { token: token.trim() } : {}),
        ...(override?.clearToken ? { clearToken: true } : {}),
        allowLocal,
        deviceName: deviceName.trim() || undefined,
        autoSyncIntervalSec: intervalSec,
        ...(override?.enabled !== undefined ? { enabled: override.enabled } : {}),
        ...(override?.resetCursors ? { resetCursors: true } : {}),
      });
      setView(updated);
      setToken('');
      setMsg(
        override?.resetCursors
          ? '已重置游标，下一次同步将重新对齐全量基线。'
          : override?.enabled === true
            ? '已保存并开启后台自动双向同步。'
            : override?.enabled === false
              ? '已暂停后台自动同步（仍可随时手动点击「立即双向同步」）。'
              : '云端同步配置已保存。',
      );
    } catch (e) {
      setErr(errMsg(e, '保存同步配置失败。'));
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setTestRes(null);
    setErr(null);
    try {
      // 如果用户刚填了新地址或新 Token 还没点保存，先顺手保存再测
      if (token.trim() || (serverUrl.trim() && serverUrl.trim() !== (view?.serverUrl ?? ''))) {
        const updated = await api.updateSyncSettings({
          serverUrl: serverUrl.trim() || null,
          ...(token.trim() ? { token: token.trim() } : {}),
          allowLocal,
          deviceName: deviceName.trim() || undefined,
          autoSyncIntervalSec: intervalSec,
        });
        setView(updated);
        setToken('');
      }
      const res = await api.testSyncConnection();
      setTestRes(res);
    } catch (e) {
      setTestRes({ ok: false, elapsedMs: 0, error: errMsg(e, '测试连接失败。') });
    } finally {
      setTesting(false);
    }
  };

  const handleSyncNow = async () => {
    setSyncing(true);
    setRunRes(null);
    setMsg(null);
    setErr(null);
    try {
      const { summary, status } = await api.runSyncNow();
      setRunRes(summary);
      setView(status);
      if (summary.ok) setMsg(summary.message);
      else setErr(summary.message);
    } catch (e) {
      setErr(errMsg(e, '执行双向同步失败。'));
    } finally {
      setSyncing(false);
    }
  };

  const handleResolveConflict = async (id: string) => {
    setErr(null);
    try {
      const res = await api.resolveSyncConflict(id);
      setView(res.status);
    } catch (e) {
      setErr(errMsg(e, '标记冲突解决失败。'));
    }
  };

  const statusPillKind = !view
    ? 'idle'
    : view.lastSyncStatus === 'ok'
      ? 'done'
      : view.lastSyncStatus === 'conflict'
        ? 'partial'
        : view.lastSyncStatus === 'error'
          ? 'fail'
          : 'idle';

  return (
    <section className={styles.section}>
      <div>
        <h1>多端联网同步（Sync Engine v1）</h1>
        <p className={styles.lead}>
          通过自托管拾念云端服务器（Docker），让你的 Windows/macOS 桌面端、iPhone/安卓 PWA、微信小程序与 Personal Agent（Hob / Grok Bot / Muse）共享同一套个人成长外脑。
          仅同步 8 类核心个人知识（文章、经验、主题、实践待办、日程、日记、长期记忆），绝不同步 API Key 与账号会话；双端并发编辑自动另存冲突副本，零字丢失。
        </p>
      </div>

      {/* 卡片 1：云端服务器绑定与控制 */}
      <div className={styles.card}>
        <div className={styles.cardHead}>
          <h2>1. 云端同步服务器配置</h2>
          {view && (
            <Pill kind={view.enabled ? 'done' : 'idle'}>
              {view.enabled ? `自动同步已开启（每 ${view.autoSyncIntervalSec} 秒）` : '自动同步未开启'}
            </Pill>
          )}
        </div>

        <div className={styles.fieldGrid}>
          <div className={styles.field}>
            <label htmlFor="sync-server-url">云端拾念服务器地址</label>
            <input
              id="sync-server-url"
              className={styles.input}
              placeholder="如 https://shinian.yourdomain.com 或 http://192.168.1.10:3000"
              value={serverUrl}
              onChange={(e) => setServerUrl(e.target.value)}
            />
          </div>
          <div className={styles.field}>
            <label htmlFor="sync-token">
              云端签发的 Agent Token（需含 read + write，AES-256-GCM 加密存库{view?.hasToken ? ' · 已配置' : ''}）
            </label>
            <input
              id="sync-token"
              className={styles.input}
              type="password"
              placeholder={view?.hasToken ? '已保存，留空保持不变；输入新 shn_... 则替换' : '粘贴云端拾念「联网与 Agent 接入」生成的 shn_...'}
              value={token}
              onChange={(e) => setToken(e.target.value)}
            />
          </div>
          <div className={styles.field}>
            <label htmlFor="sync-device-name">本机设备名称</label>
            <input
              id="sync-device-name"
              className={styles.input}
              value={deviceName}
              onChange={(e) => setDeviceName(e.target.value)}
            />
          </div>
          <div className={styles.field}>
            <label htmlFor="sync-interval">后台自动同步间隔（秒，10~3600）</label>
            <input
              id="sync-interval"
              className={styles.input}
              type="number"
              min={10}
              max={3600}
              value={intervalSec}
              onChange={(e) => setIntervalSec(Math.max(10, Math.min(3600, Number(e.target.value) || 30)))}
            />
          </div>
        </div>

        <label className={styles.scopeCheck}>
          <input type="checkbox" checked={allowLocal} onChange={(e) => setAllowLocal(e.target.checked)} />
          <span>允许连接本机 / 局域网 / NAS 内网地址（如 `http://127.0.0.1:3000`、`http://192.168.x.x:3000`）</span>
        </label>

        <div className={styles.actions}>
          <Button variant="primary" disabled={saving || syncing} onClick={() => void handleSave()}>
            {saving ? '保存中…' : '保存配置'}
          </Button>
          <Button variant="ghost" disabled={testing || saving} onClick={() => void handleTest()} data-testid="sync-test-btn">
            {testing ? '检测中…' : '测试云端连接'}
          </Button>
          <Button
            variant="primary"
            disabled={syncing || loading || !view?.serverUrl || !view?.hasToken}
            onClick={() => void handleSyncNow()}
            data-testid="sync-now-btn"
          >
            {syncing ? '双向同步中…' : '立即双向同步'}
          </Button>
          <Button
            variant="ghost"
            disabled={saving || loading || !view?.serverUrl || !view?.hasToken}
            onClick={() => void handleSave({ enabled: !view?.enabled })}
          >
            {view?.enabled ? '暂停自动同步' : '开启自动同步'}
          </Button>
        </div>

        {msg && <p className={styles.noticeOk}>{msg}</p>}
        {err && <p className={styles.noticeErr}>{err}</p>}

        {testRes && (
          <div className={`${styles.testBox} ${testRes.ok ? styles.testOk : styles.testFail}`}>
            {testRes.ok ? (
              <div>
                <strong>云端连接成功</strong> · 协议 <code>{testRes.protocolVersion}</code> · 耗时 {testRes.elapsedMs} ms ·
                云端游标 <code>#{testRes.latestSeq}</code>（文章 {testRes.counts?.capture ?? 0} / 主题 {testRes.counts?.topic ?? 0} /
                日记 {testRes.counts?.diary ?? 0} / 待办 {testRes.counts?.attempt ?? 0}）
              </div>
            ) : (
              <div>连接失败：{testRes.error}</div>
            )}
          </div>
        )}

        {runRes && (
          <div className={`${styles.testBox} ${runRes.ok ? styles.testOk : styles.testFail}`}>
            <strong>{runRes.ok ? '同步已完成' : '同步失败'}</strong>（{runRes.elapsedMs} ms）：{runRes.message}
          </div>
        )}
      </div>

      {/* 卡片 2：游标与状态监控 */}
      <div className={styles.card}>
        <div className={styles.cardHead}>
          <h2>2. 同步游标与运行状态</h2>
          {view && <Pill kind={statusPillKind}>{view.lastSyncStatus}</Pill>}
        </div>

        {view ? (
          <div className={styles.endpointGrid}>
            <div className={styles.endpointRow}>
              <span className={styles.endpointLabel}>本机设备 ID</span>
              <code className={styles.endpointCode}>{view.deviceId}</code>
            </div>
            <div className={styles.endpointRow}>
              <span className={styles.endpointLabel}>拉取 / 推送游标</span>
              <span className={styles.monoSmall}>
                已拉取远端 #{view.lastPulledSeq} · 已推送本机 #{view.lastPushedSeq} / 本机最新 #{view.localLatestSeq} ·
                待推送实体约 {view.pendingPushCount} 项
              </span>
            </div>
            <div className={styles.endpointRow}>
              <span className={styles.endpointLabel}>最近一次同步</span>
              <span className={styles.monoSmall}>
                {fmtTime(view.lastSyncAt)} · 拉取 {view.lastPullCount} / 推送 {view.lastPushCount}
                {view.lastSyncMessage ? ` · ${view.lastSyncMessage}` : ''}
              </span>
            </div>
          </div>
        ) : (
          <p className={styles.note}>正在加载同步状态…</p>
        )}

        <div className={styles.actions}>
          <Button variant="ghost" onClick={() => void load()}>
            刷新状态
          </Button>
          <Button
            variant="ghost"
            disabled={saving}
            onClick={() => {
              if (window.confirm('重置同步游标后，下一次同步将重新对齐本地与云端的完整增量基线（不会删除任何笔记）。确认继续？')) {
                void handleSave({ resetCursors: true });
              }
            }}
          >
            重置同步游标（全量重对齐）
          </Button>
        </div>
      </div>

      {/* 卡片 3：并发冲突副本保护 */}
      <div className={styles.card}>
        <div className={styles.cardHead}>
          <h2>3. 并发冲突保护（零丢失副本）</h2>
          <Pill kind={(view?.unresolvedConflicts.length ?? 0) > 0 ? 'partial' : 'done'}>
            {view?.unresolvedConflicts.length ?? 0} 条待处理
          </Pill>
        </div>
        {(view?.unresolvedConflicts.length ?? 0) === 0 ? (
          <p className={styles.note}>当前无未处理的同步冲突。若多设备离线同时修改同一篇文章，系统会自动保留云端版并把本机改动另存为独立「[同步冲突副本]」笔记。</p>
        ) : (
          <div className={styles.tokenList}>
            {view!.unresolvedConflicts.map((c) => (
              <div key={c.id} className={styles.tokenRow}>
                <div className={styles.tokenMeta}>
                  <div className={styles.tokenTitle}>
                    <span>{c.summary}</span>
                    <Pill kind="partial">{c.entityType}</Pill>
                  </div>
                  <div className={styles.monoSmall}>
                    发生于 {fmtTime(c.createdAt)} · 原记录 {c.entityId}（本地 v{c.localRevision ?? '?'} vs 云端 v{c.remoteRevision ?? '?'}）
                  </div>
                </div>
                <div className={styles.actions}>
                  {c.conflictCopyId && (
                    <Link to={`/captures/${encodeURIComponent(c.conflictCopyId)}`}>
                      <Button variant="ghost">查看冲突副本 →</Button>
                    </Link>
                  )}
                  <Button variant="primary" onClick={() => void handleResolveConflict(c.id)}>
                    标记已合并
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 卡片 4：手机 PWA 与小程序多端接入指引 */}
      <div className={styles.card}>
        <div className={styles.cardHead}>
          <h2>4. iPhone / Android / 微信小程序全端接入说明</h2>
          <Pill kind="active">PWA 就绪</Pill>
        </div>
        <p className={styles.note}>
          <strong>① iPhone / Android 移动端（零上架即刻用）：</strong>部署云端 Docker 并配好 HTTPS 域名后，用手机 Safari / Chrome 打开你的拾念网址 → 选择「添加到主屏幕」，即可作为全屏独立 App 使用，与桌面端和 Personal Agent 秒级同步。
        </p>
        <p className={styles.note}>
          <strong>② 微信小程序 / 未来原生 App：</strong>使用同一台云端拾念服务器的 <code>/api/agent/v1/*</code> 与 <code>/api/agent/v1/sync/*</code> 接口（配好备案 HTTPS 域名即可直接请求），小程序每记一条灵感或待办，都会通过 <code>sync_changelog</code> 自动同步回你的桌面端！
        </p>
      </div>
    </section>
  );
}
