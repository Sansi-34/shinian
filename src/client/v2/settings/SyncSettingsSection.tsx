import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api, { ApiError } from '../../api';
import type {
  SyncQuarantineAction,
  SyncQuarantineItem,
  SyncRemoteConfigView,
  SyncRunSummary,
  SyncTestResult,
} from '../../types';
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

const STATE_LABELS: Record<string, string> = {
  todo: '待办 (todo)',
  in_progress: '进行中 (in_progress)',
  done: '已完成 (done)',
  interrupted: '已中断 (interrupted)',
  cancelled: '已取消 (cancelled)',
};

const REASON_STATE_LABELS: Record<string, string> = {
  todo: '待办',
  in_progress: '进行中',
  done: '已完成',
  interrupted: '已中断',
  cancelled: '已取消',
};

function formatQuarantineText(text: string): string {
  return text.replace(
    /「(todo|in_progress|done|interrupted|cancelled)」/g,
    (_, code: string) => `「${REASON_STATE_LABELS[code] ?? code}」`,
  );
}

function fmtState(state: string | null): string {
  if (!state) return '未知/已删';
  return STATE_LABELS[state] ?? state;
}

function actionLabel(action: SyncQuarantineAction, direction: 'push' | 'pull'): string {
  if (action === 'preserve_copy') return '保全原文副本';
  if (action === 'apply_via_two_step') {
    return direction === 'push' ? '人工两步合法推送本地版' : '人工两步合法应用远端版';
  }
  if (action === 'adopt_remote') return '保全本地并采用远端版';
  if (action === 'keep_local_preserve_remote') return '保全远端并保留本机版';
  return '重新校验并重试';
}

function statusLabel(status: string): string {
  if (status === 'ok') return '已同步 (ok)';
  if (status === 'attention') return '待人工处理 (attention)';
  if (status === 'conflict') return '存在冲突 (conflict)';
  if (status === 'error') return '失败未推进 (error)';
  return status;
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
  const [actingId, setActingId] = useState<string | null>(null);
  const [quarantineNotice, setQuarantineNotice] = useState<{ ok: boolean; text: string } | null>(null);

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

  const handleQuarantineAction = async (item: SyncQuarantineItem, action: SyncQuarantineAction) => {
    setActingId(`${item.id}:${action}`);
    setQuarantineNotice(null);
    setErr(null);
    try {
      const payload =
        action === 'revalidate_retry'
          ? { action }
          : {
              action,
              expectedLocalRevision: item.localRevision,
              expectedRemoteRevision: item.remoteRevision,
              expectedLocalHash: item.localHash,
              expectedRemoteHash: item.remoteHash,
            };
      const res = await api.actOnSyncQuarantine(item.id, payload);
      setView(res.status);
      setQuarantineNotice({ ok: res.ok, text: res.message });
    } catch (e) {
      const text = errMsg(e, '执行隔离恢复动作失败。');
      setQuarantineNotice({ ok: false, text });
      if (e instanceof ApiError && e.body?.status && typeof e.body.status === 'object') {
        setView(e.body.status as SyncRemoteConfigView);
      } else {
        await load();
      }
    } finally {
      setActingId(null);
    }
  };

  const statusPillKind = !view
    ? 'idle'
    : view.lastSyncStatus === 'ok'
      ? 'done'
      : view.lastSyncStatus === 'conflict' || view.lastSyncStatus === 'attention'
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
              placeholder="https://shinian.yourdomain.com 或局域网地址"
              value={serverUrl}
              onChange={(e) => setServerUrl(e.target.value)}
            />
          </div>
          <div className={styles.field}>
            <label htmlFor="sync-token">Agent Token{view?.hasToken ? '（已配置）' : ''}</label>
            <input
              id="sync-token"
              className={styles.input}
              type="password"
              placeholder={view?.hasToken ? '已保存，留空不变；输入新 shn_... 替换' : '粘贴云端生成的 shn_...'}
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

        <p className={styles.fieldHint}>
          Agent Token 需含 read + write 权限，本地以 AES-256-GCM 加密存库。
        </p>

        <label className={styles.scopeCheck}>
          <input type="checkbox" checked={allowLocal} onChange={(e) => setAllowLocal(e.target.checked)} />
          <span>允许连接本机 / 局域网 / NAS 内网地址（如 http://127.0.0.1:3000、http://192.168.x.x:3000）</span>
        </label>

        <div className={styles.actions}>
          <Button variant="ghost" disabled={saving || syncing} onClick={() => void handleSave()}>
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
          {view && <Pill kind={statusPillKind}>{statusLabel(view.lastSyncStatus)}</Pill>}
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
                待推送实体约 {view.pendingPushCount} 项 · 隔离待处理 {view.quarantinedCount ?? 0} 项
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
            className={styles.warnBtn}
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

      {/* 卡片 3：同步隔离队列与人工恢复（离线多步状态变更等） */}
      <div className={styles.card} data-testid="sync-quarantine-card">
        <div className={styles.cardHead}>
          <h2>3. 待人工处理的同步隔离记录</h2>
          <Pill kind={(view?.quarantinedCount ?? 0) > 0 ? 'partial' : 'done'}>
            {view?.quarantinedCount ?? 0} 项待处理
          </Pill>
        </div>
        {quarantineNotice && (
          <p className={quarantineNotice.ok ? styles.noticeOk : styles.noticeErr}>{quarantineNotice.text}</p>
        )}
        {(view?.quarantinedItems?.length ?? 0) === 0 ? (
          <p className={styles.note}>
            当前无被隔离的同步记录。当实践在离线期间经历多步状态变更（如已完成 → 待办 → 进行中）而缺少连续中间状态历史时，
            系统会安全保全并隔离该条等待人工核对，避免阻塞其他记录同步或擅自猜测中间状态。
          </p>
        ) : (
          <div className={styles.tokenList}>
            {view!.quarantinedItems.map((item) => (
              <div key={item.id} className={styles.tokenRow} data-testid={`quarantine-item-${item.entityId}`}>
                <div className={styles.tokenMeta}>
                  <div className={styles.tokenTitle}>
                    <span>{item.title}</span>
                    <Pill kind="partial">{item.direction === 'push' ? '推送隔离' : '拉取隔离'}</Pill>
                    <Pill kind="idle">{item.entityType}</Pill>
                  </div>
                  <div className={`${styles.monoSmall} ${styles.metaRow}`}>
                    <span className={styles.metaChunk}>对象 {item.entityId} ·</span>
                    <span className={styles.metaChunk}>原因码 {item.reasonCode} ·</span>
                    <span className={styles.metaChunk}>本机 {fmtState(item.localState)} v{item.localRevision ?? '?'} vs</span>
                    <span className={styles.metaChunk}>云端 {fmtState(item.remoteState)} v{item.remoteRevision ?? '?'} ·</span>
                    <span className={styles.metaChunk}>更新于 {fmtTime(item.updatedAt)}</span>
                  </div>
                  <p className={styles.note}>{formatQuarantineText(item.reason)}</p>
                  {item.lastResult && (
                    <div className={styles.monoSmall}>
                      上次处理（{item.lastAction ?? '检查'}）：{formatQuarantineText(item.lastResult)}
                    </div>
                  )}
                </div>
                <div className={styles.actions}>
                  {item.preservedCopyId && (
                    <Link to={`/captures/${encodeURIComponent(item.preservedCopyId)}`}>
                      <Button variant="ghost">查看保全副本 →</Button>
                    </Link>
                  )}
                  {item.availableActions.map((act) => (
                    <Button
                      key={act}
                      variant={act === 'apply_via_two_step' ? 'primary' : 'ghost'}
                      disabled={actingId !== null || syncing}
                      onClick={() => void handleQuarantineAction(item, act)}
                    >
                      {actingId === `${item.id}:${act}` ? '处理中…' : actionLabel(act, item.direction)}
                    </Button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 卡片 4：并发冲突副本保护 */}
      <div className={styles.card}>
        <div className={styles.cardHead}>
          <h2>4. 并发冲突保护（零丢失副本）</h2>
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

      {/* 卡片 5：手机 PWA 与小程序多端接入指引 */}
      <div className={styles.card}>
        <div className={styles.cardHead}>
          <h2>5. iPhone / Android / 微信小程序全端接入说明</h2>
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
