import { useCallback, useEffect, useState } from 'react';
import { Ic } from '../components/Icons';
import { apiFetch } from '../api';
import {
  createRecutWorker,
  getShortAsset,
  listRecutManualActions,
  listRecutWorkers,
  revokeRecutWorker,
  setRecutWorkerAccepting,
  workerState,
  youtubeStudioUrl,
} from '../services/recutOps';

const TITLE = { fontFamily: "'Space Grotesk',sans-serif", fontSize: 14, fontWeight: 700, color: '#fff', margin: 0 };
const MUTED = { color: 'rgba(255,255,255,0.5)', fontSize: 12, lineHeight: 1.6 };
const SMALL_BTN = { borderRadius: 8, padding: '5px 10px', fontSize: 11, cursor: 'pointer', whiteSpace: 'nowrap' };
const GHOST_BTN = { ...SMALL_BTN, background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.16)', color: 'rgba(255,255,255,0.86)' };
const DANGER_BTN = { ...SMALL_BTN, background: 'none', border: '1px solid rgba(220,38,38,0.5)', color: '#fca5a5' };

function formatDateTime(value) {
  return value ? new Date(value).toLocaleString('zh-TW', { hour12: false }) : '—';
}

function Message({ message }) {
  if (!message) return null;
  return (
    <div role={message.tone === 'error' ? 'alert' : 'status'}
      style={{ fontSize: 12, lineHeight: 1.6, marginTop: 8, color: message.tone === 'error' ? '#fb923c' : '#86efac' }}>
      {message.text}
    </div>
  );
}

// 剪片工作機：查看狀態、新增（金鑰只顯示一次）、暫停／恢復接單、撤銷。
function WorkersSection() {
  const [workers, setWorkers] = useState(null);
  const [message, setMessage] = useState(null);
  const [busyId, setBusyId] = useState('');
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [newKey, setNewKey] = useState(null);
  const [revoking, setRevoking] = useState(null);

  const load = useCallback(() => listRecutWorkers()
    .then((items) => { setWorkers(items); })
    .catch((error) => { setWorkers([]); setMessage({ tone: 'error', text: error.message || '工作機清單載入失敗。' }); }), []);

  useEffect(() => { void load(); }, [load]);

  const replace = (worker) => setWorkers((current) => (current || []).map((item) => (item.id === worker.id ? worker : item)));

  async function toggleAccepting(worker) {
    setBusyId(worker.id);
    setMessage(null);
    try {
      replace(await setRecutWorkerAccepting(worker.id, !worker.accepting));
      setMessage({ tone: 'ok', text: `「${worker.name}」已${worker.accepting ? '暫停接單' : '恢復接單'}。` });
    } catch (error) {
      setMessage({ tone: 'error', text: error.message || '更新失敗。' });
    } finally {
      setBusyId('');
    }
  }

  async function confirmRevoke() {
    const worker = revoking;
    setBusyId(worker.id);
    setMessage(null);
    try {
      replace(await revokeRecutWorker(worker.id));
      setMessage({ tone: 'ok', text: `「${worker.name}」的金鑰已撤銷。` });
    } catch (error) {
      setMessage({ tone: 'error', text: error.message || '撤銷失敗。' });
    } finally {
      setBusyId('');
      setRevoking(null);
    }
  }

  async function create(event) {
    event.preventDefault();
    if (!name.trim()) return;
    setCreating(true);
    setMessage(null);
    try {
      const worker = await createRecutWorker(name.trim());
      setNewKey({ name: worker.name, key: worker.key });
      setName('');
      await load();
    } catch (error) {
      setMessage({ tone: 'error', text: error.message || '新增工作機失敗。' });
    } finally {
      setCreating(false);
    }
  }

  async function copyKey() {
    try {
      await navigator.clipboard.writeText(newKey.key);
      setMessage({ tone: 'ok', text: '金鑰已複製。' });
    } catch {
      setMessage({ tone: 'error', text: '無法自動複製，請手動選取金鑰。' });
    }
  }

  return (
    <section className="card" style={{ padding: 20 }} aria-labelledby="ops-workers-title">
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap', marginBottom: 6 }}>
        <h2 id="ops-workers-title" style={TITLE}>剪片工作機</h2>
        <span style={MUTED}>原片剪輯的短片由這些電腦製作。</span>
        <button type="button" onClick={() => void load()} style={{ ...GHOST_BTN, marginLeft: 'auto' }}><Ic n="sync" s={11} /> 重新整理</button>
      </div>

      <form onSubmit={create} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', margin: '10px 0 14px' }}>
        <input aria-label="工作機名稱" className="ff-input" placeholder="新工作機名稱，例如：教室 A 電腦" value={name} maxLength={120}
          onChange={(event) => setName(event.target.value)} disabled={creating} style={{ width: 'min(320px, 100%)', fontSize: 12 }} />
        <button type="submit" className="btn-primary" disabled={creating || !name.trim()} style={{ padding: '8px 16px', fontSize: 12 }}>
          <Ic n="plus" s={12} /> {creating ? '新增中...' : '新增工作機'}
        </button>
      </form>

      {newKey && (
        <div role="status" style={{ padding: '12px 14px', borderRadius: 10, background: 'rgba(250,204,21,0.08)', border: '1px solid rgba(250,204,21,0.3)', marginBottom: 14 }}>
          <div style={{ fontSize: 12, color: '#fde68a', marginBottom: 6 }}>「{newKey.name}」的金鑰只會顯示這一次，請立即複製並設定到工作機上。</div>
          <code style={{ display: 'block', fontSize: 12, color: '#fff', wordBreak: 'break-all', userSelect: 'all', marginBottom: 8 }}>{newKey.key}</code>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" onClick={copyKey} style={GHOST_BTN}><Ic n="copy" s={11} /> 複製金鑰</button>
            <button type="button" onClick={() => setNewKey(null)} style={GHOST_BTN}>我已保存，關閉</button>
          </div>
        </div>
      )}

      {workers === null ? (
        <div style={MUTED}>載入中...</div>
      ) : workers.length === 0 ? (
        <div style={MUTED}>還沒有工作機。</div>
      ) : (
        <div className="ff-tbl-wrap">
          <table className="ff-tbl">
            <thead><tr><th>名稱</th><th>狀態</th><th>目前工作</th><th>最後連線</th><th /></tr></thead>
            <tbody>
              {workers.map((worker) => {
                const state = workerState(worker);
                return (
                  <tr key={worker.id}>
                    <td style={{ color: '#fff', fontSize: 13 }}>{worker.name}</td>
                    <td><span className={`badge ${state.cls}`}>{state.label}</span></td>
                    <td style={{ fontSize: 12, color: 'rgba(255,255,255,0.6)' }}>{worker.activeJobId ? <code>{worker.activeJobId}</code> : '—'}</td>
                    <td style={{ fontSize: 12, color: 'rgba(255,255,255,0.6)', whiteSpace: 'nowrap' }}>{formatDateTime(worker.lastSeenAt)}</td>
                    <td>
                      {worker.isActive && (
                        <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                          <button type="button" onClick={() => toggleAccepting(worker)} disabled={busyId === worker.id} style={GHOST_BTN}>
                            {worker.accepting ? '暫停接單' : '恢復接單'}
                          </button>
                          <button type="button" onClick={() => setRevoking(worker)} disabled={busyId === worker.id} style={DANGER_BTN}>撤銷</button>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <Message message={message} />

      {revoking && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.65)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: 20 }} onClick={() => setRevoking(null)}>
          <div role="dialog" aria-modal="true" aria-labelledby="ops-revoke-title" onClick={(event) => event.stopPropagation()}
            style={{ background: '#1a0d1e', border: '1px solid rgba(255,255,255,0.1)', borderRadius: 18, padding: 24, width: 'min(400px, 100%)' }}>
            <h3 id="ops-revoke-title" style={{ ...TITLE, fontSize: 15, marginBottom: 10 }}>撤銷「{revoking.name}」？</h3>
            <p style={{ ...MUTED, fontSize: 13, color: 'rgba(255,255,255,0.75)' }}>撤銷後這台工作機的金鑰永久失效，無法恢復；要再使用同一台電腦需新增工作機取得新金鑰。</p>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, marginTop: 18 }}>
              <button type="button" onClick={() => setRevoking(null)} style={GHOST_BTN} autoFocus>取消</button>
              <button type="button" onClick={confirmRevoke} disabled={busyId === revoking.id} style={{ ...SMALL_BTN, background: '#dc2626', border: 'none', color: '#fff' }}>
                {busyId === revoking.id ? '撤銷中...' : '確認撤銷'}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

// 授權撤回後系統沒能把 YouTube 影片改成私人：列出待辦，管理員到 YouTube Studio 手動改。
function ManualActionsSection() {
  const [actions, setActions] = useState(null);
  const [assets, setAssets] = useState({});
  const [courses, setCourses] = useState({});
  const [message, setMessage] = useState(null);

  const load = useCallback(() => Promise.all([listRecutManualActions(), apiFetch('/courses').catch(() => null)])
    .then(async ([list, courseRes]) => {
      setActions(list);
      setCourses(Object.fromEntries((courseRes?.data?.courses || []).map((course) => [String(course._id), course.title])));
      const ids = [...new Set(list.map((action) => action.assetId).filter(Boolean))];
      const details = await Promise.all(ids.map((id) => getShortAsset(id).then((asset) => [id, asset]).catch(() => [id, null])));
      setAssets(Object.fromEntries(details));
    })
    .catch((error) => {
      setActions([]);
      setMessage({ tone: 'error', text: error.message || '待辦清單載入失敗。' });
    }), []);

  useEffect(() => { void load(); }, [load]);

  return (
    <section className="card" style={{ padding: 20 }} aria-labelledby="ops-manual-title">
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap', marginBottom: 6 }}>
        <h2 id="ops-manual-title" style={TITLE}>授權撤回：待手動下架</h2>
        {actions?.length > 0 && <span className="badge br">{actions.length}</span>}
        <button type="button" onClick={() => { setMessage(null); void load(); }} style={{ ...GHOST_BTN, marginLeft: 'auto' }}><Ic n="sync" s={11} /> 重新整理</button>
      </div>
      <p style={{ ...MUTED, margin: '0 0 12px' }}>教師撤回授權後，這些短片已從站內下架，但系統沒能把 YouTube 影片改為私人。請到 YouTube Studio 手動改為私人，系統下次檢查成功後會自動移出清單。</p>
      {actions === null ? (
        <div style={MUTED}>載入中...</div>
      ) : actions.length === 0 ? (
        <div style={MUTED}>目前沒有需要手動處理的短片。</div>
      ) : (
        <div className="ff-tbl-wrap">
          <table className="ff-tbl">
            <thead><tr><th>短片</th><th>課程</th><th>嘗試次數</th><th>失敗時間</th><th /></tr></thead>
            <tbody>
              {actions.map((action) => {
                const asset = assets[action.assetId];
                const studio = youtubeStudioUrl(asset?.youtubeVideoId);
                return (
                  <tr key={action.id}>
                    <td>
                      <div style={{ fontSize: 13, color: '#fff' }}>{asset?.title || '（無法讀取標題）'}</div>
                      <div style={{ fontSize: 11, color: 'rgba(255,255,255,0.4)' }}>{action.errorCode || '轉私人失敗'}</div>
                    </td>
                    <td style={{ fontSize: 12, color: 'rgba(255,255,255,0.7)' }}>{courses[action.courseId] || asset?.course?.title || '—'}</td>
                    <td style={{ fontSize: 12, color: 'rgba(255,255,255,0.7)' }}>{action.attempts ?? '—'}</td>
                    <td style={{ fontSize: 12, color: 'rgba(255,255,255,0.6)', whiteSpace: 'nowrap' }}>{formatDateTime(action.failedAt)}</td>
                    <td style={{ textAlign: 'right' }}>
                      {studio ? (
                        <a href={studio} target="_blank" rel="noreferrer" style={{ ...GHOST_BTN, textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                          <Ic n="link" s={11} /> 到 YouTube Studio
                        </a>
                      ) : <span style={MUTED}>沒有 YouTube 影片</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <Message message={message} />
    </section>
  );
}

export default function AdminShortOps() {
  return (
    <div className="fu scrl" style={{ padding: 26, height: '100%', display: 'grid', gap: 18, alignContent: 'start' }}>
      <ManualActionsSection />
      <WorkersSection />
    </div>
  );
}
