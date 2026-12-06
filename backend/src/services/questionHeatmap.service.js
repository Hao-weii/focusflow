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

function aggregateQuestionHeatmap(questions, { videoIds = [], durationSec = null } = {}) {
  const times = [];
  for (const question of questions || []) {
    const time = questionTimestampForVideo(question, videoIds);
    if (time == null || time < 0) continue;
    times.push(time);
  }

  const declared = finiteNumber(durationSec);
  const maxTime = times.reduce((max, time) => Math.max(max, time), 0);
  const span = declared != null && declared > 0 ? declared : Math.max(60, Math.ceil(maxTime || 0));
  const bucketSec = span <= 120 ? 10 : span <= 600 ? 30 : 60;
  const binCount = Math.max(1, Math.ceil(span / bucketSec));
  const bins = Array.from({ length: binCount }, (_, index) => ({
    startSec: index * bucketSec,
    endSec: Math.min(span, (index + 1) * bucketSec),
    count: 0,
  }));

  for (const time of times) {
    const index = Math.min(binCount - 1, Math.floor(Math.min(time, Math.max(span - 0.001, 0)) / bucketSec));
    if (index >= 0) bins[index].count += 1;
  }

  return {
    durationSec: span,
    bucketSec,
    total: times.length,
    bins,
  };
}

module.exports = {
  aggregateQuestionHeatmap,
  questionTimestampForVideo,
};
