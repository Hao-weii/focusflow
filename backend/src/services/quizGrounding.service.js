const { groundTimestamp } = require('./summaryGrounding.service');

const MIN_OPTIONS = 2;
const MAX_OPTIONS = 4;
const MAX_QUESTION = 300;
const MAX_EXPLANATION = 400;
const MAX_OPTION = 120;

function hasHan(text) {
  return /[\u4e00-\u9fff]/.test(text);
}

function normalizeText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function groundQuizItem(raw, segments) {
  const question = normalizeText(raw?.question);
  const explanation = normalizeText(raw?.explanation);
  const options = (Array.isArray(raw?.options) ? raw.options : []).map(normalizeText).filter(Boolean);
  const correctIndex = Number(raw?.correctIndex);

  if (!question || question.length > MAX_QUESTION || !hasHan(question)) {
    return { ok: false, reason: 'question' };
  }
  if (!explanation || explanation.length > MAX_EXPLANATION || !hasHan(explanation)) {
    return { ok: false, reason: 'explanation' };
  }
  if (options.length < MIN_OPTIONS || options.length > MAX_OPTIONS || options.some((option) => option.length > MAX_OPTION)) {
    return { ok: false, reason: 'options' };
  }
  if (new Set(options).size !== options.length) {
    return { ok: false, reason: 'options' };
  }
  if (!Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex >= options.length) {
    return { ok: false, reason: 'correctIndex' };
  }

  const grounded = groundTimestamp(raw, segments);
  if (!grounded.ok) {
    return { ok: false, reason: 'timestamp', startSec: raw?.startSec ?? null, segmentId: raw?.segmentId ?? null };
  }

  return {
    ok: true,
    repaired: grounded.repaired,
    item: {
      question,
      options,
      correctIndex,
      explanation,
      startSec: grounded.startSec,
      segmentId: grounded.segmentId,
    },
  };
}

function groundQuizItems(rawItems, segments) {
  const items = [];
  const dropped = [];
  for (const raw of Array.isArray(rawItems) ? rawItems : []) {
    const resolved = groundQuizItem(raw, segments);
    if (!resolved.ok) {
      dropped.push({
        reason: resolved.reason,
        startSec: raw?.startSec ?? null,
        segmentId: raw?.segmentId ?? null,
      });
      continue;
    }
    items.push(resolved.item);
  }

  if (!items.length) {
    const timestamp = dropped.some((item) => item.reason === 'timestamp');
    return {
      ok: false,
      items: [],
      dropped,
      message: timestamp
        ? '測驗題無法對上這支影片的逐字稿時間。'
        : '沒有任何題目可以對上這支影片的逐字稿。',
    };
  }

  return { ok: true, items, dropped, message: null };
}

function validateEditedItem(raw, segments) {
  const resolved = groundQuizItem({ ...raw, segmentId: null }, segments);
  if (!resolved.ok || resolved.repaired) {
    return {
      ok: false,
      message: resolved.reason === 'timestamp' || resolved.repaired
        ? '時間點對不上這支影片的逐字稿片段。'
        : '題目、選項、正確答案與解釋都需要完整的中文內容。',
    };
  }
  return { ok: true, item: resolved.item, message: null };
}

module.exports = {
  groundQuizItems,
  validateEditedItem,
};
