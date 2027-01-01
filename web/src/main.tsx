import { StrictMode, Component, type ErrorInfo, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App } from './App';
import './styles.css';
import './styles-theme.css';
import './styles-update.css';
import './styles-chat.css';
import './styles-brief.css';
import './styles-books.css';
import './styles-workstation.css';

/** Outermost safety net: catches render errors anywhere in App (including topbar/sidebar/login)
 *  so a single unexpected state never leaves the desktop window completely blank. */
class RootErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  override state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error): { error: Error } { return { error }; }
  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[root-boundary]', error, info.componentStack);
  }
  override render(): ReactNode {
    if (this.state.error) {
      return (
        <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#f6f7fb', color: '#1a2233', fontFamily: 'Segoe UI, Microsoft YaHei, sans-serif', padding: 24 }}>
          <div style={{ maxWidth: 620, width: '100%', background: '#fff', border: '1px solid #dfe4ee', borderRadius: 14, padding: 28, boxShadow: '0 18px 40px rgba(20,35,80,.08)' }}>
            <h2 style={{ margin: '0 0 10px', fontSize: 18 }}>界面加载遇到问题，你的数据和配置都还在</h2>
            <p style={{ fontSize: 13, lineHeight: 1.7, color: '#556078' }}>可以点击下方按钮重置界面状态并重新进入（不会删除项目、剧本或已保存的 API Key）。</p>
            <pre style={{ fontSize: 12, background: '#f2f4f8', borderRadius: 8, padding: 10, overflowX: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{String(this.state.error.message || this.state.error).replace(/sk-[A-Za-z0-9_-]{6,}/g, 'sk-***').slice(0, 240)}</pre>
            <div style={{ display: 'flex', gap: 10, marginTop: 16, flexWrap: 'wrap' }}>
              <button
                type="button"
                onClick={() => {
                  try {
                    for (const key of Object.keys(localStorage)) {
                      if (key.startsWith('acme.ui.')) localStorage.removeItem(key);
                    }
                  } catch { /* ignore */ }
                  window.location.reload();
                }}
                style={{ background: '#3b6ff5', color: '#fff', border: 'none', borderRadius: 8, padding: '8px 16px', cursor: 'pointer', fontSize: 13 }}
              >重置界面状态并重新加载</button>
              <button
                type="button"
                onClick={() => this.setState({ error: null })}
                style={{ background: '#fff', color: '#1a2233', border: '1px solid #cfd6e4', borderRadius: 8, padding: '8px 16px', cursor: 'pointer', fontSize: 13 }}
              >直接重试</button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

const client = new QueryClient({
  defaultOptions: {
    queries: {
      // The studio is an editing surface: a refocus refetches, but a failed request is not retried
      // silently because a quoted price must never look fresh when it is not.
      retry: false,
      refetchOnWindowFocus: true,
      staleTime: 3_000,
    },
  },
});

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <QueryClientProvider client={client}>
      <RootErrorBoundary>
        <App />
      </RootErrorBoundary>
    </QueryClientProvider>
  </StrictMode>,
);
