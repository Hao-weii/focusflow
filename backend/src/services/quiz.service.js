const Video = require('../models/video.model');
const VideoSegment = require('../models/videoSegment.model');
const Quiz = require('../models/quiz.model');
const QuizItem = require('../models/quizItem.model');
const QuizAttempt = require('../models/quizAttempt.model');
const AppError = require('../utils/appError');
const { assertObjectId } = require('../utils/objectId');
const env = require('../config/env');
const { fetchWithRetry } = require('../utils/providerRequest');
const {
  getCourseByIdOrThrow,
  assertCanAccessCourse,
  assertCanManageCourse,
} = require('./courseAccess.service');
const { collectVideoIds } = require('./videoSummary.service');
const { groundQuizItems, validateEditedItem } = require('./quizGrounding.service');

const GENERATION_ATTEMPTS = 2;
const NO_TRANSCRIPT_MESSAGE = '這支影片還沒有逐字稿，無法產生測驗。';
const NOT_PUBLISHED_MESSAGE = '這支影片還沒有已發布的測驗。';

function resolveQuizProvider() {
  if (process.env.QUIZ_PROVIDER) return process.env.QUIZ_PROVIDER;
  if (process.env.NODE_ENV === 'test') return 'mock';
  return env.quizProvider || 'gemini';
}

function toPlain(document) {
  if (!document) return null;
  if (Array.isArray(document)) return document.map((item) => toPlain(item));
  return typeof document.toObject === 'function' ? document.toObject() : document;
}

function idOf(value) {
  return value == null || value === '' ? '' : String(value?._id || value);
}

function videoBelongsToCourse(video, course) {
  const ownerId = idOf(video.courseId);
  if (ownerId && ownerId === idOf(course._id)) return true;
  return (course.videoIds || []).some((item) => idOf(item) === idOf(video._id));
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
  return value.length > 36 ? `${value.slice(0, 36)}…` : value;
}

function similarDistractor(source, correct, used) {
  const clipped = clipTranscript(source).slice(0, Math.max(4, correct.length));
  let candidate = clipped && clipped !== correct ? clipped : `${correct.slice(0, Math.max(2, correct.length - 1))}後`;
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = `${clipped || correct}`.slice(0, Math.max(2, correct.length - 1)) + suffix;
    suffix += 1;
  }
  used.add(candidate);
  return candidate;
}

function mockItemsFromTranscript(segments) {
  const items = segments.slice(0, 3).map((segment, index) => {
    const excerpt = clipTranscript(segment.text);
    const pool = segments.filter((_, other) => other !== index).map((other) => other.text);
    const used = new Set([excerpt]);
    const distractors = [0, 1, 2].map((offset) => similarDistractor(pool[offset] || pool[0] || excerpt, excerpt, used));
    return {
      question: `這段在說什麼：${excerpt}`,
      options: [excerpt, ...distractors],
      correctIndex: 0,
      explanation: `依據這段逐字稿：${excerpt}`,
      startSec: Number(segment.startSec),
      segmentId: segment.segmentId || segment.chunkId || null,
    };
  });
  items.push({
    question: '這題的時間是捏造的。',
    options: ['片段裡的另一種講法', '前後文的其他步驟', '相近但不是這句的說明'],
    correctIndex: 0,
    explanation: '時間對不上逐字稿，這題不該被存下來。',
    startSec: 99999,
    segmentId: 'missing-segment',
  });
  return items;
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
    `請只根據下面這支影片「${videoTitle || '課程影片'}」的逐字稿，出 2 到 4 題繁體中文選擇題。`,
    '每一題都要能在逐字稿裡找到依據。startSec 必須落在所引用 segment 的 startSec 與 endSec 之間。',
    '每題 4 個選項，只有一個正確答案。錯誤選項必須是這支影片裡說得通的講法，長度和語氣要接近正確答案。',
    '禁止使用「以上皆非」「無法從這支影片判斷」「影片沒有提到」這類填充選項。',
    '不要使用逐字稿以外的知識，不要捏造時間。',
    '只輸出 JSON，格式為 {"items":[{"question":"題目","options":["選項","選項","選項","選項"],"correctIndex":0,"explanation":"為什麼這是答案","startSec":12,"segmentId":"片段id"}]}。',
    evidence,
  ].join('\n');
}

function parseJsonPayload(rawText) {
  const trimmed = String(rawText || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start === -1 || end <= start) {
    throw new AppError('Quiz output is not JSON.', 502, 'QUIZ_OUTPUT_INVALID');
  }
  try {
    return JSON.parse(trimmed.slice(start, end + 1));
  } catch {
    throw new AppError('Quiz output is not valid JSON.', 502, 'QUIZ_OUTPUT_INVALID');
  }
}

async function callGemini(prompt) {
  const key = env.geminiApiKey;
  if (!key) {
    throw new AppError('GEMINI_API_KEY is required for quiz generation.', 500, 'QUIZ_PROVIDER_NOT_CONFIGURED');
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
          systemInstruction: { parts: [{ text: '你是課程影片助教。只根據提供的逐字稿出繁體中文選擇題，並標上逐字稿裡的時間。' }] },
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: 'application/json' },
        }),
      },
      { timeoutMs: env.qaAnswerTimeoutMs, retries: 0 },
    );
  } catch (error) {
    throw new AppError('Quiz provider failed.', 502, 'QUIZ_GENERATION_FAILED', {
      timedOut: error?.name === 'TimeoutError',
    });
  }
  if (!response.ok) {
    throw new AppError('Quiz provider failed.', 502, 'QUIZ_GENERATION_FAILED');
  }
  let payload;
  try {
    payload = await response.json();
  } catch (error) {
    throw new AppError('Quiz provider failed.', 502, 'QUIZ_GENERATION_FAILED', {
      timedOut: error?.name === 'TimeoutError',
    });
  }
  const parts = payload?.candidates?.[0]?.content?.parts;
  return Array.isArray(parts) ? parts.map((part) => part?.text || '').join('').trim() : '';
}

async function defaultGenerate({ segments, videoTitle }) {
  if (resolveQuizProvider() === 'mock') {
    return JSON.stringify({ items: mockItemsFromTranscript(segments) });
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

function presentItem(item, { includeAnswers }) {
  const presented = {
    id: idOf(item._id),
    question: item.question,
    options: item.options || [],
    startSec: item.startSec,
    order: item.order,
  };
  if (includeAnswers) {
    presented.correctIndex = item.correctIndex;
    presented.explanation = item.explanation;
  }
  return presented;
}

function presentQuiz(quiz, items, video, { includeAnswers }) {
  const videoId = idOf(video._id);
  if (!quiz) {
    return {
      videoId,
      status: 'not_generated',
      failureMessage: '尚未產生測驗。按下按鈕後才會出題。',
      publishedAt: null,
      items: [],
    };
  }

  const published = quiz.status === 'published';
  const visibleItems = includeAnswers || published ? items : [];
  let status = quiz.status;
  let failureMessage = quiz.failureMessage || null;
  if (!includeAnswers && !published) {
    if (quiz.status === 'no_transcript') {
      failureMessage = quiz.failureMessage || NO_TRANSCRIPT_MESSAGE;
    } else if (quiz.status === 'failed') {
      failureMessage = quiz.failureMessage || '測驗產生失敗。';
    } else {
      status = 'not_published';
      failureMessage = NOT_PUBLISHED_MESSAGE;
    }
  }

  return {
    videoId,
    status,
    failureMessage,
    publishedAt: published ? (quiz.publishedAt || null) : null,
    items: visibleItems
      .slice()
      .sort((left, right) => (left.order ?? 0) - (right.order ?? 0))
      .map((item) => presentItem(item, { includeAnswers: includeAnswers && (published || quiz.status === 'draft') })),
  };
}

async function loadQuizBundle(video) {
  const quiz = toPlain(await Quiz.findOne({ videoId: video._id }));
  if (!quiz) return { quiz: null, items: [] };
  const items = toPlain(await QuizItem.find({ quizId: quiz._id }).sort({ order: 1 })) || [];
  return { quiz, items };
}

async function saveQuiz({ video, user, status, failureMessage, publishedAt = null }) {
  const update = {
    $set: {
      courseId: video.courseId?._id || video.courseId,
      status,
      failureMessage: failureMessage || null,
      publishedAt,
      updatedBy: user.id,
      updatedAt: new Date(),
    },
    $setOnInsert: { createdAt: new Date() },
  };
  const saved = await Quiz.findOneAndUpdate({ videoId: video._id }, update, { upsert: true, new: true });
  return toPlain(saved);
}

async function replaceItems(quiz, video, items) {
  await QuizItem.deleteMany({ quizId: quiz._id });
  if (!items.length) return [];
  const courseId = video.courseId?._id || video.courseId;
  return toPlain(await QuizItem.insertMany(items.map((item, order) => ({
    quizId: quiz._id,
    courseId,
    videoId: video._id,
    question: item.question,
    options: item.options,
    correctIndex: item.correctIndex,
    explanation: item.explanation,
    startSec: item.startSec,
    segmentId: item.segmentId || null,
    order,
  })))) || [];
}

async function getVideoQuiz({ user, courseId, videoId }) {
  const { video } = await loadCourseVideo({ user, courseId, videoId, manage: false });
  const manage = await canManage(user, courseId);
  const { quiz, items } = await loadQuizBundle(video);
  if (!quiz) {
    const segments = await loadSegments(video);
    if (!segments.length) {
      return {
        videoId: idOf(video._id),
        status: 'no_transcript',
        failureMessage: NO_TRANSCRIPT_MESSAGE,
        publishedAt: null,
        items: [],
      };
    }
    if (!manage) {
      return {
        videoId: idOf(video._id),
        status: 'not_published',
        failureMessage: NOT_PUBLISHED_MESSAGE,
        publishedAt: null,
        items: [],
      };
    }
  }
  return presentQuiz(quiz, items, video, { includeAnswers: manage });
}

async function canManage(user, courseId) {
  try {
    const course = await getCourseByIdOrThrow(courseId);
    await assertCanManageCourse(user, course);
    return true;
  } catch (error) {
    if (error?.code === 'COURSE_MANAGE_DENIED' || error?.statusCode === 403) return false;
    throw error;
  }
}

async function generateVideoQuiz({ user, courseId, videoId, generate = null }) {
  const { video } = await loadCourseVideo({ user, courseId, videoId, manage: true });
  const segments = await loadSegments(video);
  if (!segments.length) {
    const quiz = await saveQuiz({
      video,
      user,
      status: 'no_transcript',
      failureMessage: NO_TRANSCRIPT_MESSAGE,
      publishedAt: null,
    });
    await replaceItems(quiz, video, []);
    return presentQuiz(quiz, [], video, { includeAnswers: true });
  }

  const generator = generate || defaultGenerate;
  let failureMessage = '測驗產生失敗。';
  for (let attempt = 1; attempt <= GENERATION_ATTEMPTS; attempt += 1) {
    let parsed;
    try {
      const raw = await generator({
        segments,
        videoTitle: video.title,
        attempt,
        previousError: attempt > 1 ? failureMessage : null,
      });
      parsed = parseJsonPayload(raw);
    } catch (error) {
      failureMessage = error?.code === 'QUIZ_PROVIDER_NOT_CONFIGURED'
        ? '測驗服務尚未設定。'
        : '測驗產生失敗。';
      continue;
    }
    const grounded = groundQuizItems(parsed?.items, segments);
    if (!grounded.ok) {
      failureMessage = grounded.message;
      continue;
    }
    const quiz = await saveQuiz({
      video,
      user,
      status: 'draft',
      failureMessage: null,
      publishedAt: null,
    });
    const items = await replaceItems(quiz, video, grounded.items);
    return presentQuiz(quiz, items, video, { includeAnswers: true });
  }

  const quiz = await saveQuiz({
    video,
    user,
    status: 'failed',
    failureMessage,
    publishedAt: null,
  });
  await replaceItems(quiz, video, []);
  return presentQuiz(quiz, [], video, { includeAnswers: true });
}

async function requireManagedItem({ user, courseId, videoId, itemId }) {
  assertObjectId(itemId, 'quiz item');
  const { video } = await loadCourseVideo({ user, courseId, videoId, manage: true });
  const { quiz, items } = await loadQuizBundle(video);
  const item = items.find((entry) => idOf(entry._id) === String(itemId));
  if (!quiz || !item) throw new AppError('Quiz item not found.', 404, 'QUIZ_ITEM_NOT_FOUND');
  return { video, quiz, items, item };
}

async function updateQuizItem({ user, courseId, videoId, itemId, item: rawItem }) {
  const { video, quiz, item } = await requireManagedItem({ user, courseId, videoId, itemId });
  const segments = await loadSegments(video);
  const validated = validateEditedItem(rawItem, segments);
  if (!validated.ok) throw new AppError(validated.message, 422, 'QUIZ_INVALID');
  const saved = toPlain(await QuizItem.findOneAndUpdate(
    { _id: item._id, quizId: quiz._id },
    {
      $set: {
        question: validated.item.question,
        options: validated.item.options,
        correctIndex: validated.item.correctIndex,
        explanation: validated.item.explanation,
        startSec: validated.item.startSec,
        segmentId: validated.item.segmentId,
        updatedAt: new Date(),
      },
    },
    { new: true },
  ));
  await saveQuiz({
    video,
    user,
    status: quiz.status === 'published' ? 'published' : 'draft',
    failureMessage: null,
    publishedAt: quiz.status === 'published' ? (quiz.publishedAt || new Date()) : null,
  });
  const { items } = await loadQuizBundle(video);
  const quizNow = toPlain(await Quiz.findOne({ videoId: video._id }));
  return {
    quiz: presentQuiz(quizNow, items, video, { includeAnswers: true }),
    item: presentItem(saved || { ...item, ...validated.item }, { includeAnswers: true }),
  };
}

async function deleteQuizItem({ user, courseId, videoId, itemId }) {
  const { video, quiz, items } = await requireManagedItem({ user, courseId, videoId, itemId });
  await QuizItem.deleteOne({ _id: itemId, quizId: quiz._id });
  const remaining = items.filter((entry) => idOf(entry._id) !== String(itemId));
  const nextStatus = quiz.status === 'published' && remaining.length ? 'published' : 'draft';
  await saveQuiz({
    video,
    user,
    status: quiz.status === 'failed' || quiz.status === 'no_transcript' ? 'draft' : nextStatus,
    failureMessage: null,
    publishedAt: nextStatus === 'published' ? (quiz.publishedAt || new Date()) : null,
  });
  const quizNow = toPlain(await Quiz.findOne({ videoId: video._id }));
  return presentQuiz(quizNow, remaining, video, { includeAnswers: true });
}

async function publishVideoQuiz({ user, courseId, videoId }) {
  const { video } = await loadCourseVideo({ user, courseId, videoId, manage: true });
  const { quiz, items } = await loadQuizBundle(video);
  if (!quiz || !items.length || quiz.status === 'failed' || quiz.status === 'no_transcript') {
    throw new AppError('Publish requires at least one grounded quiz item.', 422, 'QUIZ_INVALID');
  }
  const publishedAt = new Date();
  await saveQuiz({
    video,
    user,
    status: 'published',
    failureMessage: null,
    publishedAt,
  });
  const quizNow = toPlain(await Quiz.findOne({ videoId: video._id }));
  return presentQuiz(quizNow, items, video, { includeAnswers: true });
}

async function submitQuizAttempt({ user, courseId, videoId, itemId, chosenIndex }) {
  assertObjectId(itemId, 'quiz item');
  const { video } = await loadCourseVideo({ user, courseId, videoId, manage: false });
  const { quiz, items } = await loadQuizBundle(video);
  if (!quiz || quiz.status !== 'published') {
    throw new AppError('Quiz is not published.', 409, 'QUIZ_NOT_PUBLISHED');
  }
  const item = items.find((entry) => idOf(entry._id) === String(itemId));
  if (!item) throw new AppError('Quiz item not found.', 404, 'QUIZ_ITEM_NOT_FOUND');
  const index = Number(chosenIndex);
  if (!Number.isInteger(index) || index < 0 || index >= (item.options || []).length) {
    throw new AppError('Choose one of the options.', 422, 'QUIZ_INVALID');
  }
  const correct = index === item.correctIndex;
  const attempt = toPlain(await QuizAttempt.create({
    quizItemId: item._id,
    quizId: quiz._id,
    courseId: video.courseId?._id || video.courseId,
    videoId: video._id,
    userId: user.id,
    chosenIndex: index,
    correct,
    question: item.question,
    options: item.options,
    correctIndex: item.correctIndex,
    explanation: item.explanation,
    startSec: item.startSec,
    answeredAt: new Date(),
  }));
  return {
    id: idOf(attempt._id),
    itemId: idOf(item._id),
    correct,
    chosenIndex: index,
    correctIndex: item.correctIndex,
    explanation: item.explanation,
    startSec: item.startSec,
    question: item.question,
  };
}

// courseId 有值時只找這門課的測驗：同一支 YouTube 影片放在別門課時，
// 不要給學生點不進去的連結。
async function listPublishedQuizLinks(videoKeys, { courseId = null } = {}) {
  const keys = [...new Set((videoKeys || [])
    .filter((value) => value != null && String(value) !== '')
    .map((value) => String(value?._id || value)))];
  if (!keys.length) return [];
  const videos = toPlain(await Video.find({
    $or: [
      { _id: { $in: keys } },
      { videoId: { $in: keys } },
      { video_id: { $in: keys } },
    ],
  })) || [];
  const candidateIds = [...new Set([...keys, ...videos.map((video) => video._id)])];
  const quizFilter = { status: 'published', videoId: { $in: candidateIds } };
  if (courseId) quizFilter.courseId = courseId?._id || courseId;
  const quizzes = toPlain(await Quiz.find(quizFilter)) || [];
  const titleById = new Map(videos.map((video) => [idOf(video._id), video.title || '課程影片']));
  return quizzes.map((quiz) => ({
    videoId: idOf(quiz.videoId),
    courseId: idOf(quiz.courseId),
    videoTitle: titleById.get(idOf(quiz.videoId)) || '課程影片',
    path: `/app/courses?courseId=${encodeURIComponent(idOf(quiz.courseId))}&videoId=${encodeURIComponent(idOf(quiz.videoId))}`,
  }));
}

module.exports = {
  getVideoQuiz,
  generateVideoQuiz,
  updateQuizItem,
  deleteQuizItem,
  publishVideoQuiz,
  submitQuizAttempt,
  listPublishedQuizLinks,
  resolveQuizProvider,
};
