import { useEffect, useState } from 'react';
import { AUTH_SESSION_STATUS, restoreAuthSession } from '../authSession';
import { authorizeParams, decideAuthorization, describeAuthorization, rememberAuthorizeReturn } from '../utils/mcpAuthorize';

// AI agent（桌面版 Claude 等）要求使用教師的 FocusFlow 帳號剪短片時的同意頁（短影片決策 UX-31）。
export default function McpAuthorize() {
  const [state, setState] = useState({ phase: 'loading' });
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    (async () => {
      const session = await restoreAuthSession();
      if (!active) return;
      if (session.status !== AUTH_SESSION_STATUS.AUTHENTICATED) {
        rememberAuthorizeReturn(window.location.href);
        window.location.assign('/login');
        return;
      }
      if (session.user.role !== 'teacher') { setState({ phase: 'error', message: '只有教師帳號可以連接 AI agent。' }); return; }
      try {
        const info = await describeAuthorization(window.location.search);
        if (active) setState({ phase: 'ready', ...info });
      } catch (error) {
        if (active) setState({ phase: 'error', message: error.message || '這個連線要求無效，請回到 AI agent 重新連線。' });
      }
    })();
    return () => { active = false; };
  }, []);

  async function decide(approve) {
    setBusy(true);
    try {
      window.location.assign(await decideAuthorization(authorizeParams(window.location.search), approve));
    } catch (error) {
      setState({ phase: 'error', message: error.message || '無法完成授權，請回到 AI agent 重新連線。' });
      setBusy(false);
    }
  }

  return (
    <div className="login-page">
      <div className="ff-bg" />
      <div className="login-right">
        <div className="login-form-card" aria-live="polite">
          {state.phase === 'loading' && <p role="status">載入中…</p>}
          {state.phase === 'error' && (
            <>
              <h1 style={{ fontSize: 20, fontWeight: 700, marginBottom: 10 }}>無法連接</h1>
              <p role="alert" style={{ fontSize: 14, lineHeight: 1.8 }}>{state.message}</p>
            </>
          )}
          {state.phase === 'ready' && (
            <>
              <h1 style={{ fontSize: 20, fontWeight: 700, marginBottom: 14 }}>讓 {state.clientName} 用你的帳號剪短片？</h1>
              <ul style={{ fontSize: 14, lineHeight: 1.9, margin: '0 0 14px', paddingLeft: 20 }}>
                <li>讀取你的課程與學生提問</li>
                <li>建立短片、整理講稿並送出渲染</li>
                <li>不能上架、刪除或變更授權</li>
              </ul>
              <p style={{ fontSize: 13, opacity: 0.7, marginBottom: 20 }}>完成後回到 {state.redirectHost}</p>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <button type="button" className="btn-primary login-submit" disabled={busy} onClick={() => decide(true)}>允許</button>
                <button type="button" className="btn-ghost" style={{ minHeight: 44 }} disabled={busy} onClick={() => decide(false)}>拒絕</button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
