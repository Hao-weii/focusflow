export function formatSummaryClock(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

export function summaryStateCopy(status) {
  if (status === 'no_transcript') return '這支影片還沒有逐字稿，無法產生重點。';
  if (status === 'failed') return '重點整理產生失敗。';
  if (status === 'not_generated') return '尚未產生重點。按下按鈕後才會整理。';
  if (status === 'ready') return '';
  return '無法讀取重點整理。';
}

export function summarySeekSeconds(point) {
  const startSec = Number(point?.startSec);
  return Number.isFinite(startSec) && startSec >= 0 ? startSec : null;
}
