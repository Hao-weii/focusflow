const MIN_POINTS = 3;
const MAX_POINTS = 8;
const MAX_TEXT_LENGTH = 200;

function hasHan(text) {
  return /[\u4e00-\u9fff]/.test(text);
}

function finiteNumber(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function segmentBounds(segment) {
  const start = finiteNumber(segment?.startSec ?? segment?.start_sec);
  const end = finiteNumber(segment?.endSec ?? segment?.end_sec);
  if (start == null || end == null || end < start) return null;
  return { start, end };
}

function segmentKey(segment) {
  const key = segment?.segmentId || segment?.chunkId || segment?._id || null;
  return key == null || key === '' ? null : String(key);
}

function timeInSegment(time, segment) {
  const bounds = segmentBounds(segment);
  if (!bounds || time == null) return false;
  return time >= bounds.start && time <= bounds.end;
}

function findSegment(segments, segmentId) {
  if (segmentId == null || segmentId === '') return null;
  const key = String(segmentId);
  return (segments || []).find((segment) => (
    String(segment.segmentId || '') === key
    || String(segment.chunkId || '') === key
    || String(segment._id || '') === key
  )) || null;
}

function normalizeText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function groundTimestamp(raw, segments) {
  const cited = findSegment(segments, raw?.segmentId);
  const time = finiteNumber(raw?.startSec);
  if (cited && timeInSegment(time, cited)) {
    return { ok: true, repaired: false, startSec: time, segmentId: segmentKey(cited) };
  }

  const citedBounds = cited ? segmentBounds(cited) : null;
  if (citedBounds) {
    return { ok: true, repaired: true, startSec: citedBounds.start, segmentId: segmentKey(cited) };
  }

  const container = (segments || []).find((segment) => timeInSegment(time, segment));
  if (!container) {
    return { ok: false, reason: 'timestamp', startSec: raw?.startSec ?? null, segmentId: raw?.segmentId ?? null };
  }
  return { ok: true, repaired: false, startSec: time, segmentId: segmentKey(container) };
}

function resolveGeneratedPoint(point, segments) {
  const text = normalizeText(point?.text);
  if (!text || text.length > MAX_TEXT_LENGTH || !hasHan(text)) {
    return { ok: false, reason: 'text' };
  }

  const grounded = groundTimestamp(point, segments);
  if (!grounded.ok) return { ok: false, reason: 'timestamp' };
  return {
    ok: true,
    repaired: grounded.repaired,
    point: { text, startSec: grounded.startSec, segmentId: grounded.segmentId },
  };
}

function groundSummaryPoints(rawPoints, segments) {
  const points = [];
  const dropped = [];
  for (const raw of Array.isArray(rawPoints) ? rawPoints : []) {
    const resolved = resolveGeneratedPoint(raw, segments);
    if (!resolved.ok) {
      dropped.push({
        reason: resolved.reason,
        startSec: raw?.startSec ?? null,
        segmentId: raw?.segmentId ?? null,
      });
      continue;
    }
    points.push(resolved.point);
    if (points.length === MAX_POINTS) break;
  }

  if (points.length < MIN_POINTS) {
    return {
      ok: false,
      points: [],
      dropped,
      message: '重點整理無法對上這支影片的逐字稿時間。',
    };
  }

  return { ok: true, points, dropped, message: null };
}

function validateEditedPoints(rawPoints, { segments = [], durationSec = null } = {}) {
  const list = Array.isArray(rawPoints) ? rawPoints : null;
  if (!list || list.length < MIN_POINTS || list.length > MAX_POINTS) {
    return { ok: false, message: '重點需要 3 到 8 點。' };
  }

  const duration = finiteNumber(durationSec);
  const hasDuration = duration != null && duration > 0;
  const usable = segments.filter((segment) => segmentBounds(segment));
  if (!hasDuration && !usable.length) {
    return { ok: false, message: '這支影片沒有可核對的長度或逐字稿，無法儲存時間。' };
  }

  const points = [];
  for (const raw of list) {
    const text = normalizeText(raw?.text);
    const time = finiteNumber(raw?.startSec);
    if (!text || text.length > MAX_TEXT_LENGTH || !hasHan(text) || time == null || time < 0) {
      return { ok: false, message: '每一點都需要中文說明，以及不小於 0 的時間。' };
    }
    const withinDuration = hasDuration && time <= duration;
    const container = usable.find((segment) => timeInSegment(time, segment));
    if (!withinDuration && !container) {
      return { ok: false, message: '有一個時間點超出影片長度，也對不上逐字稿片段。' };
    }
    points.push({ text, startSec: time, segmentId: container ? segmentKey(container) : null });
  }

  return { ok: true, points, message: null };
}

module.exports = {
  MIN_POINTS,
  MAX_POINTS,
  groundTimestamp,
  groundSummaryPoints,
  validateEditedPoints,
  segmentBounds,
};
