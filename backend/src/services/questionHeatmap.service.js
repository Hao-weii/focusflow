const { QUESTION_STATUSES } = require('../constants/enums');

function finiteNumber(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function questionTimestampForVideo(question, videoIds) {
  if (question?.status !== QUESTION_STATUSES.ANSWERED) return null;
  const ids = new Set((videoIds || []).map((value) => String(value)));
  const matches = Array.isArray(question.matches) ? question.matches : [];
  const match = matches.find((item) => {
    const videoId = item?.videoId == null ? '' : String(item.videoId);
    return ids.has(videoId) && finiteNumber(item?.startSec) != null;
  });
  return match ? finiteNumber(match.startSec) : null;
}

function wrongAttemptTime(attempt, videoIds) {
  if (attempt?.correct !== false) return null;
  const ids = new Set((videoIds || []).map((value) => String(value)));
  const videoId = attempt?.videoId == null ? '' : String(attempt.videoId?._id || attempt.videoId);
  if (!ids.has(videoId)) return null;
  const time = finiteNumber(attempt.startSec);
  if (time == null || time < 0) return null;
  return time;
}

function aggregateQuestionHeatmap(questions, { videoIds = [], durationSec = null, wrongAttempts = [] } = {}) {
  const questionTimes = [];
  for (const question of questions || []) {
    const time = questionTimestampForVideo(question, videoIds);
    if (time == null || time < 0) continue;
    questionTimes.push(time);
  }
  const wrongTimes = [];
  for (const attempt of wrongAttempts || []) {
    const time = wrongAttemptTime(attempt, videoIds);
    if (time == null) continue;
    wrongTimes.push(time);
  }

  const declared = finiteNumber(durationSec);
  const maxTime = [...questionTimes, ...wrongTimes].reduce((max, time) => Math.max(max, time), 0);
  const span = declared != null && declared > 0 ? declared : Math.max(60, Math.ceil(maxTime || 0));
  const bucketSec = span <= 120 ? 10 : span <= 600 ? 30 : 60;
  const binCount = Math.max(1, Math.ceil(span / bucketSec));
  const bins = Array.from({ length: binCount }, (_, index) => ({
    startSec: index * bucketSec,
    endSec: Math.min(span, (index + 1) * bucketSec),
    count: 0,
    questionCount: 0,
    wrongCount: 0,
  }));

  const place = (time, field) => {
    const index = Math.min(binCount - 1, Math.floor(Math.min(time, Math.max(span - 0.001, 0)) / bucketSec));
    if (index < 0) return;
    bins[index][field] += 1;
    bins[index].count += 1;
  };
  questionTimes.forEach((time) => place(time, 'questionCount'));
  wrongTimes.forEach((time) => place(time, 'wrongCount'));

  return {
    durationSec: span,
    bucketSec,
    total: questionTimes.length + wrongTimes.length,
    questionTotal: questionTimes.length,
    wrongTotal: wrongTimes.length,
    bins,
  };
}

module.exports = {
  aggregateQuestionHeatmap,
  questionTimestampForVideo,
};
