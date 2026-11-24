import { useRef, useState } from 'react';
import { Ic } from '../components/Icons';
import { editShot } from '../services/shortScript.js';
import { REMOVAL_IMPACT, arrangeShots, formatTimestamp } from '../services/shortScriptTemplate.js';
import { formatShotRange, recutErrorText } from '../services/recutFlow.js';
import { StateChip } from './recutUi';

// 數位分身逐句改稿（2026-11-23 決策 Q1、Q1-1、Q1-1a、Q8）：和原片剪輯一樣一句一句看、一句一句改。
// 每句可看依據、直接改口白與字幕、請 AI 只重寫這一句、移除或加回；移除的句子留在原位。
// 只有確認腳本這一步（editable）能改；核准後要先撤回核准。

const NARRATION_MAX = 80;
const SUBTITLE_MAX = 20;

export default function AvatarShotList({ script, version, editable, busy, onSaved, onRewrite }) {
  const scriptId = String(script._id);
  const { shots } = arrangeShots(version?.payload?.shots || []);
  const issues = new Map((version?.flowCheck?.issues || []).map((issue) => [Number(issue.shotNo), issue.message]));
  const evidenceById = new Map((script.evidence || []).map((item) => [String(item.chunkId), item]));
  const [editing, setEditing] = useState(null); // { shotNo, narration, subtitle }
  const [openBasis, setOpenBasis] = useState(() => new Set());
  const [savingShot, setSavingShot] = useState(null);
  const [lineError, setLineError] = useState(null); // { shotNo, text }
  const locked = busy || savingShot !== null;

  // 依據跳到原片那個時間（決策 Q1）：有本機原片就在這裡播那一段，和原片剪輯聽原音一樣；
  // 沒有本機檔時改開 YouTube 的那個時間點。
  const audioRef = useRef(null);
  const stopAtRef = useRef(null);
  const [playing, setPlaying] = useState(null); // { key, src }
  const [playError, setPlayError] = useState(null); // evidence key
  const stopAudio = () => { audioRef.current?.pause(); stopAtRef.current = null; setPlaying(null); };
  const playEvidence = (key, item) => {
    const audio = audioRef.current;
    if (!audio) return;
    if (playing?.key === key) { stopAudio(); return; }
    setPlayError(null);
    const src = `/api/v1/videos/${encodeURIComponent(item.playback.videoObjectId)}/source`;
    stopAtRef.current = Number(item.endSec) || null;
    setPlaying({ key, src });
    const begin = () => { audio.currentTime = Number(item.startSec) || 0; audio.play().catch(() => { setPlaying(null); setPlayError(key); }); };
    if (audio.getAttribute('src') === src && audio.readyState >= 1) begin();
    else { audio.src = src; audio.addEventListener('loadedmetadata', begin, { once: true }); audio.load(); }
  };
  const onAudioTime = () => {
    const audio = audioRef.current;
    if (audio && stopAtRef.current != null && audio.currentTime >= stopAtRef.current) stopAudio();
  };
  // 上下鍵在句子間移動，停在同一種按鈕（依據、改文字、AI 重寫、移除／加回），和原片剪輯一樣不必一路按 Tab。
  // 已停用或這一句沒有的按鈕會跳過。
  const moveBetweenLines = (event) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const kind = event.target.closest?.('[data-nav]')?.dataset.nav;
    if (!kind) return;
    const all = [...event.currentTarget.querySelectorAll(`[data-nav="${kind}"]`)].filter((el) => !el.disabled);
    const next = all[all.indexOf(event.target.closest('[data-nav]')) + (event.key === 'ArrowDown' ? 1 : -1)];
    if (!next) return;
    event.preventDefault();
    next.focus();
  };
  const youtubeAt = (item) => `https://www.youtube.com/watch?v=${encodeURIComponent(item.playback.youtubeVideoId)}&t=${Math.max(0, Math.floor(Number(item.startSec) || 0))}s`;

  const save = async (shotNo, patch) => {
    setSavingShot(shotNo);
    setLineError(null);
    try {
      await editShot(scriptId, shotNo, patch);
      setEditing(null);
      await onSaved?.();
    } catch (err) {
      setLineError({ shotNo, text: recutErrorText(err) });
    } finally {
      setSavingShot(null);
    }
  };

  const toggleBasis = (shotNo) => setOpenBasis((current) => {
    const next = new Set(current);
    if (next.has(shotNo)) next.delete(shotNo); else next.add(shotNo);
    return next;
  });

  return (
    <>
    <audio ref={audioRef} preload="none" onTimeUpdate={onAudioTime} onEnded={stopAudio}
      onError={() => { if (playing) { setPlayError(playing.key); setPlaying(null); } }} />
    <ol className="rc-script" onKeyDown={moveBetweenLines}>
      {shots.map((shot) => {
        const removed = Boolean(shot.removed);
        const isEditing = editing?.shotNo === shot.shotNo;
        const textId = `${scriptId}-shot-${shot.shotNo}`;
        const basis = shot.basedOn === 'template'
          ? []
          : (shot.basedOn || []).map((id) => evidenceById.get(String(id))).filter(Boolean);
        const issue = !removed && issues.get(Number(shot.shotNo));
        return (
          <li key={shot.shotNo} className="rc-line rc-line-shot" data-role={removed ? 'omitted' : 'kept'}>
            <span className="rc-cut" aria-hidden={removed}>{removed ? '' : formatShotRange(shot.displayRange)}</span>
            <div className="rc-line-body">
              {isEditing ? (
                <div className="rc-shot-editor">
                  <label className="rc-field">
                    <span className="rc-field-label">口白</span>
                    <textarea className="rc-textarea" value={editing.narration} maxLength={NARRATION_MAX} rows={2}
                      onChange={(event) => setEditing({ ...editing, narration: event.target.value })} />
                  </label>
                  <label className="rc-field">
                    <span className="rc-field-label">字幕</span>
                    <input className="rc-textarea" value={editing.subtitle} maxLength={SUBTITLE_MAX}
                      onChange={(event) => setEditing({ ...editing, subtitle: event.target.value })} />
                  </label>
                  <div className="rc-inline">
                    <button type="button" className="rc-btn rc-btn-primary" aria-busy={savingShot === shot.shotNo || undefined}
                      disabled={locked || !editing.narration.trim()}
                      onClick={() => save(shot.shotNo, { narration: editing.narration, subtitle: editing.subtitle })}>儲存</button>
                    <button type="button" className="rc-btn rc-btn-outline" disabled={savingShot === shot.shotNo} onClick={() => setEditing(null)}>取消</button>
                  </div>
                </div>
              ) : (
                <>
                  <p className="rc-line-text" id={textId}>
                    {removed && <span className="rc-visually-hidden">已移除：</span>}
                    {shot.narration}
                  </p>
                  {shot.subtitle && shot.subtitle !== shot.narration && <p className="rc-shot-sub"><span>字幕</span>{shot.subtitle}</p>}
                </>
              )}
              {!isEditing && (
                <span className="rc-line-meta">
                  {basis.length > 0 && (
                    <button type="button" className="rc-time" data-nav="basis" aria-expanded={openBasis.has(shot.shotNo)}
                      aria-describedby={textId} onClick={() => toggleBasis(shot.shotNo)}>依據</button>
                  )}
                  {shot.original && !removed && <StateChip tone="edit">已修改</StateChip>}
                  {removed && <StateChip tone="edit">已移除</StateChip>}
                  {editable && !removed && (
                    <>
                      <button type="button" className="rc-btn-text" data-nav="edit" disabled={locked} aria-describedby={textId}
                        onClick={() => setEditing({ shotNo: shot.shotNo, narration: shot.narration || '', subtitle: shot.subtitle || '' })}>改文字</button>
                      <button type="button" className="rc-btn-text" data-nav="rewrite" disabled={locked} aria-describedby={textId}
                        onClick={() => onRewrite?.(shot, '')}>AI 重寫</button>
                    </>
                  )}
                </span>
              )}
              {openBasis.has(shot.shotNo) && !isEditing && (
                <ul className="rc-basis">
                  {basis.map((item) => {
                    const key = `${shot.shotNo}-${item.chunkId}`;
                    const time = formatTimestamp(item.startSec);
                    const canYoutube = Boolean(item.playback?.youtubeVideoId);
                    return (
                      <li key={item.chunkId}>
                        {item.playback?.local ? (
                          <button type="button" className="rc-time" aria-pressed={playing?.key === key} onClick={() => playEvidence(key, item)}
                            aria-label={`${playing?.key === key ? '停止' : '播放'}原片 ${time}`}>
                            <Ic n="play" s={10} /> 原片 {time}
                          </button>
                        ) : canYoutube ? (
                          <a className="rc-time" href={youtubeAt(item)} target="_blank" rel="noopener noreferrer" aria-label={`在 YouTube 開啟原片 ${time}`}>
                            <Ic n="play" s={10} /> 原片 {time}
                          </a>
                        ) : <span className="rc-cut-label">{time}</span>}
                        {' '}{item.rawText}
                        {playError === key && (
                          <span className="rc-line-error" role="alert">
                            {' '}原片暫時無法播放{canYoutube && <>，<a href={youtubeAt(item)} target="_blank" rel="noopener noreferrer">改到 YouTube 看</a></>}
                          </span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
              {removed && REMOVAL_IMPACT[shot.arcRole] && <p className="rc-reason">{REMOVAL_IMPACT[shot.arcRole]}</p>}
              {issue && (
                <p className="rc-line-error">
                  {issue}{' '}
                  {editable && <button type="button" className="rc-btn-text" disabled={locked} onClick={() => onRewrite?.(shot, issue)}>AI 重寫這一句</button>}
                </p>
              )}
              {lineError?.shotNo === shot.shotNo && <p className="rc-line-error" role="alert">{lineError.text}</p>}
            </div>
            {editable && !isEditing && (
              <button type="button" className="rc-btn-text rc-line-toggle" data-nav="toggle" data-act={removed ? 'add' : 'remove'}
                aria-disabled={locked ? 'true' : undefined} aria-label={`${removed ? '加回' : '移除'}：${shot.narration}`}
                onClick={locked ? undefined : () => save(shot.shotNo, { removed: !removed })}>
                {removed ? '加回' : '移除'}
              </button>
            )}
          </li>
        );
      })}
    </ol>
    </>
  );
}
