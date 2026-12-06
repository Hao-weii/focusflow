export function quizStateCopy(status) {
  if (status === 'no_transcript') return '這支影片還沒有逐字稿，無法產生測驗。';
  if (status === 'failed') return '測驗產生失敗。';
  if (status === 'not_published') return '這支影片還沒有已發布的測驗。';
  if (status === 'not_generated') return '尚未產生測驗。按下按鈕後才會出題。';
  if (status === 'draft') return '這份測驗還是草稿，學生要等發布後才看得到。';
  if (status === 'published') return '已發布，學生可以作答。';
  return '無法讀取測驗。';
}

export const ACCURACY_DEFINITION = '正確率是第一次就答對的題數，除以至少作答過一次的題數。再答不計。還沒作答的學生不計百分比。';
export const HEATMAP_DEFINITION = '熱度是已回答的提問，加上答錯的測驗次數。';

export function formatAccuracy(accuracy) {
  const answered = Number(accuracy?.answered) || 0;
  if (answered <= 0) return '尚未作答';
  const correct = Number(accuracy?.correct) || 0;
  const percent = Math.round((correct / answered) * 100);
  return `${correct}/${answered}（${percent}%）`;
}

export function quizFeedbackCopy(result) {
  if (!result) return '';
  return result.correct ? '答對' : '答錯';
}

export function quizSeekSeconds(item) {
  const startSec = Number(item?.startSec);
  return Number.isFinite(startSec) && startSec >= 0 ? startSec : null;
}

export function readQuizDeepLink(search = '') {
  const params = new URLSearchParams(String(search || '').replace(/^\?/, ''));
  const courseId = params.get('courseId') || '';
  const videoId = params.get('videoId') || '';
  if (!courseId || !videoId) return null;
  return { courseId, videoId };
}
