import { useEffect, useRef, useState } from 'react';
import { Ic } from '../components/Icons';
import useCompactLayout from '../hooks/useCompactLayout';
import useVisiblePolling from '../hooks/useVisiblePolling';
import { FEEDBACK_TYPES, cancelGeneration, checkFlow, generateVersion, latestVersion, retryAssetUpload, reviewScript, rewriteShot, uploadAsset } from '../services/shortScript.js';
import { findScriptAsset } from '../services/shortScriptStatus.js';
import { SHORT_TOTAL_WARN_SEC, arrangeShots, renderScriptMarkdown } from '../services/shortScriptTemplate.js';
import { getReviewErrorMessage, submitReviewAndReadback, validateRejectionReasons } from '../services/videoReview.js';
import { AVATAR_STEPS, canChangeShort, describeAvatar, recutErrorText } from '../services/recutFlow.js';
import AvatarShotList from './AvatarShotList';
import { setProductionMode } from '../services/recut.js';
import { formatFileSize, validateVideoFile } from './teacherUploadUtils';
import { ConfirmDialog, FlowStrip, HelpTip, PrimaryAction, RejectReasonFields, SheetDialog, StateChip, StatusCard } from './recutUi';

// 數位分身短片的審閱畫面（UX-24）：和原片剪輯同樣三步——確認腳本（核准）→ 製作短片（教授在地端做好後傳回）
// → 確認成品後上架。版面與 recut 相同：中欄問題、流程列與內容，右欄（手機為底部固定列）唯一的主要按鈕。

const YT_ORIGIN = 'https://www.youtube.com';
const BUSY_TEXT = {
  generating: '正在產生腳本',
  uploading: '影片傳送中',
  upload_waiting: '等待上傳',
  upload_needs_admin: '等管理員確認上傳',
  approved_waiting_upload: '已核准，影片傳完就上架',
};

export default function AvatarWorkspace({ script, assets, onChanged, onReturnTopic, onNext, nextLabel }) {
  const scriptId = String(script._id);
  const compact = useCompactLayout();
  const info = describeAvatar(script, assets);
  const version = latestVersion(script);
  const asset = findScriptAsset(scriptId, assets);
  const [pending, setPending] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [mode, setMode] = useState(null); // 'regenerate' | 'reject'
  const [feedbackType, setFeedbackType] = useState(FEEDBACK_TYPES[0].value);
  const [feedback, setFeedback] = useState('');
  const [rejectCodes, setRejectCodes] = useState(() => new Set());
  const [rejectNote, setRejectNote] = useState('');
  const [noteTouched, setNoteTouched] = useState(false);
  const [file, setFile] = useState(null);
  const [consentConfirmed, setConsentConfirmed] = useState(false);
  const [dismissOpen, setDismissOpen] = useState(false);
  const [switchOpen, setSwitchOpen] = useState(false);
  const [withdrawOpen, setWithdrawOpen] = useState(false);
  const fileRef = useRef(null);
  const headingRef = useRef(null);
  const [announcement, setAnnouncement] = useState('');
  // 換步驟時原本的主要按鈕會消失；焦點若掉到頁面本身，移回標題並念出新步驟。
  const previousStateRef = useRef(info.state);
  useEffect(() => {
    if (previousStateRef.current === info.state) return;
    previousStateRef.current = info.state;
    setAnnouncement(info.label);
    const active = document.activeElement;
    if (!active || active === document.body) headingRef.current?.focus();
  }, [info.state, info.label]);

  const run = async (name, action, describe = recutErrorText) => {
    setPending(name);
    setError('');
    setNotice('');
    try {
      await action();
      await onChanged?.();
    } catch (err) {
      setError(describe(err));
    } finally {
      setPending('');
    }
  };

  const generate = () => run('generate', () => generateVersion(scriptId));
  const cancel = () => run('cancel', () => cancelGeneration(scriptId));
  const regenerate = () => run('regenerate', async () => {
    if (script.status === 'generated') await reviewScript(scriptId, { decision: 'request_changes', feedback: feedback.trim() || undefined, feedbackType });
    await generateVersion(scriptId);
    setMode(null);
    setFeedback('');
  });
  // 改過句子還沒檢查時，先檢查前後句接不接得上（Q1-1a）：都接得上就直接核准；有問題就停下、標在句子下方，
  // 老師可以修改，或再按一次照樣核准。
  const approve = () => run('approve_script', async () => {
    if (version?.edited && !version?.flowCheck) {
      const checked = await checkFlow(scriptId);
      const issues = latestVersion(checked)?.flowCheck?.issues || [];
      if (issues.length) {
        setNotice(`有 ${issues.length} 處前後句可能接不上，已標在句子下方。`);
        return;
      }
    }
    await reviewScript(scriptId, { decision: 'approve_script' });
  });
  const [rewriting, setRewriting] = useState(null); // { shot, note }
  const rewrite = () => run('rewrite', async () => {
    await rewriteShot(scriptId, rewriting.shot.shotNo, rewriting.note.trim());
    setRewriting(null);
  });
  // 影片傳回前可撤回核准回去改腳本；教授可能已經開始做，由團隊通知停手（UX-28 不記交接）。
  const withdraw = () => run('withdraw', async () => {
    await reviewScript(scriptId, { decision: 'withdraw_approval' });
    setWithdrawOpen(false);
  });
  const dismiss = () => run('dismiss', async () => {
    await reviewScript(scriptId, { decision: 'dismiss' });
    setDismissOpen(false);
  });
  // 換產片方式與恢復（UX-26）：完成後上層重新載入，改顯示原片剪輯工作區或回到原本進度。
  const switchToRecut = () => run('switchMode', async () => {
    await setProductionMode(scriptId, 'recut');
    setSwitchOpen(false);
  });
  const restore = () => run('reopen', () => reviewScript(scriptId, { decision: 'restore' }));
  // 視覺隱喻不給老師選，下載給教授的腳本固定用第一個（決策 Q9-1、Q9-2）。
  const markdown = version ? renderScriptMarkdown(script, version) : '';
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(markdown);
      setNotice('已複製腳本');
      setError('');
    } catch {
      setError('瀏覽器不允許複製，請改用下載。');
    }
  };
  const download = () => {
    const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `${script.topic || '短片腳本'}.md`;
    document.body.append(link);
    link.click();
    link.remove();
    // 立刻收回網址會讓部分瀏覽器存成沒有副檔名的「download」，等下載開始後再收。
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const [dragging, setDragging] = useState(false);
  const takeFile = (picked) => {
    if (!picked) return;
    const invalid = validateVideoFile(picked);
    if (invalid) { setError(invalid); setFile(null); return; }
    setError('');
    setFile(picked);
  };
  const pickFile = (event) => takeFile(event.target.files?.[0]);
  const dropFile = (event) => {
    event.preventDefault();
    setDragging(false);
    if (pending !== 'upload') takeFile(event.dataTransfer.files?.[0]);
  };
  const upload = () => run('upload', async () => {
    await uploadAsset(scriptId, { file, title: script.topic, versionNo: version.versionNo });
    setFile(null);
    setConsentConfirmed(false);
    if (fileRef.current) fileRef.current.value = '';
  });
  const retry = () => run('retry', () => retryAssetUpload(asset.id));

  const rejectReasons = [...rejectCodes].map((code) => ({ code, ...(code === 'other' ? { note: rejectNote.trim() } : {}) }));
  const rejectProblem = rejectCodes.size ? validateRejectionReasons(rejectReasons) : '請選擇退回原因';
  const review = (status) => run(status === 'approved' ? 'approve' : 'reject', async () => {
    await submitReviewAndReadback({ shortAssetId: asset.id, status, expectedGenerationVersion: asset.generationVersion,
      ...(status === 'rejected' ? { reasons: rejectReasons } : {}) });
    setMode(null);
    setRejectCodes(new Set());
    setRejectNote(''); setNoteTouched(false);
  }, getReviewErrorMessage);

  // 傳送中、等管理員、等 YouTube 處理完成時定時重新讀取（分頁在背景時暫停），畫面會自己換到下一步。
  const waitingOutside = Boolean(BUSY_TEXT[info.state]) || (info.state === 'in_review' && !asset?.youtubeVideoId);
  useVisiblePolling(() => { onChanged?.()?.catch?.(() => {}); }, 8000, waitingOutside);

  const scriptStage = ['to_generate', 'to_approve', 'changes_requested', 'generate_failed'].includes(info.state);
  const uploadStage = ['to_film', 'asset_rejected'].includes(info.state);
  const reviewStage = info.state === 'in_review';
  // 已核准的腳本要先撤回核准才能重新產生（後端也會擋）。
  const canRevise = version && scriptStage;
  const canWithdraw = uploadStage && script.status === 'script_approved';

  const modeAction = mode === 'regenerate'
    ? { label: '重新產生', onClick: regenerate, busy: pending === 'regenerate' }
    : mode === 'reject' ? { label: '送出退回', onClick: () => review('rejected'), busy: pending === 'reject', disabled: Boolean(rejectProblem), reason: rejectProblem } : null;
  // 原因一律放在面板裡選（手機從底部升起、電腦置中），這一步的主要按鈕不會被換掉。
  let primary = null;
  if (info.state === 'dismissed') primary = { label: '恢復', onClick: restore, busy: pending === 'reopen' };
  else if (info.state === 'to_generate') primary = { label: '產生腳本', onClick: generate, busy: pending === 'generate' };
  else if (info.state === 'to_approve') {
    const flowIssues = version?.flowCheck?.issues?.length || 0;
    primary = version?.edited && !version?.flowCheck
      ? { label: '檢查並核准', hint: '先檢查改過的句子接不接得上，都沒問題就核准', onClick: approve, busy: pending === 'approve_script' }
      : { label: flowIssues ? '仍要核准' : '核准腳本', hint: flowIssues ? `還有 ${flowIssues} 處前後句可能接不上` : '核准後交給教授製作', onClick: approve, busy: pending === 'approve_script' };
  }
  else if (['changes_requested', 'generate_failed'].includes(info.state)) primary = { label: '重新產生', onClick: generate, busy: pending === 'generate' };
  // 傳回影片這一步的動作在腳本下方的「傳回做好的影片」卡片裡（照順序：先看腳本、做影片，再傳回），標題列不放按鈕。
  else if (info.state === 'upload_failed' && asset?.upload?.retrySafe) primary = { label: '重試上傳', onClick: retry, busy: pending === 'retry' };
  else if (reviewStage) primary = { label: '核准上架', hint: '學生短片牆會看到', onClick: () => review('approved'), busy: pending === 'approve', disabled: !asset?.youtubeVideoId, reason: '影片還在上傳，完成後才能觀看' };

  // 選好影片後的檔名與同意確認（AI 標示由系統上傳時壓上，UX-28）：電腦在右欄主要按鈕上方；手機放在主欄，底部列只留主要按鈕，不遮住腳本。
  const uploadChecks = uploadStage && file ? (
    <div className="rc-upload">
      <p className="rc-upload-file">
        <span>{file.name}（{formatFileSize(file.size)}）</span>
        <button type="button" className="rc-btn-text" onClick={() => fileRef.current?.click()} disabled={pending === 'upload'}>換一支</button>
      </p>
      <label className="rc-check">
        <input type="checkbox" checked={consentConfirmed} onChange={(event) => setConsentConfirmed(event.target.checked)} />
        <span className="rc-check-body"><strong>我已簽署數位分身書面同意書</strong><span>寫明用途、範圍、期限，並可撤回</span></span>
      </label>
    </div>
  ) : null;

  const actionBlock = (
    <div className={compact ? 'rc-dock' : 'rc-head-actions'} data-rc-actions>
      <div className="rc-actions">
        {primary && <PrimaryAction {...primary} />}
        {info.state === 'generating' && (
          <button type="button" className="rc-btn rc-btn-outline rc-btn-block" disabled={Boolean(pending)} onClick={cancel}>
            {pending === 'cancel' ? '正在取消' : '取消'}
          </button>
        )}
        {reviewStage && (
          <button type="button" className="rc-btn rc-btn-outline rc-btn-block" disabled={Boolean(pending)}
            onClick={() => { setMode('reject'); setRejectCodes(new Set()); setRejectNote(''); setNoteTouched(false); }}>
            退回
          </button>
        )}
        {['approved_waiting_upload', 'published'].includes(info.state) && (
          <p className="rc-done" role="status" data-done={info.state === 'published' ? 'true' : undefined}>
            <span aria-hidden="true"><Ic n={info.state === 'published' ? 'checkCircle' : 'hourglass'} s={18} /></span>
            {info.state === 'published' ? '已上架，學生看得到' : '已核准，影片上傳完成後自動上架'}
          </p>
        )}
        {onNext && !primary && !uploadStage && (
          <button type="button" className="rc-btn rc-btn-outline rc-btn-block rc-next" title={nextLabel || undefined} onClick={onNext}>{nextLabel || '下一支'}</button>
        )}
        {error && <p className="rc-error" role="alert">{error}</p>}
        {notice && <p className="rc-reason" role="status">{notice}</p>}
      </div>
    </div>
  );

  const regenerateFields = (
    <>
      <fieldset className="rc-fieldset">
        <legend className="rc-visually-hidden">哪裡要改</legend>
        <div className="rc-pills">
          {FEEDBACK_TYPES.map((type) => (
            <label key={type.value} className="rc-pill">
              <input type="radio" name={`fb-${scriptId}`} checked={feedbackType === type.value} onChange={() => setFeedbackType(type.value)} />
              {type.label}
            </label>
          ))}
        </div>
      </fieldset>
      <label className="rc-field">
        <span className="rc-field-label">補充（選填）</span>
        <textarea className="rc-textarea" value={feedback} maxLength={500} onChange={(event) => setFeedback(event.target.value)} />
      </label>
    </>
  );
  const rejectFields = (
    <RejectReasonFields codes={rejectCodes} onCodesChange={setRejectCodes} note={rejectNote} onNoteChange={setRejectNote}
      noteTouched={noteTouched} onNoteTouched={setNoteTouched} />
  );

  const changeable = canChangeShort(info);
  const switchButton = (
    <button type="button" className="rc-tool-btn" disabled={Boolean(pending)} onClick={() => setSwitchOpen(true)}><Ic n="film" s={15} />改用原片剪輯</button>
  );
  const dismissButton = (
    <button type="button" className="rc-tool-btn rc-tool-danger" disabled={Boolean(pending)} onClick={() => setDismissOpen(true)}><Ic n="ban" s={15} />不做這支</button>
  );

  const sidePanels = (
    <>
      {canRevise && !(version?.payload?.shots || []).length && (
        <details className="rc-panel rc-more">
          <summary>重新產生或不做這支</summary>
          <div className="rc-more-body">
            <button type="button" className="rc-btn rc-btn-outline rc-btn-block" disabled={Boolean(pending)} onClick={() => setMode('regenerate')}>重新產生腳本</button>
            <button type="button" className="rc-btn-text rc-self-start" onClick={() => setDismissOpen(true)}>不做這支</button>
          </div>
        </details>
      )}
    </>
  );

  const showAsset = reviewStage || info.state === 'published' || info.state === 'approved_waiting_upload';
  const shots = version?.payload?.shots || [];
  const { totalSeconds } = arrangeShots(shots);
  // 只有確認腳本這一步能逐句改；核准後要先撤回核准。
  const editable = shots.length > 0 && ['to_approve', 'changes_requested'].includes(info.state);
  return (
    <>
      <div className="rc-col rc-main">
        <section className="rc-panel rc-task-head" aria-labelledby={`av-q-${scriptId}`}>
          <h1 id={`av-q-${scriptId}`} ref={headingRef} tabIndex={-1} className="rc-question">{script.sourceQuestions?.[0]?.question || script.topic}</h1>
          <FlowStrip step={info.step} steps={AVATAR_STEPS} />
          {changeable && <button type="button" className="rc-tool-btn" disabled={Boolean(pending)}
            onClick={() => run('returnTopic', () => onReturnTopic(scriptId))}>退回選題</button>}
          {/* 唯一保留的說明：數位分身要老師在自己電腦上做影片，版面本身表達不出這件事。 */}
          {uploadStage && <p className="rc-source">照下方腳本在自己的電腦做好影片，再拖到最下面傳回。</p>}
          {!compact && actionBlock}
        </section>

        {BUSY_TEXT[info.state] && <StatusCard title={BUSY_TEXT[info.state]}><p>{{ approved_waiting_upload: '傳完會自動上架', generating: '完成後畫面會自動更新' }[info.state] || '可以審閱時會通知你'}</p></StatusCard>}
        {info.state === 'generate_failed' && (
          <section className="rc-panel" role="alert">
            <StateChip tone="error">產生失敗</StateChip>
            <p className="rc-mt-s">{recutErrorText({ status: 409, code: script.generation?.errorCode })}</p>
          </section>
        )}
        {info.state === 'upload_failed' && (
          <section className="rc-panel" role="alert">
            <StateChip tone="error">上傳失敗</StateChip>
            <p className="rc-mt-s">{asset?.upload?.retrySafe ? '可以重試一次。' : '已通知管理員確認，不要重新上傳同一支影片。'}</p>
          </section>
        )}
        {(info.state === 'to_generate' || info.state === 'dismissed') && (
          <section className="rc-panel">
            <p>{info.state === 'dismissed' ? info.label : '還沒有腳本'}</p>
            {changeable && !shots.length && <div className="rc-script-tools rc-mt-s">{switchButton}{dismissButton}</div>}
          </section>
        )}

        {showAsset && (
          <section className="rc-panel" aria-label="成品">
            <div className="rc-player">
              {asset?.youtubeVideoId ? (
                <iframe title={`成品：${script.topic}`}
                  src={`${YT_ORIGIN}/embed/${encodeURIComponent(asset.youtubeVideoId)}?cc_load_policy=1&cc_lang_pref=zh-Hant&playsinline=1&rel=0`}
                  allow="encrypted-media; picture-in-picture; fullscreen" />
              ) : <p className="rc-player-empty">影片還在上傳</p>}
            </div>
            {info.state === 'published' && asset?.youtubeUrl && (
              <p className="rc-external"><a href={asset.youtubeUrl} target="_blank" rel="noopener noreferrer">在 YouTube 開啟</a></p>
            )}
          </section>
        )}

        {shots.length > 0 && (
          <section className="rc-panel" aria-label="腳本">
            {(scriptStage || uploadStage) && (
              <div className="rc-script-tools">
                <HelpTip label="怎麼做" title="數位分身短片怎麼做">
                  <ol className="rc-help-steps">
                    <li>確認腳本沒問題後按「核准腳本」。</li>
                    <li>複製或下載腳本，用你電腦上的數位分身工具照著做。</li>
                    <li>不用自己加 AI 標示，傳回後系統會在右上角加上「AI 合成影像・經本人授權」。</li>
                    <li>下載的腳本最後有驗收清單，做完照著檢查。</li>
                    <li>回到這裡按「選擇影片」傳回，再確認成品上架。</li>
                  </ol>
                </HelpTip>
                <button type="button" className="rc-tool-btn" onClick={copy}><Ic n="copy" s={15} />複製腳本</button>
                <button type="button" className="rc-tool-btn" onClick={download}><Ic n="download" s={15} />下載腳本</button>
                {/* 重新產生與不做這支是少用的動作：跟腳本工具放在同一列，不另開一塊。 */}
                {(canRevise || changeable || canWithdraw) && <span className="rc-tools-sep" aria-hidden="true" />}
                {canRevise && <button type="button" className="rc-tool-btn" disabled={Boolean(pending)} onClick={() => setMode('regenerate')}><Ic n="sync" s={15} />重新產生</button>}
                {canWithdraw && <button type="button" className="rc-tool-btn" disabled={Boolean(pending)} onClick={() => setWithdrawOpen(true)}><Ic n="edit" s={15} />撤回核准</button>}
                {changeable && switchButton}
                {(canRevise || changeable) && dismissButton}
              </div>
            )}
            {totalSeconds > 0 && (
              <p className={totalSeconds < SHORT_TOTAL_WARN_SEC ? 'rc-line-error' : 'rc-hint'}>
                約 {totalSeconds} 秒{totalSeconds < SHORT_TOTAL_WARN_SEC ? `，少於 ${SHORT_TOTAL_WARN_SEC} 秒可能講不完整` : ''}
              </p>
            )}
            <AvatarShotList script={script} version={version} editable={editable} busy={Boolean(pending)}
              onSaved={onChanged} onRewrite={(shot, note) => setRewriting({ shot, note })} />
          </section>
        )}

        {uploadStage && (
          <section className="rc-panel rc-return" aria-labelledby={`av-return-${scriptId}`} data-rc-actions>
            <h2 id={`av-return-${scriptId}`} className="rc-section-title">傳回做好的影片</h2>
            <input ref={fileRef} type="file" accept="video/*" className="rc-visually-hidden" tabIndex={-1} aria-hidden="true"
              onChange={pickFile} disabled={pending === 'upload'} />
            {!file ? (
              <button type="button" className="rc-drop" data-rc-primary data-dragging={dragging || undefined} disabled={pending === 'upload'}
                onClick={() => fileRef.current?.click()}
                onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
                onDragLeave={() => setDragging(false)} onDrop={dropFile}>
                <span className="rc-drop-icon" aria-hidden="true"><Ic n="up" s={26} /></span>
                <strong>拖曳影片到這裡，或點一下選擇檔案</strong>
                <span>在自己電腦照上面的腳本做好的影片</span>
              </button>
            ) : (
              <>
                {uploadChecks}
                <div className="rc-return-action">
                  <PrimaryAction label="上傳影片" onClick={upload} busy={pending === 'upload'}
                    disabled={!consentConfirmed} reason="勾選上傳前的確認" />
                </div>
              </>
            )}
          </section>
        )}
        {sidePanels}
        {compact && actionBlock}
      </div>
      <p className="rc-visually-hidden" role="status" aria-live="polite">{announcement}</p>
      <SheetDialog open={Boolean(mode)} title={mode === 'reject' ? '哪裡要改' : '重新產生腳本'} onClose={() => setMode(null)}
        action={modeAction && <PrimaryAction {...modeAction} />}>
        {mode === 'reject' ? rejectFields : regenerateFields}
      </SheetDialog>
      <ConfirmDialog open={dismissOpen} title="不做這支短片？" confirmLabel="不做了" danger busy={pending === 'dismiss'}
        onConfirm={dismiss} onClose={() => setDismissOpen(false)}>
        <p>之後可以在「不做了」恢復。</p>
      </ConfirmDialog>
      <SheetDialog open={Boolean(rewriting)} title={rewriting ? `AI 重寫第 ${rewriting.shot.shotNo} 句` : ''} onClose={() => setRewriting(null)}
        action={rewriting && <PrimaryAction label="重寫這一句" onClick={rewrite} busy={pending === 'rewrite'} />}>
        {rewriting && (
          <>
            <p className="rc-line-text">{rewriting.shot.narration}</p>
            <label className="rc-field">
              <span className="rc-field-label">想怎麼改（選填）</span>
              <textarea className="rc-textarea" value={rewriting.note} maxLength={300}
                onChange={(event) => setRewriting({ ...rewriting, note: event.target.value })} />
            </label>
            {error && pending === '' && <p className="rc-error" role="alert">{error}</p>}
          </>
        )}
      </SheetDialog>
      <ConfirmDialog open={withdrawOpen} title="撤回核准？" confirmLabel="撤回核准" busy={pending === 'withdraw'}
        onConfirm={withdraw} onClose={() => setWithdrawOpen(false)}>
        <p>教授可能已經開始製作，撤回後請通知他先停下。改好腳本要再核准一次。</p>
      </ConfirmDialog>
      <ConfirmDialog open={switchOpen} title="改用原片剪輯？" confirmLabel="改用原片剪輯" busy={pending === 'switchMode'}
        onConfirm={switchToRecut} onClose={() => setSwitchOpen(false)}>
        <p>數位分身的腳本會保留，之後切回來還在。</p>
      </ConfirmDialog>
    </>
  );
}
