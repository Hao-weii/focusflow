const assert = require('node:assert/strict');
const { after, before, beforeEach, describe, it } = require('node:test');
const {
  env,
  ids,
  newObjectId,
  resetStore,
  startServer,
  stopServer,
  jsonRequest,
  loginAs,
  postLineWebhook,
  createLineSignature,
  store,
} = require('./helpers/backendTestHarness');
const { QUESTION_STATUSES } = require('../src/constants/enums');
const { groundSummaryPoints, validateEditedPoints } = require('../src/services/summaryGrounding.service');
const { aggregateQuestionHeatmap } = require('../src/services/questionHeatmap.service');
const { generateVideoSummary, updateVideoSummary } = require('../src/services/videoSummary.service');
const { buildAnswerFlexMessage } = require('../src/services/line.service');

const segments = [
  { segmentId: 'seg-a', startSec: 10, endSec: 20, text: '遞迴是函式呼叫自己。' },
  { segmentId: 'seg-b', startSec: 30, endSec: 45, text: '基底條件讓遞迴停下來。' },
  { segmentId: 'seg-c', startSec: 50, endSec: 70, text: '每次呼叫都把問題變小。' },
];

function teacherUser() {
  return { id: ids.teacher, role: 'teacher' };
}

function points(startSecs) {
  return startSecs.map((startSec, index) => ({ text: `重點${index + 1}：說明課程內容。`, startSec }));
}

describe('summary grounding', () => {
  it('repairs a bad timestamp onto the cited segment and drops an unverified point', () => {
    const result = groundSummaryPoints([
      { text: '遞迴會呼叫自己。', startSec: 12, segmentId: 'seg-a' },
      { text: '要有基底條件。', startSec: 99999, segmentId: 'seg-b' },
      { text: '問題會越來越小。', startSec: 55, segmentId: 'seg-c' },
      { text: '這句不在逐字稿裡。', startSec: 5000, segmentId: 'missing' },
    ], segments);

    assert.equal(result.ok, true);
    assert.deepEqual(result.points.map((point) => point.startSec), [12, 30, 55]);
    assert.equal(result.points.some((point) => point.startSec === 99999 || point.startSec === 5000), false);
    assert.equal(result.dropped.some((item) => item.segmentId === 'missing'), true);
  });

  it('does not keep any timestamp when too few points match the transcript', () => {
    const result = groundSummaryPoints([
      { text: '只有捏造的時間。', startSec: 99999, segmentId: 'missing' },
      { text: '第二點也不在片段裡。', startSec: 88888, segmentId: 'also-missing' },
    ], segments);

    assert.equal(result.ok, false);
    assert.deepEqual(result.points, []);
  });

  it('edited timestamps must fall inside the video length or a transcript segment', () => {
    const accepted = validateEditedPoints(points([12, 40, 90]), { segments, durationSec: 120 });
    const rejected = validateEditedPoints(points([12, 40, 500]), { segments, durationSec: 120 });
    const segmentOnly = validateEditedPoints(points([12, 40, 90]), { segments, durationSec: null });

    assert.equal(accepted.ok, true);
    assert.equal(accepted.points[2].startSec, 90);
    assert.equal(rejected.ok, false);
    assert.equal(segmentOnly.ok, false);
  });
});

describe('question heatmap aggregation', () => {
  it('counts answered timestamps and excludes no-evidence questions', () => {
    const heatmap = aggregateQuestionHeatmap([
      { status: QUESTION_STATUSES.ANSWERED, matches: [{ videoId: 'video-1', startSec: 15 }] },
      { status: QUESTION_STATUSES.ANSWERED, matches: [{ videoId: 'video-1', startSec: 18 }] },
      { status: QUESTION_STATUSES.NO_MATCH, matches: [{ videoId: 'video-1', startSec: 15 }] },
      { status: QUESTION_STATUSES.NO_MATCH, matches: [] },
      { status: QUESTION_STATUSES.ANSWERED, matches: [{ videoId: 'video-1', startSec: null }] },
      { status: QUESTION_STATUSES.ANSWERED, matches: [{ videoId: 'other-video', startSec: 15 }] },
      { status: QUESTION_STATUSES.FAILED, matches: [{ videoId: 'video-1', startSec: 15 }] },
    ], { videoIds: ['video-1'], durationSec: 60 });

    assert.equal(heatmap.total, 2);
    assert.equal(heatmap.bins.find((bin) => bin.startSec === 10).count, 2);
    assert.equal(heatmap.bins.reduce((sum, bin) => sum + bin.count, 0), 2);
  });
});

describe('wave 1a routes', () => {
  let serverContext;
  let teacherToken;
  let studentToken;
  let otherToken;

  before(async () => {
    serverContext = await startServer();
  });

  after(async () => {
    await stopServer(serverContext.server);
  });

  beforeEach(async () => {
    resetStore();
    teacherToken = await loginAs(serverContext.baseUrl, 'teacher@focusflow.local', 'Teacher123!');
    studentToken = await loginAs(serverContext.baseUrl, 'student@focusflow.local', 'Student123!');
    otherToken = await loginAs(serverContext.baseUrl, 'teacher2@focusflow.local', 'Teacher123!', 'teacher');
  });

  it('only the course teacher can generate a summary, and a bad model timestamp is not saved', async () => {
    store.videoSegments.push({
      _id: newObjectId(),
      segmentId: 'other-video-segment',
      videoId: 'another-video',
      courseId: ids.publishedCourse,
      startSec: 1,
      endSec: 5,
      text: '別支影片的逐字稿不該被拿來產生重點。',
    });
    const denied = await jsonRequest(
      serverContext.baseUrl,
      `/api/v1/courses/${ids.publishedCourse}/videos/${ids.publishedVideo}/summary`,
      { method: 'POST', token: studentToken },
    );
    assert.equal(denied.status, 403);

    const otherTeacher = await jsonRequest(
      serverContext.baseUrl,
      `/api/v1/courses/${ids.publishedCourse}/videos/${ids.publishedVideo}/summary`,
      { method: 'POST', token: otherToken },
    );
    assert.equal(otherTeacher.status, 403);

    let seenSegmentIds = [];
    const summary = await generateVideoSummary({
      user: teacherUser(),
      courseId: ids.publishedCourse,
      videoId: ids.publishedVideo,
      generate: async ({ segments: evidence }) => {
        seenSegmentIds = evidence.map((segment) => segment.segmentId);
        return JSON.stringify({
          points: [
            { text: '第一點說明身分驗證。', startSec: 12, segmentId: ids.segmentOne },
            { text: '第二點的時間是模型捏造的。', startSec: 99999, segmentId: ids.segmentTwo },
            { text: '第三點說明上傳處理。', startSec: 48, segmentId: ids.segmentTwo },
            { text: '第四點引用了別的片段。', startSec: 3, segmentId: 'other-video-segment' },
          ],
        });
      },
    });

    assert.deepEqual(seenSegmentIds, [ids.segmentOne, ids.segmentTwo]);
    assert.equal(summary.status, 'ready');
    assert.deepEqual(summary.points.map((point) => point.startSec), [12, 40, 48]);
    assert.equal(store.videoSummaries[0].points.some((point) => point.startSec === 99999), false);

    const failed = await generateVideoSummary({
      user: teacherUser(),
      courseId: ids.publishedCourse,
      videoId: ids.publishedVideo,
      generate: async () => JSON.stringify({
        points: [{ text: '完全對不上。', startSec: 99999, segmentId: 'missing' }],
      }),
    });
    assert.equal(failed.status, 'failed');
    assert.deepEqual(failed.points, []);
    assert.deepEqual(store.videoSummaries[0].points, []);
  });

  it('a hanging Gemini summary call times out into the failed state instead of spinning forever', async () => {
    const originalFetch = global.fetch;
    const originalProvider = process.env.SUMMARY_PROVIDER;
    const originalKey = env.geminiEnvironmentApiKey;
    const originalTimeout = env.qaAnswerTimeoutMs;
    let geminiCalls = 0;
    process.env.SUMMARY_PROVIDER = 'gemini';
    env.geminiApiKey = 'wave1a-test-key';
    env.qaAnswerTimeoutMs = 30;
    global.fetch = async (url, options = {}) => {
      if (!String(url).includes('generativelanguage.googleapis.com')) return originalFetch(url, options);
      geminiCalls += 1;
      return new Promise((resolve, reject) => {
        options.signal?.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      });
    };
    try {
      const startedAt = Date.now();
      const summary = await generateVideoSummary({
        user: teacherUser(),
        courseId: ids.publishedCourse,
        videoId: ids.publishedVideo,
      });
      assert.equal(summary.status, 'failed');
      assert.deepEqual(summary.points, []);
      assert.equal(geminiCalls, 2);
      assert.ok(Date.now() - startedAt < 5000);
    } finally {
      global.fetch = originalFetch;
      if (originalProvider === undefined) delete process.env.SUMMARY_PROVIDER;
      else process.env.SUMMARY_PROVIDER = originalProvider;
      env.geminiApiKey = originalKey;
      env.qaAnswerTimeoutMs = originalTimeout;
    }
  });

  it('shows no-transcript and failed states, lets the teacher edit, and lets a student seek the saved points', async () => {
    const beforeGenerate = await jsonRequest(
      serverContext.baseUrl,
      `/api/v1/courses/${ids.teacherCourse}/videos/${ids.teacherVideo}/summary`,
      { token: teacherToken },
    );
    assert.equal(beforeGenerate.status, 200);
    assert.equal(beforeGenerate.body.data.summary.status, 'no_transcript');

    const missing = await jsonRequest(
      serverContext.baseUrl,
      `/api/v1/courses/${ids.teacherCourse}/videos/${ids.teacherVideo}/summary`,
      { method: 'POST', token: teacherToken },
    );
    assert.equal(missing.status, 200);
    assert.equal(missing.body.data.summary.status, 'no_transcript');
    assert.equal(missing.body.data.summary.points.length, 0);

    const generated = await jsonRequest(
      serverContext.baseUrl,
      `/api/v1/courses/${ids.publishedCourse}/videos/${ids.publishedVideo}/summary`,
      { method: 'POST', token: teacherToken },
    );
    assert.equal(generated.status, 200);
    assert.equal(generated.body.data.summary.status, 'ready');
    assert.equal(generated.body.data.summary.points.length >= 3, true);
    assert.equal(generated.body.data.summary.points.length <= 8, true);

    const video = store.videos.find((item) => item._id === ids.publishedVideo);
    video.durationSec = 180;
    const edited = await updateVideoSummary({
      user: teacherUser(),
      courseId: ids.publishedCourse,
      videoId: ids.publishedVideo,
      points: points([12, 40, 100]),
    });
    assert.equal(edited.source, 'edited');
    assert.equal(edited.points[2].startSec, 100);

    const rejected = await jsonRequest(
      serverContext.baseUrl,
      `/api/v1/courses/${ids.publishedCourse}/videos/${ids.publishedVideo}/summary`,
      { method: 'PATCH', token: teacherToken, body: { points: points([12, 40, 999]) } },
    );
    assert.equal(rejected.status, 422);
    assert.equal(store.videoSummaries.find((item) => String(item.videoId) === ids.publishedVideo).points[2].startSec, 100);

    const studentView = await jsonRequest(
      serverContext.baseUrl,
      `/api/v1/courses/${ids.publishedCourse}/videos/${ids.publishedVideo}/summary`,
      { token: studentToken },
    );
    assert.equal(studentView.status, 200);
    assert.equal(studentView.body.data.summary.points[2].startSec, 100);
  });

  it('lists students by question count, drills into questions, and builds a heatmap without no-evidence rows', async () => {
    const quietStudentId = newObjectId();
    store.users.push({
      _id: quietStudentId,
      name: '安靜學生',
      email: 'quiet@focusflow.local',
      role: 'student',
      isActive: true,
      tokenVersion: 0,
      mustChangePassword: false,
    });
    store.enrollments.push({
      _id: newObjectId(),
      studentId: quietStudentId,
      courseId: ids.publishedCourse,
      status: 'active',
    });
    store.questions.push(
      {
        _id: newObjectId(),
        userId: ids.student,
        courseId: ids.publishedCourse,
        question: 'JWT 是什麼？',
        answer: '用來驗證身分。',
        status: QUESTION_STATUSES.ANSWERED,
        source: 'api',
        matches: [{ videoId: ids.publishedVideo, startSec: 15 }],
        askedAt: '2026-12-01T00:00:00.000Z',
      },
      {
        _id: newObjectId(),
        userId: ids.student,
        courseId: ids.publishedCourse,
        question: '這段有提到天氣嗎？',
        answer: '目前資料庫片段不足以回答這個問題。',
        status: QUESTION_STATUSES.NO_MATCH,
        source: 'line',
        matches: [],
        askedAt: '2026-12-02T00:00:00.000Z',
      },
      {
        _id: newObjectId(),
        userId: ids.student,
        courseId: ids.publishedCourse,
        question: '中介層做什麼？',
        answer: '處理請求。',
        status: QUESTION_STATUSES.ANSWERED,
        source: 'api',
        matches: [{ videoId: 'another-video', startSec: 4 }],
        askedAt: '2026-12-03T00:00:00.000Z',
      },
    );

    const studentDenied = await jsonRequest(
      serverContext.baseUrl,
      `/api/v1/courses/${ids.publishedCourse}/question-dashboard/students`,
      { token: studentToken },
    );
    assert.equal(studentDenied.status, 403);
    const otherDenied = await jsonRequest(
      serverContext.baseUrl,
      `/api/v1/courses/${ids.publishedCourse}/videos/${ids.publishedVideo}/question-heatmap`,
      { token: otherToken },
    );
    assert.equal(otherDenied.status, 403);

    const descending = await jsonRequest(
      serverContext.baseUrl,
      `/api/v1/courses/${ids.publishedCourse}/question-dashboard/students?sort=count&order=desc`,
      { token: teacherToken },
    );
    assert.equal(descending.status, 200);
    assert.equal(descending.body.data.students[0].userId, ids.student);
    assert.equal(descending.body.data.students[0].questionCount, 3);
    assert.equal(descending.body.data.students.at(-1).questionCount, 0);

    const ascending = await jsonRequest(
      serverContext.baseUrl,
      `/api/v1/courses/${ids.publishedCourse}/question-dashboard/students?sort=count&order=asc`,
      { token: teacherToken },
    );
    assert.equal(ascending.body.data.students[0].questionCount, 0);

    const detail = await jsonRequest(
      serverContext.baseUrl,
      `/api/v1/courses/${ids.publishedCourse}/question-dashboard/students/${ids.student}/questions`,
      { token: teacherToken },
    );
    assert.equal(detail.status, 200);
    assert.equal(detail.body.data.questions.length, 3);
    assert.equal(detail.body.data.questions.some((item) => item.question === 'JWT 是什麼？' && item.startSec === 15), true);

    const heatmap = await jsonRequest(
      serverContext.baseUrl,
      `/api/v1/courses/${ids.publishedCourse}/videos/${ids.publishedVideo}/question-heatmap`,
      { token: teacherToken },
    );
    assert.equal(heatmap.status, 200);
    assert.equal(heatmap.body.data.heatmap.total, 1);
    assert.equal(heatmap.body.data.heatmap.bins.find((bin) => bin.startSec === 10).count, 1);
  });

  it('upserts a student rating and lists not-helpful answers for the teacher', async () => {
    const questionId = newObjectId();
    store.questions.push({
      _id: questionId,
      userId: ids.student,
      courseId: ids.publishedCourse,
      question: '這個說明清楚嗎？',
      answer: 'JWT 用來驗證身分。',
      status: QUESTION_STATUSES.ANSWERED,
      matches: [{ videoId: ids.publishedVideo, startSec: 12 }],
      askedAt: '2026-12-04T00:00:00.000Z',
    });

    const first = await jsonRequest(
      serverContext.baseUrl,
      `/api/v1/questions/${questionId}/rating`,
      { method: 'POST', token: studentToken, body: { rating: 'helpful' } },
    );
    const second = await jsonRequest(
      serverContext.baseUrl,
      `/api/v1/questions/${questionId}/rating`,
      { method: 'POST', token: studentToken, body: { rating: 'not_helpful' } },
    );
    assert.equal(first.status, 200);
    assert.equal(first.body.data.rating.updated, false);
    assert.equal(second.status, 200);
    assert.equal(second.body.data.rating.updated, true);
    assert.equal(second.body.data.rating.rating, 'not_helpful');
    assert.equal(store.answerRatings.length, 1);

    const teacherDenied = await jsonRequest(
      serverContext.baseUrl,
      `/api/v1/questions/${questionId}/rating`,
      { method: 'POST', token: teacherToken, body: { rating: 'helpful' } },
    );
    assert.equal(teacherDenied.status, 403);

    const unhelpful = await jsonRequest(
      serverContext.baseUrl,
      `/api/v1/courses/${ids.publishedCourse}/answer-ratings`,
      { token: teacherToken },
    );
    assert.equal(unhelpful.status, 200);
    assert.equal(unhelpful.body.data.ratings.length, 1);
    assert.equal(unhelpful.body.data.ratings[0].question.question, '這個說明清楚嗎？');

    const hidden = await jsonRequest(
      serverContext.baseUrl,
      `/api/v1/courses/${ids.publishedCourse}/answer-ratings`,
      { token: studentToken },
    );
    assert.equal(hidden.status, 403);
  });

  it('rates an answer from a LINE postback and falls back to push when reply fails', async () => {
    const questionId = newObjectId();
    store.questions.push({
      _id: questionId,
      userId: ids.student,
      courseId: ids.publishedCourse,
      question: 'LINE 上的回答有幫助嗎？',
      answer: '有，這段在講 JWT。',
      status: QUESTION_STATUSES.ANSWERED,
      matches: [],
      askedAt: '2026-12-05T00:00:00.000Z',
    });
    const flex = buildAnswerFlexMessage({
      qaResult: { answer: '有，這段在講 JWT。', citations: [], matches: [], questionId },
      courseTitle: 'Published AI Course',
    });
    const buttons = flex.contents.footer.contents.map((button) => button.action);
    assert.deepEqual(buttons.map((action) => action.label), ['有幫助', '沒幫助']);
    assert.equal(buttons[1].type, 'postback');
    assert.equal(buttons[1].data, `action=rate_answer&questionId=${questionId}&rating=not_helpful`);
    assert.equal(buildAnswerFlexMessage({
      qaResult: { answer: '沒有問答編號。', citations: [], matches: [] },
      courseTitle: 'Published AI Course',
    }).contents.footer, undefined);

    env.lineChannelAccessToken = 'wave1a-line-token';
    const originalFetch = global.fetch;
    const sent = [];
    global.fetch = async (url, options) => {
      if (!String(url).startsWith('https://api.line.me/')) return originalFetch(url, options);
      const body = JSON.parse(options.body);
      sent.push({ url: String(url), text: body.messages?.[0]?.text || null });
      if (String(url).endsWith('/message/reply')) return { ok: false, status: 400, text: async () => 'expired' };
      return { ok: true, text: async () => '{}' };
    };

    try {
      const payload = JSON.stringify({
        events: [{
          type: 'postback',
          replyToken: 'reply-rate-1',
          source: { type: 'user', userId: 'line-student-001' },
          postback: { data: `action=rate_answer&questionId=${questionId}&rating=helpful` },
        }],
      });
      const rated = await postLineWebhook(serverContext.baseUrl, payload, {
        'x-line-signature': createLineSignature(payload),
      });
      assert.equal(rated.status, 200);
      assert.equal(rated.body.data.results[0].handled, true);
      assert.equal(rated.body.data.results[0].replyReason, 'reply_failed_push_fallback');
      assert.equal(store.answerRatings.length, 1);
      assert.equal(store.answerRatings[0].rating, 'helpful');
      assert.equal(sent.some((item) => item.url.endsWith('/message/push') && item.text.includes('有幫助')), true);

      const updatePayload = JSON.stringify({
        events: [{
          type: 'postback',
          replyToken: 'reply-rate-2',
          source: { type: 'user', userId: 'line-student-001' },
          postback: { data: buttons[1].data },
        }],
      });
      const updated = await postLineWebhook(serverContext.baseUrl, updatePayload, {
        'x-line-signature': createLineSignature(updatePayload),
      });
      assert.equal(updated.body.data.results[0].handled, true);
      assert.equal(store.answerRatings.length, 1);
      assert.equal(store.answerRatings[0].rating, 'not_helpful');
    } finally {
      global.fetch = originalFetch;
      env.lineChannelAccessToken = '';
    }
  });
});
