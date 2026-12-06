import { useEffect, useState } from 'react';
import { apiFetch } from '../api';
import { formatSummaryClock, summaryStateCopy } from '../pages/summaryUtils';

const overlay = {
  position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)', display: 'flex',
  alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: 16,
};
const box = {
  background: '#1a0d1e', border: '1px solid rgba(255,255,255,0.14)', borderRadius: 18,
  padding: 24, width: 'min(640px, 100%)', maxHeight: 'min(80vh, 720px)', display: 'flex',
  flexDirection: 'column', boxSizing: 'border-box',
};

function emptyPoints() {
  return [0, 1, 2].map(() => ({ text: '', startSec: '' }));
}

export default function VideoSummaryModal({ course, video, onClose }) {
  const videoId = video.id || video._id;
  const [summary, setSummary] = useState(null);
  const [draft, setDraft] = useState(emptyPoints());
  const [status, setStatus] = useState('loading');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  function applySummary(next) {
    setSummary(next);
    setDraft(next?.status === 'ready' && next.points?.length
      ? next.points.map((point) => ({ text: point.text, startSec: point.startSec }))
      : emptyPoints());
  }

  useEffect(() => {
    let active = true;
    apiFetch(`/courses/${encodeURIComponent(course._id)}/videos/${encodeURIComponent(videoId)}/summary`)
      .then((response) => { if (active) { applySummary(response.data?.summary); setStatus('ready'); } })
      .catch((reason) => { if (active) { setStatus('error'); setError(reason.message || '無法讀取重點'); } });
    return () => { active = false; };
  }, [course._id, videoId]);

  useEffect(() => {
    const onKey = (event) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  async function generate() {
    setBusy(true);
    setError('');
    try {
      const response = await apiFetch(`/courses/${encodeURIComponent(course._id)}/videos/${encodeURIComponent(videoId)}/summary`, { method: 'POST' });
      applySummary(response.data?.summary);
    } catch (reason) {
      setError(reason.message || '產生失敗');
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    setBusy(true);
    setError('');
    try {
      const response = await apiFetch(`/courses/${encodeURIComponent(course._id)}/videos/${encodeURIComponent(videoId)}/summary`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          points: draft.map((point) => ({ text: point.text, startSec: Number(point.startSec) })),
        }),
      });
      applySummary(response.data?.summary);
    } catch (reason) {
      setError(reason.message || '儲存失敗');
    } finally {
      setBusy(false);
    }
  }

  function updatePoint(index, field, value) {
    setDraft((items) => items.map((item, itemIndex) => (itemIndex === index ? { ...item, [field]: value } : item)));
  }

  const title = video.title || video.fileName || '未命名影片';
  return (
    <div style={overlay} onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-labelledby="video-summary-title" style={box} onClick={(event) => event.stopPropagation()}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, marginBottom: 12 }}>
          <div>
            <h2 id="video-summary-title" style={{ margin: 0, color: '#fff', fontSize: 16 }}>重點整理</h2>
            <div style={{ color: 'rgba(255,255,255,0.55)', fontSize: 12, marginTop: 4 }}>{title}</div>
          </div>
          <button type="button" aria-label="關閉" onClick={onClose} style={{ background: 'none', border: 'none', color: 'rgba(255,255,255,0.7)', fontSize: 20, cursor: 'pointer' }}>×</button>
        </div>
        <div style={{ overflowY: 'auto', minHeight: 0 }}>
          {status === 'loading' && <div style={{ color: 'rgba(255,255,255,0.6)' }}>載入中…</div>}
          {status === 'error' && <div role="alert" style={{ color: '#fb923c' }}>{error}</div>}
          {status === 'ready' && summary?.status !== 'ready' && (
            <div role="status" style={{ color: 'rgba(255,255,255,0.78)', fontSize: 13, marginBottom: 12 }}>
              {summary?.failureMessage || summaryStateCopy(summary?.status)}
            </div>
          )}
          {status === 'ready' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {draft.map((point, index) => (
                <div key={index} style={{ display: 'grid', gridTemplateColumns: '88px 1fr', gap: 8 }}>
                  <input aria-label={`第 ${index + 1} 點時間（秒）`} inputMode="decimal" value={point.startSec} onChange={(event) => updatePoint(index, 'startSec', event.target.value)} style={{ background: 'rgba(255,255,255,0.06)', color: '#fff', border: '1px solid rgba(255,255,255,0.16)', borderRadius: 8, padding: '8px 10px' }} />
                  <input aria-label={`第 ${index + 1} 點內容`} value={point.text} onChange={(event) => updatePoint(index, 'text', event.target.value)} placeholder={point.startSec === '' ? '重點內容' : formatSummaryClock(point.startSec)} style={{ background: 'rgba(255,255,255,0.06)', color: '#fff', border: '1px solid rgba(255,255,255,0.16)', borderRadius: 8, padding: '8px 10px' }} />
                </div>
              ))}
            </div>
          )}
          {error && status === 'ready' && <div role="alert" style={{ color: '#fb923c', marginTop: 10 }}>{error}</div>}
        </div>
        <div style={{ display: 'flex', gap: 8, marginTop: 16 }}>
          <button type="button" className="btn-primary" disabled={busy || status !== 'ready'} onClick={generate} style={{ padding: '8px 14px', fontSize: 12 }}>
            {busy ? '處理中…' : summary?.status === 'ready' ? '重新產生' : '產生重點'}
          </button>
          <button type="button" disabled={busy || status !== 'ready'} onClick={save} style={{ background: 'none', border: '1px solid rgba(255,255,255,0.24)', color: '#fff', borderRadius: 8, padding: '8px 14px', fontSize: 12, cursor: 'pointer' }}>
            儲存修改
          </button>
        </div>
      </div>
    </div>
  );
}
