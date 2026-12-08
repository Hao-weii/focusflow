const Video = require('../models/video.model');
const VideoSegment = require('../models/videoSegment.model');
const VideoSummary = require('../models/videoSummary.model');
const AppError = require('../utils/appError');
const { assertObjectId } = require('../utils/objectId');
const env = require('../config/env');
const { fetchWithRetry } = require('../utils/providerRequest');
const {
  getCourseByIdOrThrow,
  assertCanAccessCourse,
  assertCanManageCourse,
} = require('./courseAccess.service');
const { groundSummaryPoints, validateEditedPoints } = require('./summaryGrounding.service');

const GENERATION_ATTEMPTS = 2;

function resolveSummaryProvider() {
  if (process.env.SUMMARY_PROVIDER) return process.env.SUMMARY_PROVIDER;
  if (process.env.NODE_ENV === 'test') return 'mock';
  return env.summaryProvider || 'gemini';
}

function collectVideoIds(video) {
  return [...new Set([video?._id, video?.id, video?.videoId, video?.video_id]
    .filter((value) => value != null && String(value) !== '')
    .map((value) => String(value?._id || value)))];
}

function videoDuration(video) {
  const value = Number(video?.durationSec ?? video?.duration_sec);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function videoBelongsToCourse(video, course) {
  const ownerId = String(video.courseId?._id || video.courseId || '');
  if (ownerId && ownerId === String(course._id)) return true;
  return (course.videoIds || []).some((item) => String(item?._id || item) === String(video._id));
}

function toPlain(document) {
  if (!document) return null;
  return typeof document.toObject === 'function' ? document.toObject() : document;
}

function presentSummary(document, video) {
  const videoId = String(video._id);
  if (!document) {
    return {
      videoId,
      status: 'not_generated',
      source: null,
      points: [],
      failureMessage: null,
      updatedAt: null,
    };
  }
  return {
    videoId,
    status: document.status,
    source: document.source || null,
    points: (document.points || []).map((point) => ({
      text: point.text,
      startSec: point.startSec,
    })),
    failureMessage: document.failureMessage || null,
    updatedAt: document.updatedAt || null,
  };
}

function usableSegments(segments) {
  return (segments || []).filter((segment) => {
    const text = String(segment?.text || '').trim();
    const start = Number(segment?.startSec);
    const end = Number(segment?.endSec);
    return text && Number.isFinite(start) && Number.isFinite(end) && end >= start;
  });
}

function clipTranscript(text) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  return value.length > 42 ? `${value.slice(0, 42)}…` : value;
}

function mockPointsFromTranscript(segments) {
  const lines = [];
  for (const segment of segments) {
    const start = Number(segment.startSec);
    const end = Number(segment.endSec);
    lines.push({ text: `重點：${clipTranscript(segment.text)}`, startSec: start, segmentId: segment.segmentId || segment.chunkId || null });
    const mid = start + ((end - start) / 2);
    if (mid > start && mid <= end && lines.length < 4) {
      lines.push({ text: `接著：${clipTranscript(segment.text)}`, startSec: mid, segmentId: segment.segmentId || segment.chunkId || null });
    }
    if (lines.length >= 4) break;
  }
  while (lines.length < 3 && lines[0]) lines.push({ ...lines[0], text: `補充：${clipTranscript(segments[0].text)}` });
  return lines.slice(0, 4);
}

function buildPrompt(segments, videoTitle) {
  const evidence = segments.map((segment, index) => [
    `#${index + 1}`,
    `segmentId=${segment.segmentId || segment.chunkId || segment._id}`,
    `startSec=${segment.startSec}`,
    `endSec=${segment.endSec}`,
    String(segment.text || '').trim(),
  ].join(' ')).join('\n');

  return [
    `請只根據下面這支影片「${videoTitle || '課程影片'}」的逐字稿，整理 3 到 8 個繁體中文重點。`,
    '每個重點都要能在逐字稿裡找到依據。startSec 必須落在所引用 segment 的 startSec 與 endSec 之間。',
    '不要使用逐字稿以外的知識，不要捏造時間。',
    '只輸出 JSON，格式為 {"points":[{"text":"繁體中文重點","startSec":12,"segmentId":"片段id"}]}。',
    evidence,
  ].join('\n');
}

function parseJsonPayload(rawText) {
  const trimmed = String(rawText || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start === -1 || end <= start) {
    throw new AppError('Summary output is not JSON.', 502, 'SUMMARY_OUTPUT_INVALID');
  }
  try {
    return JSON.parse(trimmed.slice(start, end + 1));
  } catch {
    throw new AppError('Summary output is not valid JSON.', 502, 'SUMMARY_OUTPUT_INVALID');
  }
}

async function callGemini(prompt) {
  const key = env.geminiApiKey;
  if (!key) {
    throw new AppError('GEMINI_API_KEY is required for summary generation.', 500, 'SUMMARY_PROVIDER_NOT_CONFIGURED');
  }
  // 逾時含讀完回應本文；逾時或連不上算一次產生失敗，由外層的重試次數決定要不要再試。
  let response;
  try {
    response = await fetchWithRetry(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(env.geminiChatModel)}:generateContent`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: '你是課程影片助教。只根據提供的逐字稿整理繁體中文重點，並標上逐字稿裡的時間。' }] },
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: 'application/json' },
        }),
      },
      { timeoutMs: env.qaAnswerTimeoutMs, retries: 0 },
    );
  } catch (error) {
    throw new AppError('Summary provider failed.', 502, 'SUMMARY_GENERATION_FAILED', {
      timedOut: error?.name === 'TimeoutError',
    });
  }
  if (!response.ok) {
    throw new AppError('Summary provider failed.', 502, 'SUMMARY_GENERATION_FAILED');
  }
  let payload;
  try {
    payload = await response.json();
  } catch (error) {
    throw new AppError('Summary provider failed.', 502, 'SUMMARY_GENERATION_FAILED', {
      timedOut: error?.name === 'TimeoutError',
    });
  }
  const parts = payload?.candidates?.[0]?.content?.parts;
  return Array.isArray(parts) ? parts.map((part) => part?.text || '').join('').trim() : '';
}

async function defaultGenerate({ segments, videoTitle }) {
  if (resolveSummaryProvider() === 'mock') {
    return JSON.stringify({ points: mockPointsFromTranscript(segments) });
  }
  return callGemini(buildPrompt(segments, videoTitle));
}

async function loadCourseVideo({ user, courseId, videoId, manage }) {
  assertObjectId(courseId, 'course');
  assertObjectId(videoId, 'video');
  const course = await getCourseByIdOrThrow(courseId);
  if (manage) await assertCanManageCourse(user, course);
  else await assertCanAccessCourse(user, course);
  const video = toPlain(await Video.findById(videoId));
  if (!video || !videoBelongsToCourse(video, course)) {
    throw new AppError('Video not found.', 404, 'VIDEO_NOT_FOUND');
  }
  return { course, video };
}

async function loadSegments(video) {
  const ids = collectVideoIds(video);
  if (!ids.length) return [];
  const segments = await VideoSegment.find({
    $or: [{ videoId: { $in: ids } }, { video_id: { $in: ids } }],
  }).select('segmentId chunkId videoId startSec endSec text');
  return usableSegments(toPlain(segments) || []);
}

async function saveSummary({ video, user, status, source, points, failureMessage }) {
  const saved = await VideoSummary.findOneAndUpdate(
    { videoId: video._id },
    {
      $set: {
        courseId: video.courseId?._id || video.courseId,
        status,
        source,
        points,
        failureMessage: failureMessage || null,
        updatedBy: user.id,
        updatedAt: new Date(),
      },
      $setOnInsert: { createdAt: new Date() },
    },
    { upsert: true, new: true },
  );
  return presentSummary(toPlain(saved), video);
}

async function getVideoSummary({ user, courseId, videoId }) {
  const { video } = await loadCourseVideo({ user, courseId, videoId, manage: false });
  const existing = toPlain(await VideoSummary.findOne({ videoId: video._id }));
  if (!existing) {
    const segments = await loadSegments(video);
    if (!segments.length) {
      return {
        videoId: String(video._id),
        status: 'no_transcript',
        source: null,
        points: [],
        failureMessage: '這支影片還沒有逐字稿，無法產生重點。',
        updatedAt: null,
      };
    }
  }
  return presentSummary(existing, video);
}

async function generateVideoSummary({ user, courseId, videoId, generate = null }) {
  const { video } = await loadCourseVideo({ user, courseId, videoId, manage: true });
  const segments = await loadSegments(video);
  if (!segments.length) {
    return saveSummary({
      video,
      user,
      status: 'no_transcript',
      source: 'generated',
      points: [],
      failureMessage: '這支影片還沒有逐字稿，無法產生重點。',
    });
  }

  const generator = generate || defaultGenerate;
  let failureMessage = '重點整理產生失敗。';
  for (let attempt = 1; attempt <= GENERATION_ATTEMPTS; attempt += 1) {
    let parsed;
    try {
      const raw = await generator({ segments, videoTitle: video.title, attempt, previousError: attempt > 1 ? failureMessage : null });
      parsed = parseJsonPayload(raw);
    } catch (error) {
      failureMessage = error?.code === 'SUMMARY_PROVIDER_NOT_CONFIGURED'
        ? '重點整理服務尚未設定。'
        : '重點整理產生失敗。';
      continue;
    }
    const grounded = groundSummaryPoints(parsed?.points, segments);
    if (!grounded.ok) {
      failureMessage = grounded.message;
      continue;
    }
    return saveSummary({
      video,
      user,
      status: 'ready',
      source: 'generated',
      points: grounded.points,
      failureMessage: null,
    });
  }

  return saveSummary({
    video,
    user,
    status: 'failed',
    source: 'generated',
    points: [],
    failureMessage,
  });
}

async function updateVideoSummary({ user, courseId, videoId, points }) {
  const { video } = await loadCourseVideo({ user, courseId, videoId, manage: true });
  const segments = await loadSegments(video);
  const validated = validateEditedPoints(points, { segments, durationSec: videoDuration(video) });
  if (!validated.ok) {
    throw new AppError(validated.message, 422, 'SUMMARY_INVALID');
  }
  return saveSummary({
    video,
    user,
    status: 'ready',
    source: 'edited',
    points: validated.points,
    failureMessage: null,
  });
}

module.exports = {
  getVideoSummary,
  generateVideoSummary,
  updateVideoSummary,
  resolveSummaryProvider,
  collectVideoIds,
};
