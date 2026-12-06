import { useEffect, useState } from 'react';
import { apiFetch } from '../api';
import { formatSummaryClock } from '../pages/summaryUtils';
import { quizFeedbackCopy, quizSeekSeconds, quizStateCopy } from '../pages/quizUtils';

export default function VideoQuizPanel({ courseId, videoId, onSeek }) {
  const [result, setResult] = useState({ key: '', status: 'loading', quiz: null });
  const [answers, setAnswers] = useState({});
  const [feedback, setFeedback] = useState({});
  const [busyId, setBusyId] = useState('');
  const [error, setError] = useState('');
  const requestKey = `${courseId}:${videoId}`;
  const current = result.key === requestKey ? result : { status: 'loading', quiz: null };

  useEffect(() => {
    if (!courseId || !videoId) return undefined;
    let active = true;
    apiFetch(`/courses/${encodeURIComponent(courseId)}/videos/${encodeURIComponent(videoId)}/quiz`)
      .then((response) => {
        if (!active) return;
        setResult({ key: requestKey, status: 'ready', quiz: response.data?.quiz || null });
      })
      .catch(() => { if (active) setResult({ key: requestKey, status: 'error', quiz: null }); });
    return () => { active = false; };
  }, [courseId, videoId, requestKey]);

  async function submit(item) {
    const chosenIndex = answers[item.id];
    if (chosenIndex == null) return;
    setBusyId(item.id);
    setError('');
    try {
      const response = await apiFetch(
        `/courses/${encodeURIComponent(courseId)}/videos/${encodeURIComponent(videoId)}/quiz/items/${encodeURIComponent(item.id)}/attempts`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chosenIndex }),
        },
      );
      setFeedback((currentFeedback) => ({ ...currentFeedback, [item.id]: response.data?.attempt || null }));
    } catch (reason) {
      setError(reason.message || '無法送出答案');
    } finally {
      setBusyId('');
    }
  }

  const { status, quiz } = current;
  if (status === 'loading') return <div className="video-quiz">選擇題載入中…</div>;
  if (status === 'error') return <div className="video-quiz" role="alert">無法讀取選擇題。</div>;
  if (!quiz || quiz.status !== 'published' || !quiz.items?.length) {
    return <div className="video-quiz" role="status">{quiz?.failureMessage || quizStateCopy(quiz?.status)}</div>;
  }

  return (
    <div className="video-quiz">
      <div className="video-quiz-title">選擇題</div>
      {quiz.items.map((item, index) => {
        const itemFeedback = feedback[item.id];
        const startSec = quizSeekSeconds(itemFeedback || item);
        return (
          <fieldset key={item.id || index} className="video-quiz-item">
            <legend>{index + 1}. {item.question}</legend>
            {(item.options || []).map((option, optionIndex) => (
              <label key={optionIndex}>
                <input
                  type="radio"
                  name={`quiz-${item.id}`}
                  checked={answers[item.id] === optionIndex}
                  onChange={() => setAnswers((currentAnswers) => ({ ...currentAnswers, [item.id]: optionIndex }))}
                />
                {option}
              </label>
            ))}
            <button type="button" disabled={busyId === item.id || answers[item.id] == null} onClick={() => submit(item)}>
              {busyId === item.id ? '送出中…' : '送出'}
            </button>
            {itemFeedback && (
              <div role="status" className={itemFeedback.correct ? 'is-correct' : 'is-wrong'}>
                <strong>{quizFeedbackCopy(itemFeedback)}</strong>
                <p>{itemFeedback.explanation}</p>
                <button type="button" onClick={() => startSec != null && onSeek?.(startSec)} disabled={startSec == null}>
                  跳到 {formatSummaryClock(itemFeedback.startSec)}
                </button>
              </div>
            )}
          </fieldset>
        );
      })}
      {error && <div role="alert">{error}</div>}
    </div>
  );
}
