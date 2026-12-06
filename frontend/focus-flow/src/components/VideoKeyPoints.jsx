import { useEffect, useState } from 'react';
import { apiFetch } from '../api';
import { formatSummaryClock, summarySeekSeconds, summaryStateCopy } from '../pages/summaryUtils';

export default function VideoKeyPoints({ courseId, videoId, onSeek }) {
  const [result, setResult] = useState({ key: '', status: 'loading', summary: null });
  const requestKey = `${courseId}:${videoId}`;
  const current = result.key === requestKey ? result : { status: 'loading', summary: null };

  useEffect(() => {
    if (!courseId || !videoId) return undefined;
    let active = true;
    apiFetch(`/courses/${encodeURIComponent(courseId)}/videos/${encodeURIComponent(videoId)}/summary`)
      .then((response) => {
        if (!active) return;
        setResult({ key: requestKey, status: 'ready', summary: response.data?.summary || null });
      })
      .catch(() => { if (active) setResult({ key: requestKey, status: 'error', summary: null }); });
    return () => { active = false; };
  }, [courseId, videoId, requestKey]);

  const { status, summary } = current;
  if (status === 'loading') return <div className="video-keypoints">重點整理載入中…</div>;
  if (status === 'error') return <div className="video-keypoints" role="alert">無法讀取重點整理。</div>;
  if (!summary || summary.status === 'not_generated') return null;
  if (summary.status !== 'ready') {
    return <div className="video-keypoints" role="status">{summary.failureMessage || summaryStateCopy(summary.status)}</div>;
  }

  return (
    <div className="video-keypoints">
      <div className="video-keypoints-title">重點整理</div>
      <ol>
        {summary.points.map((point, index) => {
          const startSec = summarySeekSeconds(point);
          return (
            <li key={`${point.startSec}-${index}`}>
              <button type="button" onClick={() => startSec != null && onSeek?.(startSec)} disabled={startSec == null}>
                <span>{formatSummaryClock(point.startSec)}</span>
                {point.text}
              </button>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
