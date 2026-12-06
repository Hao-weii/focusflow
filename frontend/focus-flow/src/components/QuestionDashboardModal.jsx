import { useEffect, useState } from 'react';
import { apiFetch } from '../api';
import { formatHeatmapRange, heatmapBarPercent } from '../pages/questionDashboardUtils';
import { formatSummaryClock } from '../pages/summaryUtils';
import { ACCURACY_DEFINITION, HEATMAP_DEFINITION, formatAccuracy } from '../pages/quizUtils';

const overlay = {
  position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)', display: 'flex',
  alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: 16,
};
const box = {
  background: '#1a0d1e', border: '1px solid rgba(255,255,255,0.14)', borderRadius: 18,
  padding: 24, width: 'min(860px, 100%)', maxHeight: 'min(86vh, 820px)', display: 'flex',
  flexDirection: 'column', boxSizing: 'border-box', color: 'rgba(255,255,255,0.88)',
};

export default function QuestionDashboardModal({ course, onClose }) {
  const [sort, setSort] = useState('count');
  const [order, setOrder] = useState('desc');
  const [students, setStudents] = useState([]);
  const [selectedId, setSelectedId] = useState('');
  const [detail, setDetail] = useState({ studentId: '', questions: [], wrongQuizItems: [] });
  const [videoId, setVideoId] = useState(course.videos?.[0]?.id || course.videos?.[0]?._id || '');
  const [heatmapState, setHeatmapState] = useState({ videoId: '', heatmap: null });
  const [unhelpful, setUnhelpful] = useState([]);
  const [error, setError] = useState('');
  const questions = detail.studentId === selectedId ? detail.questions : [];
  const wrongQuizItems = detail.studentId === selectedId ? detail.wrongQuizItems : [];
  const heatmap = heatmapState.videoId === videoId ? heatmapState.heatmap : null;

  useEffect(() => {
    const onKey = (event) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    let active = true;
    apiFetch(`/courses/${encodeURIComponent(course._id)}/question-dashboard/students?sort=${sort}&order=${order}`)
      .then((response) => { if (active) { setError(''); setStudents(response.data?.students || []); } })
      .catch((reason) => { if (active) setError(reason.message || '無法載入學生清單'); });
    apiFetch(`/courses/${encodeURIComponent(course._id)}/answer-ratings`)
      .then((response) => { if (active) setUnhelpful(response.data?.ratings || []); })
      .catch(() => { if (active) setUnhelpful([]); });
    return () => { active = false; };
  }, [course._id, sort, order]);

  useEffect(() => {
    if (!selectedId) return undefined;
    let active = true;
    apiFetch(`/courses/${encodeURIComponent(course._id)}/question-dashboard/students/${encodeURIComponent(selectedId)}/questions`)
      .then((response) => {
        if (active) {
          setDetail({
            studentId: selectedId,
            questions: response.data?.questions || [],
            wrongQuizItems: response.data?.wrongQuizItems || [],
          });
        }
      })
      .catch((reason) => { if (active) setError(reason.message || '無法載入提問'); });
    return () => { active = false; };
  }, [course._id, selectedId]);

  useEffect(() => {
    if (!videoId) return undefined;
    let active = true;
    apiFetch(`/courses/${encodeURIComponent(course._id)}/videos/${encodeURIComponent(videoId)}/question-heatmap`)
      .then((response) => { if (active) setHeatmapState({ videoId, heatmap: response.data?.heatmap || null }); })
      .catch((reason) => { if (active) setError(reason.message || '無法載入熱度'); });
    return () => { active = false; };
  }, [course._id, videoId]);

  const peak = Math.max(0, ...(heatmap?.bins || []).map((bin) => bin.count));
  const videos = course.videos || [];

  return (
    <div style={overlay} onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-labelledby="question-dashboard-title" style={box} onClick={(event) => event.stopPropagation()}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
          <div>
            <h2 id="question-dashboard-title" style={{ margin: 0, color: '#fff', fontSize: 16 }}>提問狀況</h2>
            <div style={{ color: 'rgba(255,255,255,0.5)', fontSize: 12, marginTop: 4 }}>{course.title}</div>
          </div>
          <button type="button" aria-label="關閉" onClick={onClose} style={{ background: 'none', border: 'none', color: 'rgba(255,255,255,0.7)', fontSize: 20, cursor: 'pointer' }}>×</button>
        </div>
        {error && <div role="alert" style={{ color: '#fb923c', marginTop: 8 }}>{error}</div>}
        <div style={{ overflowY: 'auto', marginTop: 12, display: 'flex', flexDirection: 'column', gap: 16 }}>
          <section>
            <div className="question-dashboard-actions">
              <button type="button" onClick={() => { setSort('count'); setOrder(order === 'desc' && sort === 'count' ? 'asc' : 'desc'); }}>依提問數排序</button>
              <button type="button" onClick={() => { setSort('name'); setOrder(order === 'asc' && sort === 'name' ? 'desc' : 'asc'); }}>依姓名排序</button>
              <button type="button" onClick={() => { setSort('accuracy'); setOrder(order === 'desc' && sort === 'accuracy' ? 'asc' : 'desc'); }}>依正確率排序</button>
            </div>
            <div style={{ color: 'rgba(255,255,255,0.5)', fontSize: 12, marginBottom: 8 }}>{ACCURACY_DEFINITION}</div>
            <table className="question-dashboard-table">
              <thead><tr><th>學生</th><th>提問數</th><th>正確率</th></tr></thead>
              <tbody>
                {students.map((student) => (
                  <tr key={student.userId} className={selectedId === student.userId ? 'is-selected' : ''} onClick={() => setSelectedId(student.userId)}>
                    <td>{student.name}</td>
                    <td>{student.questionCount}</td>
                    <td>{formatAccuracy(student.accuracy)}</td>
                  </tr>
                ))}
                {!students.length && <tr><td colSpan={3}>這門課還沒有學生。</td></tr>}
              </tbody>
            </table>
            {selectedId && (
              <>
                <ol className="question-dashboard-detail">
                  {questions.map((item) => (
                    <li key={item.id}>
                      <strong>{item.question}</strong>
                      <div>{item.answer}</div>
                      <div>{item.startSec == null ? '沒有時間點' : formatSummaryClock(item.startSec)} · {item.status === 'no_match' ? '查無依據' : '已回答'}</div>
                    </li>
                  ))}
                  {!questions.length && <li>這位學生還沒有提問。</li>}
                </ol>
                <h3 style={{ margin: '12px 0 8px', fontSize: 14 }}>答錯的測驗</h3>
                <ol className="question-dashboard-detail">
                  {wrongQuizItems.map((item) => (
                    <li key={item.attemptId}>
                      <strong>{item.question}</strong>
                      <div>選了「{item.chosenOption}」，正確是「{item.correctOption}」</div>
                      <div>{item.videoTitle} · {item.startSec == null ? '沒有時間點' : formatSummaryClock(item.startSec)}</div>
                      <div>{item.explanation}</div>
                    </li>
                  ))}
                  {!wrongQuizItems.length && <li>沒有最近一次仍答錯的題目。</li>}
                </ol>
              </>
            )}
          </section>
          <section>
            <label htmlFor="heatmap-video">影片熱度</label>
            <select id="heatmap-video" className="question-dashboard-select" value={videoId} onChange={(event) => setVideoId(event.target.value)}>
              {videos.map((video) => <option key={video.id || video._id} value={video.id || video._id}>{video.title || '未命名影片'}</option>)}
            </select>
            <div className="question-heatmap" aria-label="提問與答錯時間熱度">
              <div>{HEATMAP_DEFINITION}</div>
              {heatmap?.total > 0 && <div>提問 {heatmap.questionTotal || 0}，答錯 {heatmap.wrongTotal || 0}</div>}
              {!heatmap?.total && <div>這支影片還沒有帶時間點的已回答提問或答錯紀錄。</div>}
              {heatmap?.total > 0 && heatmap.bins.map((bin) => (
                <div key={bin.startSec} className="question-heatmap-row" title={`提問 ${bin.questionCount || 0}，答錯 ${bin.wrongCount || 0}`}>
                  <span>{formatHeatmapRange(bin.startSec, bin.endSec)}</span>
                  <div><i style={{ width: `${heatmapBarPercent(bin.count, peak)}%` }} /></div>
                  <b>{bin.count}</b>
                </div>
              ))}
            </div>
          </section>
          <section>
            <h3 style={{ margin: '0 0 8px', fontSize: 14 }}>沒幫助的問答</h3>
            {!unhelpful.length && <div>目前沒有被評為沒幫助的回答。</div>}
            <ul className="question-dashboard-detail">
              {unhelpful.map((item) => (
                <li key={item.id}>
                  <strong>{item.question.studentName}：{item.question.question}</strong>
                  <div>{item.question.answer}</div>
                </li>
              ))}
            </ul>
          </section>
        </div>
      </div>
    </div>
  );
}
