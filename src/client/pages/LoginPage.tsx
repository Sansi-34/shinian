// 拾念 SHINIAN - 工作区登录（与 V2 浅色纸张 / 暗色碳灰双主题 100% 视觉统一）
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '../api';
import CosmosBackdrop from '../v2/ui/CosmosBackdrop';
import ShinianLogoMark from '../v2/ui/ShinianLogoMark';
import { useV2Theme } from '../v2/theme';

export default function LoginPage({ onLogin }: { onLogin: (username: string) => void }) {
  const [theme, setTheme] = useV2Theme();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const standalone = import.meta.env.VITE_SHINIAN_STANDALONE === '1';
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();

  async function login(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      const res = await api.createAccount(username.trim() || '我', password);
      onLogin(res.username);
      navigate('/');
    } catch (err: any) {
      setError(err?.message || '用户名或密码不正确，请核对后重试。');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login-v2-shell" data-v2-theme={theme}>
      <CosmosBackdrop active={theme === 'dark'} />
      <div className="login-top-bar">
        <button
          type="button"
          className="login-theme-btn"
          onClick={() => setTheme(theme === 'dark' ? 'paper' : 'dark')}
          aria-label="切换浅色或暗色主题"
        >
          {theme === 'dark' ? '☀ 纸张主题' : '☾ 暗色主题'}
        </button>
      </div>

      <div className="page login-page">
        <div className="login-card-container">
          <div className="login-motto-tag">把规矩先立住，这样做起来才不烧心。</div>
          <form className="login-card" onSubmit={login}>
            <div className="login-header">
              <div className="login-logo-mark" aria-label="拾念 SHINIAN">
                <ShinianLogoMark size={48} />
              </div>
              <h1 className="login-title">
                拾念 <span>SHINIAN</span>
              </h1>
              <p className="login-lead">
                灵感来了先记下，用真实实践与外部探索沉淀属于自己的知识网络。
              </p>
            </div>

            <div className="login-intro-note" data-testid="login-privacy-notice">
              <p data-testid="login-release-scope" style={{ margin: '0 0 6px' }}>
                <strong>单实例、单用户自部署 Beta</strong> · 当前面向个人自部署使用，不支持安全的多租户公共托管。
              </p>
              <p style={{ margin: 0 }}>
                个人记录主要保存在你部署的拾念实例中；使用外部 AI 模型、研究服务及第三方工具时，经过授权的相关信息可能会被发送给对应服务。你可在设置与对话中随时管理相关权限。
              </p>
            </div>

            <label className="field login-field">
              <span className="field-label">你的称呼 / 名字</span>
              <input
                type="text"
                autoComplete="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="请输入工作区用户名"
                autoFocus
                className="login-input"
              />
            </label>

            {!standalone && (
              <label className="field login-field">
                <span className="field-label">工作区密码</span>
                <input
                  type="password"
                  autoComplete="current-password"
                  required
                  minLength={12}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="请输入工作区密码（至少 12 个字符）"
                  className="login-input"
                />
              </label>
            )}

            {error && (
              <p className="error-msg login-error" role="alert">
                {error}
              </p>
            )}

            <button className="btn primary login-submit" type="submit" disabled={busy}>
              {busy ? '正在验证并开启…' : '开启拾念之旅'}
            </button>
          </form>

          <div className="login-loop-steps">
            <div className="step-pill">1. 记下念头</div>
            <div className="step-pill">2. 外部探索</div>
            <div className="step-pill">3. 记录真实实践</div>
            <div className="step-pill">4. 沉淀经验与记忆</div>
          </div>
        </div>
      </div>
    </div>
  );
}
