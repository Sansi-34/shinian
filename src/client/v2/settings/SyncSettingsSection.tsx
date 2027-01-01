import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import api, { ApiError, resolveApiTransportMode } from '../../api';
import type {
  SyncDeviceList,
  SyncPairing,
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

function SyncDevicesCard() {
  const localOnly = /^(localhost|127\..*|\[::1\]|0\.0\.0\.0)$/i.test(window.location.hostname);
  const [list, setList] = useState<SyncDeviceList | null>(null);
  const [invitation, setInvitation] = useState<(SyncPairing & { code: string }) | null>(null);
  const [now, setNow] = useState(Date.now);
  const [name, setName] = useState('');
  const [adding, setAdding] = useState(false);
  const [secret, setSecret] = useState<{ id: string; value: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const loadingId = useRef(0);

  const reload = useCallback(async () => {
    const sequence = ++loadingId.current;
    try {
      const data = await api.getSyncDevices();
      if (sequence !== loadingId.current) return;
      setList(data);
      setError('');
      setInvitation((old) => old?.pairingId === data.pending?.pairingId ? old : null);
      setSecret((old) => data.devices.some((d) => d.id === old?.id && d.enabled) ? old : null);
    } catch (e) {
      if (sequence === loadingId.current) setError(errMsg(e, '无法更新设备列表。'));
    }
  }, []);

  useEffect(() => {
    void reload();
    return () => { loadingId.current++; };
  }, [reload]);

  const pending = list?.pending;
  useEffect(() => {
    if (!pending || busy) return;
    const clock = window.setInterval(() => {
      const timestamp = Date.now();
      setNow(timestamp);
      if (timestamp >= pending.expiresAt) setInvitation(null);
    }, 1000);
    const check = window.setInterval(() => {
      if (document.visibilityState === 'visible') void reload();
    }, 5000);
    return () => { window.clearInterval(clock); window.clearInterval(check); };
  }, [pending?.pairingId, pending?.expiresAt, busy, reload]);

  const change = async (action: () => Promise<void>) => {
    loadingId.current++;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
      await reload();
    } catch (e) {
      setError(errMsg(e, '设备操作未完成，请刷新列表后重试。'));
    } finally {
      setBusy(false);
    }
  };

  const issue = () => change(async () => {
    setInvitation(null);
    const issued = await api.issueSyncPairing();
    setNow(Date.now());
    setInvitation(issued);
    setList((old) => old ? { ...old, pending: { pairingId: issued.pairingId, expiresAt: issued.expiresAt } } : old);
  });

  const cancel = (id: string) => change(async () => {
    const { cancelled } = await api.cancelSyncPairing(id);
    setInvitation(null);
    setNotice(cancelled ? '配对码已作废。' : '该码已失效或已使用，请核对设备列表。');
  });

  const createDesktop = () => change(async () => {
    const created = await api.createAgentToken({ name: name.trim(), scopes: ['read', 'write', 'sync'] });
    setSecret({ id: created.token.id, value: created.secretToken });
    setName('');
    setAdding(false);
  });

  const revoke = (id: string, device: string) => {
    if (!window.confirm(`撤销「${device}」的令牌？所有使用该令牌的同步及 Agent 访问将停止。已复制的内容和网页登录会话会保留。`)) return;
    void change(async () => {
      await api.revokeAgentToken(id);
      setSecret((old) => old?.id === id ? null : old);
      setNotice(`已撤销「${device}」的令牌。`);
    });
  };

  const seconds = Math.max(0, Math.ceil(((pending?.expiresAt ?? 0) - now) / 1000));
  const count = list?.devices.filter((device) => device.enabled).length ?? 0;
  if (list && !list.canPair && !list.devices.length && !error) return null;
  return (
    <div className={styles.card} data-testid="sync-devices">
      <div className={styles.cardHead}>
        <h2>{list?.canPair ? '配对手机和电脑' : '本工作空间的设备'}</h2>
        <div className={styles.actions}>
          {list && <Pill kind={count ? 'done' : 'idle'}>{count} 个有效授权</Pill>}
          <Button size="sm" disabled={busy} onClick={() => void reload()}>刷新设备</Button>
        </div>
      </div>
      {list?.canPair && (
        <>
          <p className={styles.note}>
            {localOnly
              ? '当前是本机地址。请用手机能访问的 HTTPS 地址登录同一个工作空间。'
              : <>请让手机 App 登录 <code>{window.location.origin}</code>。</>}
            在支持配对的 App 中输入下方配对码，5 分钟内有效。手机浏览器登录后可直接使用。
            双向同步会传递记录的新增、修改和删除。
          </p>
          <div className={styles.actions}>
            <Button variant="primary" disabled={busy} onClick={() => void issue()} data-testid="sync-issue-code">
              {pending ? '重新生成配对码' : '生成手机配对码'}
            </Button>
            {pending && <Button disabled={busy} onClick={() => void cancel(pending.pairingId)}>作废配对码</Button>}
            {!secret && <Button disabled={busy} onClick={() => setAdding(!adding)}>{adding ? '取消添加' : '添加电脑'}</Button>}
          </div>
          {pending && (
            <div className={styles.pairingPanel}>
              {invitation && seconds > 0 ? (
                <>
                  <code className={styles.pairingCode} data-testid="sync-code">{invitation.code}</code>
                  <span>剩余 {Math.floor(seconds / 60)} 分 {String(seconds % 60).padStart(2, '0')} 秒</span>
                  <span>仅可使用一次。请勿分享或截图，重新生成会作废旧码。</span>
                </>
              ) : <span>{seconds > 0 ? '已有配对码。离开页面后无法再次查看，可以重新生成。' : '配对码已到期，请重新生成。'}</span>}
            </div>
          )}
          {adding && (
            <div className={styles.field}>
              <label htmlFor="sync-new-desktop">电脑名称</label>
              <div className={styles.actions}>
                <input id="sync-new-desktop" className={styles.input} maxLength={60} disabled={busy}
                  placeholder="例如 家里的电脑" value={name} onChange={(e) => setName(e.target.value)} />
                <Button variant="primary" disabled={busy || !name.trim()} onClick={() => void createDesktop()}>生成桌面设备令牌</Button>
              </div>
            </div>
          )}
          {secret && (
            <div className={styles.secretBanner}>
              <strong>此令牌只显示一次</strong>
              <span>请在桌面版「设置 → 多端同步」填入该电脑能够访问的服务地址和下方令牌。请勿通过聊天工具转发。</span>
              <code className={styles.secretCode}>{secret.value}</code>
              <div className={styles.actions}>
                <Button onClick={() => setSecret(null)}>已保存，隐藏令牌</Button>
              </div>
            </div>
          )}
        </>
      )}
      {error && <p className={styles.noticeErr} role="alert">{error}</p>}
      {notice && <p className={styles.noticeOk} role="status">{notice}</p>}
      {list && <div className={styles.monoSmall}>当前工作空间 <code className={styles.workspaceId}>{list.workspaceId}</code></div>}
      {list && !list.devices.length && <p className={styles.note}>尚未配对设备。配对成功后，设备会出现在这里。</p>}
      {list && list.devices.length > 0 && (
        <div className={styles.tokenList}>
          {list.devices.map((device) => (
            <div className={styles.tokenRow} key={device.id}>
              <div className={styles.tokenMeta}>
                <div className={styles.tokenTitle}>
                  <span>{device.name}</span>
                  <Pill kind={device.enabled ? 'done' : 'idle'}>{device.revokedAt ? '已撤销' : device.enabled ? '已授权' : '已暂停'}</Pill>
                  <span className={styles.monoSmall}>
                    {!device.scopes.includes('read') ? '缺少读取权限' : device.scopes.includes('write') ? '双向同步' : '只读同步'}
                  </span>
                </div>
                <div className={styles.monoSmall}>
                  {device.tokenPrefix} · {device.lastUsedAt ? '最近访问 ' + fmtTime(device.lastUsedAt) : '尚未访问'}
                </div>
              </div>
              {!device.revokedAt && <Button disabled={busy} className={styles.warnBtn}
                onClick={() => revoke(device.id, device.name)}>撤销授权</Button>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default function SyncSettingsSection() {
  if (resolveApiTransportMode() === 'standalone') {
    return (
      <section className={styles.section}>
        <h1>多端同步</h1>
        <p className={styles.lead}>
          静态体验版只在当前浏览器保存记录，无法连接云端。请勿在此填写令牌。要在手机和电脑之间共享记录，请用两个浏览器登录同一台自托管拾念服务。
        </p>
      </section>
    );
  }
  return <ConnectedSyncSettings />;
}

function ConnectedSyncSettings() {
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

  const busy = loading || saving || syncing || testing || actingId !== null;
  const addressChanged = serverUrl.trim() !== (view?.serverUrl ?? '');
  const connectionChanged = addressChanged || !!token.trim() || allowLocal !== view?.allowLocal;
  const dirty = connectionChanged || deviceName.trim() !== view?.deviceName || intervalSec !== view?.autoSyncIntervalSec;
  const needsTest = connectionChanged || !view?.workspaceId;
  const verified = testRes?.ok && testRes.workspaceId && testRes.canPush;
  const canSync = Boolean(view?.serverUrl && view.hasToken && view.workspaceId && !dirty && !busy);
  const draft = () => ({
    serverUrl: serverUrl.trim() || null,
    ...(token.trim() ? { token: token.trim() } : {}),
    allowLocal,
  });

  const confirmScope = (action: string) => window.confirm(
    `${action}会双向合并本机和 ${view?.serverUrl} 的同步记录，包括已有的念头、主题、主题关联、经验笔记、实践、日程、成长日记和个人记忆。修改和删除也会同步。确认继续吗？`,
  );

  const handleSave = async (override?: { enabled?: boolean; resetCursors?: boolean; clearToken?: boolean }) => {
    if (!view || busy) return;
    if (override?.enabled && !confirmScope('开启自动同步')) return;
    if (!override && needsTest && !verified) {
      setErr('请先测试连接并核对工作空间。');
      return;
    }
    if (!override && addressChanged && view.serverUrl && !window.confirm(
      `将连接切换至 ${testRes?.serverUrl}（${testRes?.workspaceId}）？旧连接将停用。下一次同步会合并本机与新工作空间的全部同步记录。`,
    )) return;
    setSaving(true);
    setMsg(null);
    setErr(null);
    setRunRes(null);
    try {
      const changes = override ?? {
        ...draft(),
        ...(needsTest ? { confirmWorkspaceId: testRes?.workspaceId } : {}),
        deviceName: deviceName.trim() || undefined,
        autoSyncIntervalSec: intervalSec,
      };
      const updated = await api.updateSyncSettings({ ...changes, expectedBindingId: view.bindingId });
      setView(updated);
      if (!override || override.clearToken) {
        setToken('');
        setServerUrl(updated.serverUrl ?? '');
        setDeviceName(updated.deviceName);
        setAllowLocal(updated.allowLocal);
        setTestRes(null);
      }
      setMsg(
        override?.clearToken ? '已清除本机保存的同步令牌，记录和待上传内容已保留。'
          : override?.resetCursors ? '已重置同步进度并暂停自动同步，下次同步将重新核对全部记录。'
          : override?.enabled === true ? '已开启后台自动双向同步。'
          : override?.enabled === false ? '已暂停后台自动同步。'
          : updated.enabled ? '同步配置已保存。' : '配置已保存，自动同步已关闭。请确认范围后手动同步。',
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
    setMsg(null);
    try {
      setTestRes(await api.testSyncConnection(draft()));
    } catch (e) {
      setTestRes({ ok: false, elapsedMs: 0, error: errMsg(e, '测试连接失败。') });
    } finally {
      setTesting(false);
    }
  };

  const handleSyncNow = async () => {
    if (!canSync) return;
    if ((!view?.lastSyncAt || view.lastSyncStatus === 'error') && !confirmScope('立即同步')) return;
    setSyncing(true);
    setRunRes(null);
    setMsg(null);
    setErr(null);
    try {
      const { summary, status } = await api.runSyncNow(view?.bindingId);
      setRunRes(summary);
      setView(status);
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
      const res = await api.actOnSyncQuarantine(item.id, { ...payload, expectedBindingId: view?.bindingId });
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
        <h1>多端同步</h1>
        <p className={styles.lead}>
          手机和电脑用浏览器登录同一工作空间即可共享记录。独立工作空间可以在这里配置同步。
          同步范围包括念头、主题、主题关联、经验笔记、实践、日程、成长日记和个人记忆。附件原件、模型密钥和登录会话不随记录同步。
        </p>
      </div>
      <SyncDevicesCard />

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

        <p className={styles.note}>
          在电脑浏览器登录云端拾念，打开「设置 → 多端同步」。为手机生成配对码，为桌面端添加电脑并取得专用令牌。
          下面的设置用于把本工作空间连接到另一台服务。请优先使用 HTTPS。手机无法连接电脑的 127.0.0.1 地址。
        </p>
        <div className={styles.fieldGrid}>
          <div className={styles.field}>
            <label htmlFor="sync-server-url">云端拾念服务器地址</label>
            <input
              id="sync-server-url"
              className={styles.input}
              placeholder="https://shinian.yourdomain.com 或局域网地址"
              value={serverUrl}
              disabled={busy}
              onChange={(e) => { setServerUrl(e.target.value); setAllowLocal(false); setToken(''); setTestRes(null); }}
            />
          </div>
          <div className={styles.field}>
            <label htmlFor="sync-token">设备同步令牌{view?.hasToken && !addressChanged ? '（已配置）' : ''}</label>
            <input
              id="sync-token"
              className={styles.input}
              type="password"
              placeholder={view?.hasToken && !addressChanged ? '留空沿用当前服务器的令牌' : '粘贴云端新签发的 shn_...'}
              autoComplete="off"
              disabled={busy}
              value={token}
              onChange={(e) => { setToken(e.target.value); setTestRes(null); }}
            />
          </div>
          <div className={styles.field}>
            <label htmlFor="sync-device-name">本机设备名称</label>
            <input
              id="sync-device-name"
              className={styles.input}
              disabled={busy}
              maxLength={60}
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
              disabled={busy}
              value={intervalSec}
              onChange={(e) => setIntervalSec(Math.max(10, Math.min(3600, Number(e.target.value) || 30)))}
            />
          </div>
        </div>

        <p className={styles.fieldHint}>
          测试连接只检查地址、令牌和工作空间，不保存配置或上传记录。双向同步需要 sync、read 和 write 三项权限。
        </p>

        <label className={styles.scopeCheck}>
          <input type="checkbox" disabled={busy} checked={allowLocal} onChange={(e) => { setAllowLocal(e.target.checked); setTestRes(null); }} />
          <span>允许连接本机 / 局域网 / NAS 内网地址（如 http://127.0.0.1:3000、http://192.168.x.x:3000）</span>
        </label>

        <div className={styles.actions}>
          <Button variant="ghost" disabled={busy || !view || !serverUrl.trim()} onClick={() => void handleTest()} data-testid="sync-test-btn">
            {testing ? '检测中…' : '测试云端连接'}
          </Button>
          <Button variant="ghost" disabled={busy || !view || (needsTest && !verified)} onClick={() => void handleSave()} data-testid="sync-save-btn">
            {saving ? '保存中…' : '保存配置'}
          </Button>
          <Button
            variant="primary"
            disabled={!canSync}
            onClick={() => void handleSyncNow()}
            data-testid="sync-now-btn"
          >
            {syncing ? '双向同步中…' : '立即双向同步'}
          </Button>
          <Button
            variant="ghost"
            disabled={view?.enabled ? busy : !canSync}
            onClick={() => void handleSave({ enabled: !view?.enabled })}
          >
            {view?.enabled ? '暂停自动同步' : '开启自动同步'}
          </Button>
        </div>

        {view?.hasToken && dirty && <p className={styles.fieldHint}>
          配置尚未保存。{view.enabled ? '原连接仍在自动同步，可先暂停。' : '保存前无法手动同步。'}
        </p>}
        {view?.hasToken && !view.workspaceId && <p className={styles.fieldHint}>
          原连接尚未核对工作空间，自动同步已暂停。请升级云端到 0.1.6，然后测试连接并保存配置。
        </p>}
        {msg && <p role="status" className={styles.noticeOk}>{msg}</p>}
        {err && <p role="alert" className={styles.noticeErr}>{err}</p>}

        {testRes && (
          <div role="status" className={`${styles.testBox} ${verified ? styles.testOk : styles.testFail}`}>
            {testRes.ok ? (
              <div>
                <strong>{verified ? '云端连接成功' : testRes.canPush === false ? '仅有读取权限，请申请可写设备令牌' : '请升级云端以核对工作空间'}</strong>
                {testRes.workspaceId && <div>目标工作空间 <code className={styles.workspaceId}>{testRes.workspaceId}</code></div>}协议 <code>{testRes.protocolVersion}</code> · 耗时 {testRes.elapsedMs} ms ·
                云端游标 <code>#{testRes.latestSeq}</code>（文章 {testRes.counts?.capture ?? 0} / 主题 {testRes.counts?.topic ?? 0} /
                日记 {testRes.counts?.diary ?? 0} / 待办 {testRes.counts?.attempt ?? 0}）
              </div>
            ) : (
              <div>连接失败：{testRes.error}</div>
            )}
          </div>
        )}

        {runRes && (
          <div role="status" className={`${styles.testBox} ${runRes.ok ? styles.testOk : styles.testFail}`}>
            <strong>{runRes.ok ? '同步已完成' : '同步未完成'}</strong>（{runRes.elapsedMs} ms） · {runRes.message}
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
              <span className={styles.endpointLabel}>已绑定的云端</span>
              <code className={styles.endpointCode}>{view.serverUrl ?? '未连接'} {view.workspaceId ?? ''}</code>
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
          <Button variant="ghost" disabled={busy} onClick={() => {
            setToken('');
            setTestRes(null);
            setErr(null);
            setMsg(null);
            void load();
          }}>
            {dirty && view ? '放弃修改并刷新' : '刷新状态'}
          </Button>
          {view?.hasToken && <Button className={styles.warnBtn} disabled={busy || dirty} onClick={() => {
            if (window.confirm('清除本机设备令牌并暂停同步？云端授权需在设备列表中另行撤销。')) void handleSave({ clearToken: true });
          }}>清除本机令牌</Button>}
          <Button
            variant="ghost"
            className={styles.warnBtn}
            disabled={!canSync}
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
                      disabled={act === 'preserve_copy' ? busy || !!dirty : !canSync}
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
          <p className={styles.note}>当前没有待处理的同步冲突。如果两端分别改了同一条记录，请核对冲突提示和保留的版本。</p>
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

      {/* 卡片 5：手机和电脑互联 */}
      <div className={styles.card}>
        <div className={styles.cardHead}>
          <h2>5. 怎样在手机上接着用</h2>
          <Pill kind="idle">手机浏览器</Pill>
        </div>
        <p className={styles.note}>
          <strong>打开同一工作空间</strong>　用手机浏览器访问自托管服务的 HTTPS 地址，登录电脑端使用的工作空间。你也可以把网页添加到主屏幕。
        </p>
        <p className={styles.note}>
          <strong>核对同步结果</strong>　在手机上记一条念头，再在已配对的电脑上点「立即双向同步」。打开这条记录，确认文字与时间无误后，再按需开启自动同步。
        </p>
      </div>
    </section>
  );
}
