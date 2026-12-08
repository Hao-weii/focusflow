import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../api';
import { quizStateCopy } from '../pages/quizUtils';

const overlay = {
  position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)', display: 'flex',
  alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: 16,
};
const box = {
  background: '#1a0d1e', border: '1px solid rgba(255,255,255,0.14)', borderRadius: 18,
  padding: 24, width: 'min(720px, 100%)', maxHeight: 'min(86vh, 820px)', display: 'flex',
  flexDirection: 'column', boxSizing: 'border-box', color: 'rgba(255,255,255,0.88)',
};
const field = {
  background: 'rgba(255,255,255,0.06)', color: '#fff', border: '1px solid rgba(255,255,255,0.16)',
  borderRadius: 8, padding: '8px 10px', width: '100%', boxSizing: 'border-box',
};

function toDraft(item) {
  const options = [...(item.options || [])];
  while (options.length < 4) options.push('');
  return {
    id: item.id,
    question: item.question || '',
    options: options.slice(0, 4),
    correctIndex: Number.isInteger(item.correctIndex) ? item.correctIndex : 0,
    explanation: item.explanation || '',
    startSec: item.startSec ?? '',
  };
}

function payloadOf(draft) {
  const options = draft.options.map((option) => option.trim()).filter(Boolean);
  return {
    question: draft.question.trim(),
    options,
    correctIndex: Math.min(draft.correctIndex, Math.max(options.length - 1, 0)),
    explanation: draft.explanation.trim(),
    startSec: Number(draft.startSec),
  };
}

export default function VideoQuizModal({ course, video, onClose }) {
  const videoId = video.id || video._id;
  const [quiz, setQuiz] = useState(null);
  const [drafts, setDrafts] = useState([]);
  const [status, setStatus] = useState('loading');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const applyQuiz = useCallback((next) => {
    setQuiz(next);
    setDrafts((next?.items || []).map(toDraft));
  }, []);

  useEffect(() => {
    let active = true;
    apiFetch(`/courses/${encodeURIComponent(course._id)}/videos/${encodeURIComponent(videoId)}/quiz`)
      .then((response) => { if (active) { applyQuiz(response.data?.quiz); setStatus('ready'); } })
      .catch((reason) => { if (active) { setStatus('error'); setError(reason.message || '無法讀取測驗'); } });
    return () => { active = false; };
  }, [applyQuiz, course._id, videoId]);

  useEffect(() => {
    const onKey = (event) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  async function generate() {
    setBusy(true);
    setError('');
    try {
      const response = await apiFetch(`/courses/${encodeURIComponent(course._id)}/videos/${encodeURIComponent(videoId)}/quiz`, { method: 'POST' });
      applyQuiz(response.data?.quiz);
    } catch (reason) {
      setError(reason.message || '產生失敗');
    } finally {
      setBusy(false);
    }
  }

  async function save(draft) {
    const body = payloadOf(draft);
    if (body.options.length < 2 || !body.question || !body.explanation || !Number.isFinite(body.startSec)) {
      setError('每一題都要有題目、至少兩個選項、正確答案、解釋和時間。');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const response = await apiFetch(
        `/courses/${encodeURIComponent(course._id)}/videos/${encodeURIComponent(videoId)}/quiz/items/${encodeURIComponent(draft.id)}`,
        { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      );
      applyQuiz(response.data?.quiz);
    } catch (reason) {
      setError(reason.message || '儲存失敗');
    } finally {
      setBusy(false);
    }
  }

  async function remove(draft) {
    setBusy(true);
    setError('');
    try {
      const response = await apiFetch(
        `/courses/${encodeURIComponent(course._id)}/videos/${encodeURIComponent(videoId)}/quiz/items/${encodeURIComponent(draft.id)}`,
        { method: 'DELETE' },
      );
      applyQuiz(response.data?.quiz);
    } catch (reason) {
      setError(reason.message || '刪除失敗');
    } finally {
      setBusy(false);
    }
  }

  async function publish() {
    setBusy(true);
    setError('');
    try {
      const response = await apiFetch(`/courses/${encodeURIComponent(course._id)}/videos/${encodeURIComponent(videoId)}/quiz/publish`, { method: 'POST' });
      applyQuiz(response.data?.quiz);
    } catch (reason) {
      setError(reason.message || '發布失敗');
    } finally {
      setBusy(false);
    }
  }

  function updateDraft(id, patch) {
    setDrafts((items) => items.map((item) => (item.id === id ? { ...item, ...patch } : item)));
  }

  const title = video.title || video.fileName || '未命名影片';
  const canPublish = quiz?.status === 'draft' && drafts.length > 0;
  return (
    <div style={overlay} onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-labelledby="video-quiz-title" style={box} onClick={(event) => event.stopPropagation()}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
          <div>
            <h2 id="video-quiz-title" style={{ margin: 0, color: '#fff', fontSize: 16 }}>選擇題</h2>
            <div style={{ color: 'rgba(255,255,255,0.55)', fontSize: 12, marginTop: 4 }}>{title}</div>
          </div>
          <button type="button" aria-label="關閉" onClick={onClose} style={{ background: 'none', border: 'none', color: 'rgba(255,255,255,0.7)', fontSize: 20, cursor: 'pointer' }}>×</button>
        </div>
        <div style={{ overflowY: 'auto', minHeight: 0, marginTop: 12 }}>
          {status === 'loading' && <div>載入中…</div>}
          {status === 'error' && <div role="alert" style={{ color: '#fb923c' }}>{error}</div>}
          {status === 'ready' && (
            <div role="status" style={{ fontSize: 13, marginBottom: 12 }}>
              {quiz?.failureMessage || quizStateCopy(quiz?.status)}
            </div>
          )}
          {status === 'ready' && drafts.map((draft, index) => (
            <div key={draft.id} style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 16 }}>
              <input aria-label={`第 ${index + 1} 題題目`} value={draft.question} onChange={(event) => updateDraft(draft.id, { question: event.target.value })} style={field} />
              {draft.options.map((option, optionIndex) => (
                <input key={optionIndex} aria-label={`第 ${index + 1} 題選項 ${optionIndex + 1}`} value={option} onChange={(event) => {
                  const options = draft.options.slice();
                  options[optionIndex] = event.target.value;
                  updateDraft(draft.id, { options });
                }} style={field} />
              ))}
              <label style={{ fontSize: 12 }}>
                正確答案
                <select aria-label={`第 ${index + 1} 題正確答案`} value={draft.correctIndex} onChange={(event) => updateDraft(draft.id, { correctIndex: Number(event.target.value) })} style={{ ...field, marginTop: 4 }}>
                  {draft.options.map((option, optionIndex) => (
                    <option key={optionIndex} value={optionIndex}>{option || `選項 ${optionIndex + 1}`}</option>
                  ))}
                </select>
              </label>
              <input aria-label={`第 ${index + 1} 題解釋`} value={draft.explanation} onChange={(event) => updateDraft(draft.id, { explanation: event.target.value })} style={field} />
              <input aria-label={`第 ${index + 1} 題時間（秒）`} inputMode="decimal" value={draft.startSec} onChange={(event) => updateDraft(draft.id, { startSec: event.target.value })} style={field} />
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="button" disabled={busy} onClick={() => save(draft)} style={{ background: 'none', border: '1px solid rgba(255,255,255,0.24)', color: '#fff', borderRadius: 8, padding: '8px 14px', fontSize: 12, cursor: 'pointer' }}>儲存這題</button>
                <button type="button" disabled={busy} onClick={() => remove(draft)} style={{ background: 'none', border: '1px solid rgba(255,255,255,0.24)', color: '#fff', borderRadius: 8, padding: '8px 14px', fontSize: 12, cursor: 'pointer' }}>刪除這題</button>
              </div>
            </div>
          ))}
          {error && status === 'ready' && <div role="alert" style={{ color: '#fb923c' }}>{error}</div>}
        </div>
        <div style={{ display: 'flex', gap: 8, marginTop: 16 }}>
          <button type="button" className="btn-primary" disabled={busy || status !== 'ready'} onClick={generate} style={{ padding: '8px 14px', fontSize: 12 }}>
            {busy ? '處理中…' : quiz?.items?.length ? '重新產生' : '產生測驗'}
          </button>
          <button type="button" disabled={!canPublish || busy} onClick={publish} style={{ background: 'none', border: '1px solid rgba(255,255,255,0.24)', color: '#fff', borderRadius: 8, padding: '8px 14px', fontSize: 12, cursor: canPublish ? 'pointer' : 'default' }}>
            {quiz?.status === 'published' ? '已發布' : '發布'}
          </button>
        </div>
      </div>
    </div>
  );
}
