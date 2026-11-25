import { useCallback, useEffect, useRef, useState } from 'react';
import { Ic } from '../components/Icons';
import { apiFetch } from '../api';
import { uploadCourseVideos } from '../services/videoUpload';
import { formatBytes, getTeacherUploadStatus, getUploadStorage } from '../services/youtubeLifecycle';
import { getConsent, getConsentTerms, recordConsent } from '../services/recut';
import { newRequestId } from '../services/recutFlow';
import {
  fileKey,
  formatFileSize,
  isTerminalStatus,
  mergeSelectedFiles,
  titleFromFilename,
} from './teacherUploadUtils';

const ACTIVE_UPLOAD_KEY = 'focusflow_active_upload_videos';
const TRACKING_QUERY_KEY = 'uploadVideos';
const BATCH_QUERY_KEY = 'uploadBatch';

const STATUS_LABEL = {
  queued: { text: '排隊中', cls: 'bb', message: '已建立影片紀錄，等待 STT pipeline 開始。' },
  running: { text: '處理中', cls: 'by', message: '正在進行 Whisper、切段與 embedding。' },
  processing: { text: '處理中', cls: 'by', message: '正在進行 Whisper、切段與 embedding。' },
  retrying: { text: '重新嘗試中', cls: 'by', message: '正在從既有 checkpoint 重新嘗試。' },
  completed: { text: '處理完成', cls: 'bg', message: '索引已寫入資料庫。' },
  failed: { text: '處理失敗', cls: 'br', message: '處理失敗，請稍後重試或聯絡管理員。' },
  skipped: { text: '已略過', cls: 'bb', message: '此影片已略過。' },
};

// YouTube 網址匯入（POST /courses/:courseId/videos/youtube）的外部處理流程尚未驗證，先不顯示入口；
// 驗證完成後改成 true 即出現「本機檔案／YouTube 網址」切換。
const YOUTUBE_IMPORT_ENABLED = false;

const BATCH_STATUS_LABEL = {
  creating: { text: '建立中', cls: 'bb' },
  processing: { text: '處理中', cls: 'by' },
  completed: { text: '已完成', cls: 'bg' },
  partial: { text: '部分失敗', cls: 'by' },
  failed: { text: '失敗', cls: 'br' },
};

function formatDateTime(value) {
  const time = Date.parse(value || '');
  return Number.isFinite(time) ? new Date(time).toLocaleString('zh-TW', { hour12: false }) : '未記錄';
}

function pipelineStep(stepIndex, items, uploading) {
  if (!items.length) return stepIndex === 0 ? 'active' : 'idle';
  const statuses = items.map((item) => item.processingStatus);
  const failed = statuses.some((status) => status === 'failed');
  const allDone = statuses.every((status) => isTerminalStatus(status));
  if (stepIndex === 0) return uploading ? 'active' : 'done';
  if (stepIndex === 1) return uploading ? 'idle' : statuses.some((status) => status === 'queued') ? 'active' : 'done';
  if (stepIndex === 2) {
    if (statuses.some((status) => status === 'processing' || status === 'running' || status === 'retrying')) return 'active';
    if (failed && allDone) return 'fail';
    return allDone ? 'done' : 'idle';
  }
  if (allDone) return failed ? 'fail' : 'done';
  return 'idle';
}

function StepDot({ state, n }) {
  const colors = { done: '#22c55e', active: '#F14F21', fail: '#ef4444', idle: 'rgba(255,255,255,0.35)' };
  const bg = state === 'done' ? 'rgba(34,197,94,0.18)' : state === 'active' ? 'rgba(241,79,33,0.2)' : state === 'fail' ? 'rgba(239,68,68,0.18)' : 'rgba(255,255,255,0.08)';
  return (
    <div style={{ width: 22, height: 22, borderRadius: '50%', background: bg, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 9, fontWeight: 700, color: colors[state], flexShrink: 0, fontFamily: "'Space Grotesk',sans-serif" }}>
      {state === 'done' ? '✓' : n}
    </div>
  );
}

function readTracking() {
  try {
    const stored = JSON.parse(localStorage.getItem(ACTIVE_UPLOAD_KEY) || '[]');
    return Array.isArray(stored) ? stored : [];
  } catch {
    return [];
  }
}

function trackingBatchIdFromUrl() {
  return new URLSearchParams(window.location.search).get(BATCH_QUERY_KEY) || '';
}

function trackingIdsFromUrl() {
  return new URLSearchParams(window.location.search).get(TRACKING_QUERY_KEY)?.split(',').filter(Boolean) || [];
}

function readInitialTracking() {
  // Prefer the URL batch id for shareable/reload-safe tracking, then fall back
  // to the last local session for uploads created before navigation.
  const stored = readTracking();
  const batchId = trackingBatchIdFromUrl() || stored.find((item) => item.batchId)?.batchId || '';
  const ids = trackingIdsFromUrl();
  const items = ids.length
    ? ids.map((videoId) => stored.find((item) => item.videoId === videoId) || { videoId, name: `影片 ${videoId.slice(-6)}`, processingStatus: 'queued' })
    : stored;
  return { batchId, items };
}

function persistTracking(items, batchId = '') {
  // Persist only presentation-safe identifiers/status, never File objects or
  // authentication data. The URL stores either a batch id or legacy video ids.
  const safeItems = items.map(({ itemId, videoId, name, processingStatus, multimodal, uploadStatus, errorCode, error }) => ({
    batchId,
    itemId: itemId || '',
    videoId: videoId || '',
    name,
    processingStatus,
    ...(multimodal && { multimodal: { status: multimodal.status } }),
    uploadStatus,
    errorCode: errorCode || '',
    error: error || '',
  }));
  localStorage.setItem(ACTIVE_UPLOAD_KEY, JSON.stringify(safeItems));
  const url = new URL(window.location.href);
  if (batchId) {
    url.searchParams.set(BATCH_QUERY_KEY, batchId);
    url.searchParams.delete(TRACKING_QUERY_KEY);
  } else if (safeItems.some((item) => item.videoId)) {
    url.searchParams.set(TRACKING_QUERY_KEY, safeItems.map((item) => item.videoId).filter(Boolean).join(','));
    url.searchParams.delete(BATCH_QUERY_KEY);
  } else {
    url.searchParams.delete(TRACKING_QUERY_KEY);
    url.searchParams.delete(BATCH_QUERY_KEY);
  }
  window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
}

const multimodalLabels = {
  queued: '等待產生向量', generating: '正在產生向量', checkpoint_saved: '已保存進度',
  awaiting_atlas_approval: '等待資料庫寫入授權', verifying: '正在寫入並驗證',
  ready: '多模態已就緒', stopped: '已停止，等待檢查', paused: '已暫停', cancelled: '已取消',
  fake_checkpoints_complete: '本機模擬驗收完成',
};

function trackingComplete(item) {
  return isTerminalStatus(item.processingStatus) &&
    !['queued', 'generating', 'checkpoint_saved', 'verifying'].includes(item.multimodal?.status);
}

function mergeBatchItems(batchItems, current = []) {
  return batchItems.map((item, index) => {
    const existing = current.find((candidate) => candidate.itemId === item.itemId)
      || current.find((candidate) => candidate.videoId && candidate.videoId === item.videoId)
      || current[index]
      || {};
    return {
      ...existing,
      key: existing.key || item.itemId,
      itemId: item.itemId,
      name: item.originalName || existing.name || `影片 ${index + 1}`,
      videoId: item.videoId || '',
      multimodal: item.multimodal,
      uploadStatus: item.errorCode === 'DUPLICATE_VIDEO' ? 'duplicate' : item.uploadStatus === 'failed' ? 'failed' : 'processing',
      processingStatus: item.processingStatus || (item.errorCode === 'DUPLICATE_VIDEO' ? 'duplicate' : item.status || 'queued'),
      errorCode: item.errorCode || '',
      error: item.errorMessage || '',
    };
  });
}

export default function TeacherUpload() {
  const initialTracking = useRef(readInitialTracking()).current;
  const [drag, setDrag] = useState(false);
  const [courses, setCourses] = useState([]);
  const [courseId, setCourseId] = useState('');
  // 授課內容授權是每門課各自同意的；新建的課程沒同意前，後端會擋下上傳。
  const [consent, setConsent] = useState({ status: 'unknown', terms: null });
  const [consentBusy, setConsentBusy] = useState(false);
  const consentRequestId = useRef('');
  const [title, setTitle] = useState('');
  const [selectedFiles, setSelectedFiles] = useState([]);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState('');
  const [uploadStatus, setUploadStatus] = useState(null);
  const [storage, setStorage] = useState(null);
  const [trackedItems, setTrackedItems] = useState(initialTracking.items);
  const [batchId, setBatchId] = useState(initialTracking.batchId);
  // 上傳批次歷史（GET /courses/:courseId/video-batches，最近 20 批）與 YouTube 網址匯入。
  const [batchHistory, setBatchHistory] = useState({ status: 'idle', batches: [] });
  const [historyKey, setHistoryKey] = useState(0);
  const [sourceTab, setSourceTab] = useState('file');
  const [youtubeUrl, setYoutubeUrl] = useState('');
  const [youtubeTitle, setYoutubeTitle] = useState('');
  const [importing, setImporting] = useState(false);
  const [importMessage, setImportMessage] = useState('');
  const initialTrackingRef = useRef(initialTracking);
  const fileInputRef = useRef(null);
  const pollRef = useRef(null);

  const stopPolling = useCallback(() => {
    if (pollRef.current) clearInterval(pollRef.current);
    pollRef.current = null;
  }, []);

  const pollProcessing = useCallback(async (targetBatchId = batchId) => {
    if (targetBatchId) {
      try {
        const response = await apiFetch(`/video-batches/${targetBatchId}`);
        const batchItems = response.data?.batch?.items || [];
        setTrackedItems((current) => {
          const next = mergeBatchItems(batchItems, current);
          persistTracking(next, targetBatchId);
          if (next.length && next.every(trackingComplete)) stopPolling();
          return next;
        });
      } catch {
        // Keep the last known state and retry on the next poll.
      }
      return;
    }
    const snapshot = readTracking();
    const pending = snapshot.filter((item) => !trackingComplete(item));
    if (!pending.length) {
      stopPolling();
      return;
    }
    const updates = await Promise.all(pending.map(async (item) => {
      try {
        const response = await apiFetch(`/videos/${item.videoId}/processing`);
        return { ...item, multimodal: response.data?.processing?.multimodal,
          processingStatus: response.data?.processing?.status || response.data?.status || 'queued' };
      } catch {
        return item;
      }
    }));
    const byId = new Map(updates.map((item) => [item.videoId, item]));
    setTrackedItems((current) => {
      const next = current.map((item) => byId.get(item.videoId) || item);
      persistTracking(next, '');
      if (next.every(trackingComplete)) stopPolling();
      return next;
    });
  }, [batchId, stopPolling]);

  const startPolling = useCallback((targetBatchId = batchId) => {
    stopPolling();
    void pollProcessing(targetBatchId);
    pollRef.current = setInterval(() => void pollProcessing(targetBatchId), 3000);
  }, [batchId, pollProcessing, stopPolling]);

  useEffect(() => {
    if (!courseId) return undefined;
    let active = true;
    setConsent({ status: 'checking', terms: null });
    consentRequestId.current = newRequestId();
    Promise.all([getConsent(courseId), getConsentTerms()])
      .then(([state, terms]) => {
        if (!active) return;
        setConsent({ status: state?.decisions?.content?.choice === 'granted' ? 'granted' : 'needed', terms });
      })
      .catch(() => { if (active) setConsent({ status: 'error', terms: null }); });
    return () => { active = false; };
  }, [courseId]);

  async function grantContentConsent() {
    if (consentBusy || !consent.terms) return;
    setConsentBusy(true);
    setUploadError('');
    try {
      await recordConsent(courseId, {
        kind: 'content', choice: 'granted', termsVersion: consent.terms.version, requestId: consentRequestId.current,
      });
      setConsent((current) => ({ ...current, status: 'granted' }));
    } catch (error) {
      setUploadError(error.message || '授權沒有完成，請稍後再試。');
    } finally {
      setConsentBusy(false);
    }
  }

  useEffect(() => {
    getTeacherUploadStatus().then(setUploadStatus).catch(() => setUploadStatus(null));
    getUploadStorage().then(setStorage).catch(() => setStorage(null));
    apiFetch('/courses?scope=managed').then((response) => {
      const list = response.data?.courses || [];
      setCourses(list);
      if (list.length) setCourseId(list[0]._id);
    }).catch(() => {});
  }, []);

  useEffect(() => {
    const restored = initialTrackingRef.current;
    let restartTimer = null;
    if (restored.batchId || restored.items.length) {
      persistTracking(restored.items, restored.batchId);
      if (restored.batchId || restored.items.some((item) => !trackingComplete(item))) {
        restartTimer = window.setTimeout(startPolling, 0);
      }
    }
    return () => {
      if (restartTimer) window.clearTimeout(restartTimer);
      stopPolling();
    };
  }, [startPolling, stopPolling]);

  useEffect(() => {
    if (!courseId) return undefined;
    let active = true;
    setBatchHistory((current) => ({ ...current, status: 'loading' }));
    apiFetch(`/courses/${encodeURIComponent(courseId)}/video-batches`)
      .then((response) => { if (active) setBatchHistory({ status: 'ready', batches: response.data?.batches || [] }); })
      .catch(() => { if (active) setBatchHistory({ status: 'error', batches: [] }); });
    return () => { active = false; };
  }, [courseId, historyKey]);

  // 從歷史批次接回追蹤：沿用單批追蹤與重試（URL 也會記住這一批）。
  function trackBatch(batch) {
    const next = mergeBatchItems(batch.items || [], []);
    setBatchId(batch.batchId);
    setTrackedItems(next);
    persistTracking(next, batch.batchId);
    setUploadError('');
    if (next.some((item) => !trackingComplete(item))) startPolling(batch.batchId);
    else stopPolling();
  }

  async function handleYouTubeImport() {
    if (importing) return;
    if (!courseId) return setUploadError('請先選擇課程。');
    const url = youtubeUrl.trim();
    if (!url) return setUploadError('請貼上 YouTube 影片網址。');
    setImporting(true);
    setUploadError('');
    setImportMessage('');
    try {
      const response = await apiFetch(`/courses/${encodeURIComponent(courseId)}/videos/youtube`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ youtubeUrl: url, ...(youtubeTitle.trim() ? { title: youtubeTitle.trim() } : {}) }),
      });
      const video = response.data?.video || {};
      const videoId = video.id || video._id || '';
      setYoutubeUrl('');
      setYoutubeTitle('');
      setImportMessage('已匯入，系統正在從 YouTube 轉字幕並建立索引。');
      if (videoId) {
        const next = [{
          key: videoId, videoId, name: video.title || url, uploadStatus: 'processing',
          processingStatus: video.processing?.status || 'queued', error: '', errorCode: '',
        }];
        stopPolling();
        setBatchId('');
        setTrackedItems(next);
        persistTracking(next, '');
        startPolling('');
      }
    } catch (error) {
      setUploadError(error.code === 'DUPLICATE_VIDEO' ? '這支 YouTube 影片已經在這門課裡。' : error.message || '匯入失敗，請確認網址後再試。');
    } finally {
      setImporting(false);
    }
  }

  function addFiles(files) {
    const result = mergeSelectedFiles(selectedFiles, files);
    setSelectedFiles(result.files);
    setUploadError(result.errors.join(' '));
    if (fileInputRef.current) fileInputRef.current.value = '';
  }

  function handleDrop(event) {
    event.preventDefault();
    setDrag(false);
    addFiles(event.dataTransfer.files);
  }

  function removeFile(event, key) {
    event.stopPropagation();
    setSelectedFiles((files) => files.filter((file) => fileKey(file) !== key));
  }

  const updateTrackedItem = useCallback((key, changes) => {
    setTrackedItems((current) => current.map((item) => item.key === key ? { ...item, ...changes } : item));
  }, []);

  async function handleUpload() {
    if (uploading) return;
    if (!courseId) return setUploadError('請先選擇課程。');
    if (!selectedFiles.length) return setUploadError('請先選擇至少一支影片。');

    const multiple = selectedFiles.length > 1;
    const items = selectedFiles.map((file) => ({
      key: fileKey(file),
      file,
      name: file.name,
      title: multiple ? titleFromFilename(file.name) : title.trim(),
      uploadStatus: 'queued',
      processingStatus: null,
      videoId: '',
      error: '',
    }));
    setUploading(true);
    setUploadError('');
    setTrackedItems(items);
    try {
      const uploaded = await uploadCourseVideos({ courseId, items, onItemChange: updateTrackedItem });
      setBatchId(uploaded.batchId);
      setTrackedItems(uploaded.items);
      persistTracking(uploaded.items, uploaded.batchId);
      setSelectedFiles([]);
      setTitle('');
      startPolling(uploaded.batchId);
      setHistoryKey((key) => key + 1);
    } catch (error) {
      if (error.code === 'RECUT_CONTENT_CONSENT_REQUIRED') {
        setConsent((current) => ({ ...current, status: 'needed' }));
        setTrackedItems([]);
        setUploadError('這門課上傳影片前，需要先同意授課內容授權。');
        return;
      }
      setUploadError(error.message || '批次上傳失敗，請稍後再試。');
      setTrackedItems((current) => current.map((item) => ({
        ...item,
        uploadStatus: 'failed',
        processingStatus: 'failed',
        error: error.message || '批次上傳失敗，請稍後再試。',
      })));
    } finally {
      setUploading(false);
    }
  }

  async function retryItem(item) {
    if (!batchId || !item.videoId) return;
    setUploadError('');
    try {
      const response = await apiFetch(`/video-batches/${batchId}/retry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ videoId: item.videoId }),
      });
      const next = mergeBatchItems(response.data?.batch?.items || [], trackedItems);
      setTrackedItems(next);
      persistTracking(next, batchId);
      startPolling();
    } catch (error) {
      setUploadError(error.message || '重新處理失敗，請稍後再試。');
    }
  }

  function resetTracking() {
    stopPolling();
    setTrackedItems([]);
    setBatchId('');
    persistTracking([], '');
    setUploadError('');
  }

  const isMultiple = selectedFiles.length > 1;
  const totalSize = selectedFiles.reduce((sum, file) => sum + file.size, 0);
  const completedCount = trackedItems.filter((item) => item.processingStatus === 'completed').length;
  const failedCount = trackedItems.filter((item) => item.processingStatus === 'failed').length;
  const duplicateCount = trackedItems.filter((item) => item.uploadStatus === 'duplicate').length;
  const queuedCount = trackedItems.filter((item) => item.processingStatus === 'queued').length;
  const activeItem = trackedItems.find((item) => ['processing', 'running', 'retrying'].includes(item.processingStatus));
  const allTerminal = trackedItems.length > 0 && trackedItems.every((item) => isTerminalStatus(item.processingStatus));
  const currentStatus = allTerminal ? (failedCount ? (completedCount ? { text: '部分完成', cls: 'by' } : STATUS_LABEL.failed) : STATUS_LABEL.completed) : trackedItems.length ? STATUS_LABEL.processing : null;
  const stepDescriptions = trackedItems.length > 1 ? [
    `${trackedItems.filter((item) => item.videoId).length} / ${trackedItems.length} 已上傳`,
    `${activeItem ? 1 : 0} 支處理中，${queuedCount} 支排隊中`,
    activeItem ? `目前處理：${activeItem.name}` : '等待或已完成處理',
    `${completedCount} / ${trackedItems.length - duplicateCount} 已完成${duplicateCount ? `，${duplicateCount} 支已存在` : ''}`,
  ] : ['存入後端並啟動 AI 管線', '背景工作已建立', '轉字幕、切段並寫入向量資料庫', '學生可透過課程頁或 Line Bot 提問'];
  const steps = [['01', '上傳影片'], ['02', '排隊等待'], ['03', '轉文字與建立索引'], ['04', '完成']];
  const stepStates = steps.map((_, index) => pipelineStep(index, trackedItems, uploading));

  return (
    <div className="fu scrl" style={{ padding: 26, height: '100%' }}>
      <div style={{ fontFamily: "'Space Grotesk',sans-serif", fontSize: 15, fontWeight: 700, color: '#fff', marginBottom: 20 }}>上傳影片</div>
      <div className="ff-grid-2" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 24, maxWidth: '90%' }}>
        <div>
          <div className="upload-z" aria-disabled={sourceTab === 'youtube' || undefined} style={{ height: 220, minHeight: 220, cursor: 'pointer', opacity: sourceTab === 'youtube' ? 0.3 : uploading ? 0.6 : 1, pointerEvents: sourceTab === 'youtube' ? 'none' : undefined, padding: 14 }} onDragOver={(event) => { event.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)} onDrop={handleDrop} onClick={() => !uploading && fileInputRef.current?.click()}>
            <input ref={fileInputRef} type="file" multiple accept=".mp4,.mov,.mkv,video/mp4,video/quicktime,video/x-matroska" style={{ display: 'none' }} onChange={(event) => addFiles(event.target.files)} />
            {selectedFiles.length ? (
              <>
                <div style={{ width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong style={{ fontSize: 13, color: '#fff' }}>已選擇 {selectedFiles.length} 支影片</strong>
                  <span style={{ fontSize: 11, color: '#F14F21' }}>繼續新增影片</span>
                </div>
                <div style={{ width: '100%', flex: 1, minHeight: 0, overflowY: 'auto', paddingRight: 4 }}>
                  {selectedFiles.map((file) => (
                    <div key={fileKey(file)} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '7px 9px', marginBottom: 6, borderRadius: 9, background: 'rgba(255,255,255,0.05)' }}>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontSize: 12, color: '#fff', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{file.name}</div>
                        <div style={{ fontSize: 10, color: 'rgba(255,255,255,0.38)' }}>{formatFileSize(file.size)}</div>
                      </div>
                      <button type="button" aria-label={`移除 ${file.name}`} onClick={(event) => removeFile(event, fileKey(file))} disabled={uploading} style={{ border: 0, background: 'transparent', color: '#ff8b72', cursor: 'pointer', fontSize: 16 }}>×</button>
                    </div>
                  ))}
                </div>
                <div style={{ fontSize: 10, color: 'rgba(255,255,255,0.4)' }}>總大小：{formatFileSize(totalSize)}</div>
              </>
            ) : (
              <>
                <div style={{ color: '#F14F21' }}><Ic n="up" s={36} /></div>
                <div style={{ fontSize: 15, fontWeight: 600, color: drag ? '#fff' : 'rgba(255,255,255,0.7)' }}>拖曳影片至此</div>
                <div style={{ fontSize: 12, color: 'rgba(255,255,255,0.35)' }}>或點擊選擇檔案</div>
                <div style={{ fontSize: 11, color: 'rgba(255,255,255,0.28)' }}>支援單支或多支影片上傳</div>
                <div style={{ fontSize: 11, color: 'rgba(255,255,255,0.22)' }}>支援 MP4、MOV、MKV，單支最大 500 MB</div>
              </>
            )}
          </div>

          <div className="card-sm" style={{ padding: '16px 18px', marginTop: 14 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
              <div style={{ fontSize: 11, color: 'rgba(255,255,255,0.4)', letterSpacing: '.08em' }}>PROCESSING PIPELINE</div>
              {currentStatus && <span className={`badge ${currentStatus.cls}`} style={{ fontSize: 10 }}>{currentStatus.text}</span>}
            </div>
            {steps.map(([n, label], index) => (
              <div key={n} style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8 }}>
                <StepDot state={stepStates[index]} n={n} />
                <div style={{ flex: 1 }}>
                  <span style={{ fontSize: 12, color: stepStates[index] === 'idle' ? 'rgba(255,255,255,0.35)' : 'rgba(255,255,255,0.76)', fontWeight: 600 }}>{label}</span>
                  <span style={{ fontSize: 11, color: 'rgba(255,255,255,0.28)', marginLeft: 6 }}>{stepDescriptions[index]}</span>
                </div>
              </div>
            ))}
            {allTerminal && <div style={{ marginTop: 10, fontSize: 12, color: failedCount ? '#ffb080' : '#86efac' }}>{failedCount ? `${completedCount} 支完成，${failedCount} 支失敗` : `${completedCount} 支影片已完成 AI 索引${duplicateCount ? `，${duplicateCount} 支已存在且未重複排程` : ''}`}</div>}
            {trackedItems.filter(item => item.multimodal).map(item => (
              <div key={item.videoId}>{item.name} · {multimodalLabels[item.multimodal.status] || '等待狀態更新'}</div>
            ))}
            {trackedItems.map((item) => item.error ? (
              <div key={item.key || item.videoId} style={{ marginTop: 6, fontSize: 11, color: '#ff8b72' }}>
                {item.name}：{item.errorCode === 'DUPLICATE_VIDEO'
                  ? '此影片已存在於課程中，未重複排入處理佇列。'
                  : item.errorCode === 'INVALID_MEDIA_CONTAINER'
                    ? '影片檔案不完整或格式無法解析，請更換原始檔或重新匯出後再上傳。'
                    : item.error}
                {batchId && item.videoId && item.processingStatus === 'failed' && (
                  <button type="button" onClick={() => retryItem(item)} style={{ marginLeft: 8, border: 0, background: 'transparent', color: '#F14F21', cursor: 'pointer', textDecoration: 'underline' }}>重新處理</button>
                )}
              </div>
            ) : null)}
            <p className="upload-pipeline-note">
              <Ic n="info" s={13} />
              <span><strong>可切換頁面或繼續操作</strong>，回到此頁會由網址恢復目前的追蹤。</span>
            </p>
          </div>
        </div>

        {/* 右欄做成卡片並與左欄等高，主要按鈕固定在卡片底部，左右兩欄底線對齊。 */}
        <div className="card-sm upload-form-card">
          {YOUTUBE_IMPORT_ENABLED && (
            <div className="upload-source-tabs" role="tablist" aria-label="影片來源">
              <button type="button" role="tab" aria-selected={sourceTab === 'file'} onClick={() => setSourceTab('file')}>本機檔案</button>
              <button type="button" role="tab" aria-selected={sourceTab === 'youtube'} onClick={() => setSourceTab('youtube')}>YouTube 網址</button>
            </div>
          )}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div>
              <label className="ff-label">課程</label>
              <select className="ff-input" value={courseId} onChange={(event) => setCourseId(event.target.value)} disabled={uploading}>
                {!courses.length && <option value="">目前沒有可用課程</option>}
                {courses.map((course) => <option key={course._id} value={course._id}>{course.title}</option>)}
              </select>
            </div>
            {sourceTab === 'youtube' && (
              <>
                <div>
                  <label className="ff-label" htmlFor="upload-youtube-url">YouTube 影片網址</label>
                  <input id="upload-youtube-url" className="ff-input" placeholder="https://youtu.be/..." value={youtubeUrl} onChange={(event) => setYoutubeUrl(event.target.value)} disabled={importing} inputMode="url" />
                </div>
                <div>
                  <label className="ff-label" htmlFor="upload-youtube-title">影片標題（選填）</label>
                  <input id="upload-youtube-title" className="ff-input" placeholder="未填時以 YouTube 影片 ID 命名" value={youtubeTitle} onChange={(event) => setYoutubeTitle(event.target.value)} disabled={importing} />
                </div>
                <div style={{ fontSize: 11, color: 'rgba(255,255,255,0.42)', lineHeight: 1.7 }}>請先把影片上傳到 YouTube（建議設為不公開），再貼上網址；系統會從 YouTube 轉字幕並建立索引。</div>
              </>
            )}
            {sourceTab === 'file' && !isMultiple && (
              <div>
                <label className="ff-label">影片標題（選填）</label>
                <input className="ff-input" placeholder="e.g. 第三講：邏輯迴歸" value={title} onChange={(event) => setTitle(event.target.value)} disabled={uploading} />
              </div>
            )}
            {sourceTab === 'file' && isMultiple && <div style={{ fontSize: 11, color: 'rgba(255,255,255,0.42)' }}>多支上傳時以各影片檔名作為標題，所選課程套用到全部影片。</div>}
          </div>

          {uploadStatus?.pause?.paused && <div role="status" style={{ marginTop: 12, color: '#fcd34d', fontSize: 12, lineHeight: 1.6 }}>YouTube 上傳暫停中；影片仍可上傳並處理，系統將自動補傳{uploadStatus.pause.earliestRetryAt ? `，最快 ${new Date(uploadStatus.pause.earliestRetryAt).toLocaleString('zh-TW', { hour12: false })}` : ''}。</div>}
          {sourceTab === 'file' && storage && <div style={{ marginTop: 12, color: 'rgba(255,255,255,0.7)', fontSize: 12 }}>目前可用於上傳：約 {formatBytes(storage.availableBytes)}；實際可否上傳以伺服器檢查為準。</div>}
          {consent.status === 'needed' && (
            <div className="upload-consent" role="region" aria-label="授課內容授權">
              <strong>這門課需要先同意授課內容授權</strong>
              {consent.terms?.content && <p>{consent.terms.content}</p>}
              {consent.terms?.processing && (
                <details><summary>處理方式</summary><p>{consent.terms.processing}</p></details>
              )}
              <button type="button" className="btn-primary" onClick={grantContentConsent} disabled={consentBusy || !consent.terms}>
                {consentBusy ? '處理中…' : '同意並繼續'}
              </button>
            </div>
          )}
          {uploadError && <div style={{ marginTop: 12, fontSize: 12, color: '#ff6b6b', padding: '8px 12px', background: 'rgba(255,107,107,0.1)', borderRadius: 8, border: '1px solid rgba(255,107,107,0.2)' }}>{uploadError}</div>}

          {importMessage && <div role="status" style={{ marginTop: 12, fontSize: 12, color: '#86efac' }}>{importMessage}</div>}

          <div className="upload-form-actions">

          {sourceTab === 'youtube' ? (
            <button className="btn-primary" style={{ width: '100%', marginTop: 20, padding: 15, opacity: importing || !youtubeUrl.trim() ? 0.7 : 1 }} onClick={handleYouTubeImport} disabled={importing || !youtubeUrl.trim() || consent.status === 'needed' || consent.status === 'checking'}>
              <Ic n="link" s={16} /> {importing ? '匯入中...' : '匯入 YouTube 影片並建立 AI 索引'}
            </button>
          ) : (
            <button className="btn-primary" style={{ width: '100%', marginTop: 20, padding: 15, opacity: uploading || !selectedFiles.length ? 0.7 : 1 }} onClick={handleUpload} disabled={uploading || !selectedFiles.length || consent.status === 'needed' || consent.status === 'checking'}>
              <Ic n="up" s={16} /> {uploading ? '正在上傳檔案...' : selectedFiles.length > 1 ? `上傳 ${selectedFiles.length} 支影片並建立 AI 索引` : '上傳影片並建立 AI 索引'}
            </button>
          )}

          {trackedItems.length > 0 && <button type="button" onClick={resetTracking} style={{ marginTop: 8, width: '100%', background: 'none', border: 'none', color: 'rgba(255,255,255,0.5)', fontSize: 11, cursor: 'pointer', textDecoration: 'underline' }}>清除目前追蹤狀態</button>}
          </div>
        </div>
      </div>

      <section className="card-sm upload-history" aria-labelledby="upload-history-title">
        <div className="upload-history-head">
          <h2 id="upload-history-title">上傳紀錄</h2>
          <span>{courses.find((course) => course._id === courseId)?.title || ''}・最近 20 批</span>
          <button type="button" onClick={() => setHistoryKey((key) => key + 1)} disabled={batchHistory.status === 'loading'}>
            <Ic n="sync" s={12} /> 重新整理
          </button>
        </div>
        {batchHistory.status === 'loading' && !batchHistory.batches.length && <p className="upload-history-empty">載入中...</p>}
        {batchHistory.status === 'error' && <p className="upload-history-empty" role="alert">上傳紀錄載入失敗，請稍後再試。</p>}
        {batchHistory.status === 'ready' && !batchHistory.batches.length && <p className="upload-history-empty">這門課還沒有批次上傳紀錄。</p>}
        {batchHistory.batches.length > 0 && (
          <ul className="upload-history-list">
            {batchHistory.batches.map((batch) => {
              const label = BATCH_STATUS_LABEL[batch.status] || { text: batch.status, cls: 'bb' };
              const counts = batch.counts || {};
              const tracking = batch.batchId === batchId;
              return (
                <li key={batch.batchId}>
                  <div className="upload-history-main">
                    <strong>{formatDateTime(batch.createdAt)}</strong>
                    <span>
                      {counts.total ?? (batch.items || []).length} 支・完成 {counts.completed ?? 0}・失敗 {counts.failed ?? 0}
                      {counts.processing ? `・處理中 ${counts.processing}` : ''}
                    </span>
                    <span className="upload-history-names">{(batch.items || []).map((item) => item.title || item.originalName).filter(Boolean).join('、')}</span>
                  </div>
                  <span className={`badge ${label.cls}`}>{label.text}</span>
                  <button type="button" onClick={() => trackBatch(batch)} disabled={tracking}>{tracking ? '追蹤中' : '查看進度'}</button>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
