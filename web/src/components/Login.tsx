import { useState, type FormEvent, type JSX } from 'react';
import { api, ApiError } from '../lib/api';
import { useStudio } from '../state/store';
import wordmarkLight from '../assets/wordmark-light.svg';
import wordmarkDark from '../assets/wordmark-dark.svg';

/**
 * One sign-in surface for both entry paths: an existing install logs in, an empty install creates
 * the first administrator. Bootstrap closes itself on the server once any user exists, so the
 * toggle is a convenience rather than an authorization decision.
 */
export function Login(): JSX.Element {
  const setSession = useStudio((state) => state.setSession);
  const [mode, setMode] = useState<'login' | 'bootstrap'>('login');
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('管理员');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const session = mode === 'login'
        ? await api.login(username, password)
        : await api.bootstrap(username, password, displayName);
      setSession(session);
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : '无法连接服务端');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth">
      <form className="authcard" onSubmit={submit}>
        <div className="brand big" style={{ display: "flex", alignItems: "center" }}><img src={(() => { try { return window.localStorage.getItem("acme.ui.theme") === "light" ? wordmarkLight : wordmarkDark; } catch { return wordmarkDark; } })()} alt="Acme AI Studio" style={{ height: 32, width: "auto", display: "block" }} /></div>
        <p className="hint">
          {mode === 'login' ? '使用工作台账号进入“普通模式”对话。' : '初始化实例的第一个管理员账号。'}
        </p>
        <label>
          账号
          <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" required />
        </label>
        <label>
          密码
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
            required
          />
        </label>
        {mode === 'bootstrap' ? (
          <label>
            显示名称
            <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} required />
          </label>
        ) : null}
        {error === null ? null : <p className="error" role="alert">{error}</p>}
        <button className="solid wide" type="submit" disabled={busy}>
          {busy ? '处理中…' : mode === 'login' ? '登录' : '创建管理员并登录'}
        </button>
        <button className="link" type="button" onClick={() => setMode(mode === 'login' ? 'bootstrap' : 'login')}>
          {mode === 'login' ? '首次部署？初始化管理员' : '已有账号？返回登录'}
        </button>
      </form>
    </main>
  );
}
