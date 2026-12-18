import { useCallback, useEffect, useId, useRef, useState } from 'react';
import '../styles/recut.css';
import {
  AGENTS, agentPrompt, connectedAgent, connectionSnippets, createMcpToken, fetchMcpTokens, mcpEndpoint, revokeMcpToken,
} from '../services/mcpTokens';

const POLL_MS = 3000;

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

// 短影片製作頁「學生最常問的問題」區塊右上角的「使用 MCP 剪輯」（短影片決策 UX-31）。
// 已連上 agent 就直接開啟它並帶入提示；還沒連上就開對話框，連上後同一個對話框改成「開啟」。
export default function McpLauncher({ courseTitle = '' }) {
  const [status, setStatus] = useState(null); // null：讀取中或功能未開
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState('');
  const refresh = useCallback(async () => {
    try { setStatus(await fetchMcpTokens()); } catch { /* 讀不到時維持原狀，按鈕仍可重試 */ }
  }, []);
  useEffect(() => {
    let alive = true;
    fetchMcpTokens().then((result) => { if (alive) setStatus(result); }).catch(() => {});
    return () => { alive = false; };
  }, []);
  if (!status) return null;

  const prompt = agentPrompt(courseTitle);

  async function launch() {
    setNotice('');
    const latest = await fetchMcpTokens().catch(() => status);
    if (latest) setStatus(latest);
    const current = latest && connectedAgent(latest.tokens);
    if (!current) { setOpen(true); return; }
    if (current.key) {
      window.location.href = AGENTS[current.key].link(prompt);
      setNotice('opened');
    } else {
      setNotice(await copyText(prompt) ? 'copied' : 'copyFailed');
    }
  }

  return (
    <div className="rc-mcp">
      <button type="button" className="rc-mcp-btn" onClick={launch} aria-label="使用 MCP 剪輯">
        <span className="topbar-action-label">使用 MCP 剪輯</span><span className="rc-mcp-short" aria-hidden="true">MCP</span>
      </button>
      {notice && (
        <p className="rc-mcp-note" role="status">
          <button type="button" className="rc-mcp-close" aria-label="關閉" onClick={() => setNotice('')}>×</button>
          {notice === 'copied' && '已複製提示，貼到你的 AI agent。'}
          {notice === 'copyFailed' && prompt}
          {notice === 'opened' && (
            <button type="button" className="rc-btn-text" onClick={async () => setNotice(await copyText(prompt) ? 'copied' : 'copyFailed')}>沒開啟？複製提示</button>
          )}
          <button type="button" className="rc-btn-text" onClick={() => setOpen(true)}>管理連線</button>
        </p>
      )}
      {open && <ConnectDialog status={status} prompt={prompt} onRefresh={refresh} onClose={() => { setOpen(false); refresh(); }} />}
    </div>
  );
}

function ConnectDialog({ status, prompt, onRefresh, onClose }) {
  const ref = useRef(null);
  const titleId = useId();
  const [choice, setChoice] = useState('claudeApp');
  const [created, setCreated] = useState(null);
  const [started, setStarted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const agent = connectedAgent(status.tokens);
  const waiting = (Boolean(created) || started) && !agent;
  const endpoint = mcpEndpoint(window.location.origin);

  useEffect(() => { ref.current?.showModal(); }, []);
  // 執行指令或新增連接器後等 agent 第一次連上；只在對話框開著且還沒連上時輪詢。
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = setInterval(onRefresh, POLL_MS);
    return () => clearInterval(timer);
  }, [waiting, onRefresh]);

  async function create() {
    setBusy(true); setError('');
    try { setCreated(await createMcpToken(AGENTS[choice].label)); await onRefresh(); }
    catch (err) { setError(err.code === 'MCP_TOKEN_LIMIT_EXCEEDED' ? `權杖已達 ${status.limit} 把，請先撤銷不用的。` : (err.message || '建立失敗。')); }
    finally { setBusy(false); }
  }
  async function revoke(token) {
    setBusy(true); setError('');
    try { await revokeMcpToken(token.id); if (created?.id === token.id) setCreated(null); await onRefresh(); }
    catch (err) { setError(err.message || '撤銷失敗。'); }
    finally { setBusy(false); }
  }
  const snippet = created && !AGENTS[choice].oauth && connectionSnippets(endpoint, created.token)[choice];

  return (
    <dialog ref={ref} className="rc-dialog rc rc-mcp-dialog" aria-labelledby={titleId} onClose={onClose}>
      <h2 id={titleId}>{agent ? '已連上 AI agent' : '連接你的 AI agent'}</h2>
      {error && <p className="rc-error" role="alert">{error}</p>}

      {agent ? (
        <div className="rc-dialog-actions">
          {agent.key
            ? <a className="rc-btn rc-btn-primary" href={AGENTS[agent.key].link(prompt)}>開啟 {AGENTS[agent.key].label}</a>
            : <button type="button" className="rc-btn rc-btn-primary" onClick={async () => setCopied(await copyText(prompt))}>{copied ? '已複製提示' : '複製提示'}</button>}
        </div>
      ) : (
        <>
          <fieldset className="rc-pills rc-fieldset" disabled={busy || Boolean(created) || started}>
            <legend className="rc-visually-hidden">AI agent</legend>
            {Object.entries(AGENTS).map(([key, value]) => (
              <label key={key} className="rc-pill">
                <input type="radio" name="mcp-agent" value={key} checked={choice === key} onChange={() => setChoice(key)} />
                {value.label}
              </label>
            ))}
          </fieldset>
          {AGENTS[choice].oauth && (
            <>
              <ol className="rc-mcp-steps">
                <li>在 Claude 桌面版開啟「設定 → 連接器 → 新增自訂連接器」</li>
                <li>名稱填 FocusFlow，網址貼上：</li>
              </ol>
              <pre className="rc-code">{endpoint}</pre>
              <ol className="rc-mcp-steps" start={3}>
                <li>按「連線」，登入 FocusFlow 後按「允許」</li>
              </ol>
              <div className="rc-dialog-actions">
                <button type="button" className="rc-btn rc-btn-outline"
                  onClick={async () => { setCopied(await copyText(endpoint)); setStarted(true); }}>{copied ? '已複製網址' : '複製網址'}</button>
              </div>
            </>
          )}
          {!AGENTS[choice].oauth && !created && (
            <div className="rc-dialog-actions">
              <button type="button" className="rc-btn rc-btn-primary" onClick={create} disabled={busy}>產生連線指令</button>
            </div>
          )}
          {snippet && (
            <>
              <p className="rc-mcp-step">{choice === 'claude' ? '在終端機執行，再開啟 Claude Code：' : '加到 Codex 設定並設定環境變數，再開啟 Codex：'}</p>
              <pre className="rc-code">{snippet}</pre>
              <div className="rc-dialog-actions">
                <button type="button" className="rc-btn rc-btn-outline" onClick={async () => setCopied(await copyText(snippet))}>{copied ? '已複製' : '複製'}</button>
              </div>
            </>
          )}
          {waiting && <p className="rc-reason" role="status">等待連線…</p>}
        </>
      )}

      {status.tokens.length > 0 && (
        <details className="rc-mcp-tokens">
          <summary>連線（{status.tokens.length}）</summary>
          <ul>
            {status.tokens.map((token) => (
              <li key={token.id}>
                <span>{token.label}</span>
                <span className="rc-mcp-meta">{token.kind === 'oauth' ? '登入授權' : token.clientName ? '已連線' : '未使用'}・{new Date(token.expiresAt).toLocaleDateString('zh-TW')} 到期</span>
                <button type="button" className="rc-btn-text" disabled={busy} onClick={() => revoke(token)}>撤銷</button>
              </li>
            ))}
          </ul>
        </details>
      )}
      <div className="rc-dialog-actions">
        <button type="button" className="rc-btn rc-btn-outline" onClick={() => ref.current?.close()}>關閉</button>
      </div>
    </dialog>
  );
}
