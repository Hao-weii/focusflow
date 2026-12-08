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
const { groundQuizItems } = require('../src/services/quizGrounding.service');
const { generateVideoQuiz, listPublishedQuizLinks } = require('../src/services/quiz.service');
const { aggregateQuestionHeatmap } = require('../src/services/questionHeatmap.service');
const { buildQuizOfferMessage, quizOfferTextLines } = require('../src/services/line.service');
const { QUESTION_STATUSES } = require('../src/constants/enums');

const segments = [
  { segmentId: 'seg-a', startSec: 10, endSec: 20, text: '遞迴是函式呼叫自己。' },
  { segmentId: 'seg-b', startSec: 30, endSec: 45, text: '基底條件讓遞迴停下來。' },
];

function teacherUser() {
  return { id: ids.teacher, role: 'teacher' };
}

function item(overrides) {
  return {
    question: '遞迴是什麼？',
    options: ['函式呼叫自己', '一個普通迴圈'],
    correctIndex: 0,
    explanation: '逐字稿說函式會呼叫自己。',
    startSec: 12,
    segmentId: 'seg-a',
    ...overrides,
  };
}

describe('quiz timestamp grounding', () => {
  it('repairs a bad model timestamp onto the cited segment and drops an unverified item', () => {
    const result = groundQuizItems([
      item({ startSec: 99999, segmentId: 'seg-a' }),
      item({
        question: '這題沒有依據。',
        explanation: '這題不該被存下來。',
        startSec: 99999,
        segmentId: 'missing',
      }),
    ], segments);

    assert.equal(result.ok, true);
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].startSec, 10);
    assert.equal(result.items[0].segmentId, 'seg-a');
    assert.equal(result.items.some((entry) => entry.startSec === 99999), false);
    assert.equal(result.dropped.some((entry) => entry.segmentId === 'missing'), true);
  });

  it('saves nothing when every model timestamp is unverified', () => {
    const result = groundQuizItems([
      item({ startSec: 99999, segmentId: 'missing' }),
    ], segments);

    assert.equal(result.ok, false);
    assert.deepEqual(result.items, []);
  });

  it('drops an item that uses a filler option and keeps a content option', () => {
    const result = groundQuizItems([
      item({ options: ['函式呼叫自己', '以上皆非', '一個普通迴圈'] }),
      item({
        question: '基底條件是什麼？',
        options: ['讓遞迴停下來', '每次都把問題變大'],
        explanation: '逐字稿說基底條件讓遞迴停下來。',
        startSec: 32,
        segmentId: 'seg-b',
      }),
      item({
        question: '這題不能用空泛選項。',
        options: ['函式呼叫自己', '無法從這支影片判斷'],
        explanation: '填充選項不該被存下來。',
      }),
      item({
        question: '這題也不該用沒提到。',
        options: ['函式呼叫自己', '影片沒有提到這件事'],
        explanation: '填充選項不該被存下來。',
      }),
    ], segments);

    assert.equal(result.ok, true);
    assert.deepEqual(result.items.map((entry) => entry.question), ['基底條件是什麼？']);
    assert.equal(result.dropped.filter((entry) => entry.reason === 'filler').length, 3);
  });
});

describe('question heatmap with wrong quiz attempts', () => {
  it('adds wrong attempts to the timestamp bucket and ignores correct attempts and no-evidence questions', () => {
    const heatmap = aggregateQuestionHeatmap([
      { status: QUESTION_STATUSES.ANSWERED, matches: [{ videoId: 'video-1', startSec: 15 }] },
      { status: QUESTION_STATUSES.NO_MATCH, matches: [{ videoId: 'video-1', startSec: 15 }] },
      { status: QUESTION_STATUSES.ANSWERED, matches: [{ videoId: 'other-video', startSec: 15 }] },
    ], {
      videoIds: ['video-1'],
      durationSec: 60,
      wrongAttempts: [
        { videoId: 'video-1', startSec: 15, correct: false },
        { videoId: 'video-1', startSec: 16, correct: false },
        { videoId: 'video-1', startSec: 35, correct: true },
        { videoId: 'other-video', startSec: 15, correct: false },
      ],
    });

    const ten = heatmap.bins.find((bin) => bin.startSec === 10);
    const thirty = heatmap.bins.find((bin) => bin.startSec === 30);
    assert.equal(ten.questionCount, 1);
    assert.equal(ten.wrongCount, 2);
    assert.equal(ten.count, 3);
    assert.equal(thirty.count, 0);
    assert.equal(heatmap.questionTotal, 1);
    assert.equal(heatmap.wrongTotal, 2);
    assert.equal(heatmap.total, 3);
  });
});

describe('filler options are regenerated', () => {
  it('drops a filler-only generation and keeps the next grounded set', async () => {
    resetStore();
    let calls = 0;
    const quiz = await generateVideoQuiz({
      user: { id: ids.teacher, role: 'teacher' },
      courseId: ids.publishedCourse,
      videoId: ids.publishedVideo,
      generate: async () => {
        calls += 1;
        if (calls === 1) {
          return JSON.stringify({
            items: [item({ options: ['驗證身分', '以上皆非'] })],
          });
        }
        return JSON.stringify({
          items: [item({
            question: 'JWT 用來做什麼？',
            options: ['驗證身分', '檢查上傳狀態'],
            explanation: '逐字稿在講身分驗證。',
            startSec: 12,
            segmentId: ids.segmentOne,
          })],
        });
      },
    });

    assert.equal(calls, 2);
    assert.equal(quiz.status, 'draft');
    assert.deepEqual(quiz.items.map((entry) => entry.question), ['JWT 用來做什麼？']);
    assert.equal(quiz.items[0].options.includes('以上皆非'), false);
  });
});

describe('quiz generation timeout and LINE quiz links', () => {
  it('a hanging Gemini quiz call times out into the failed state instead of spinning forever', async () => {
    resetStore();
    const originalFetch = global.fetch;
    const originalProvider = process.env.QUIZ_PROVIDER;
    const originalKey = env.geminiEnvironmentApiKey;
    const originalTimeout = env.qaAnswerTimeoutMs;
    let geminiCalls = 0;
    process.env.QUIZ_PROVIDER = 'gemini';
    env.geminiApiKey = 'wave1b-test-key';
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
      const quiz = await generateVideoQuiz({
        user: { id: ids.teacher, role: 'teacher' },
        courseId: ids.publishedCourse,
        videoId: ids.publishedVideo,
      });
      assert.equal(quiz.status, 'failed');
      assert.deepEqual(quiz.items, []);
      assert.equal(geminiCalls, 2);
      assert.ok(Date.now() - startedAt < 5000);
    } finally {
      global.fetch = originalFetch;
      if (originalProvider === undefined) delete process.env.QUIZ_PROVIDER;
      else process.env.QUIZ_PROVIDER = originalProvider;
      env.geminiApiKey = originalKey;
      env.qaAnswerTimeoutMs = originalTimeout;
    }
  });

  it('only links quizzes from the asking course when the same video is in another course', async () => {
    resetStore();
    const otherVideoId = newObjectId();
    store.videos.push({
      _id: otherVideoId,
      courseId: ids.teacherCourse,
      status: 'active',
      title: '別門課的同一支影片',
      video_id: ids.publishedVideoExternal,
    });
    store.quizzes.push({
      _id: newObjectId(),
      videoId: otherVideoId,
      courseId: ids.teacherCourse,
      status: 'published',
      publishedAt: new Date(),
    });

    const unscoped = await listPublishedQuizLinks([ids.publishedVideoExternal]);
    assert.equal(unscoped.length, 1);
    assert.equal(unscoped[0].courseId, ids.teacherCourse);

    const scoped = await listPublishedQuizLinks([ids.publishedVideoExternal], { courseId: ids.publishedCourse });
    assert.deepEqual(scoped, []);
  });
});

describe('wave 1b quizzes and accuracy', () => {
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

  function quizPath(suffix = '') {
    return `/api/v1/courses/${ids.publishedCourse}/videos/${ids.publishedVideo}/quiz${suffix}`;
  }

  it('does not save a bad model timestamp, and students cannot see a draft', async () => {
    const denied = await jsonRequest(serverContext.baseUrl, quizPath(), { method: 'POST', token: studentToken });
    const otherTeacher = await jsonRequest(serverContext.baseUrl, quizPath(), { method: 'POST', token: otherToken });
    assert.equal(denied.status, 403);
    assert.equal(otherTeacher.status, 403);

    const grounded = await generateVideoQuiz({
      user: teacherUser(),
      courseId: ids.publishedCourse,
      videoId: ids.publishedVideo,
      generate: async () => JSON.stringify({
        items: [
          item({
            question: 'JWT 用來做什麼？',
            options: ['驗證身分', '壓縮影片', '發送簡訊'],
            explanation: '逐字稿在講身分驗證。',
            startSec: 99999,
            segmentId: ids.segmentOne,
          }),
          item({
            question: '這題的時間是捏造的。',
            explanation: '不該留下這題。',
            startSec: 99999,
            segmentId: 'missing',
          }),
        ],
      }),
    });

    assert.equal(grounded.status, 'draft');
    assert.deepEqual(grounded.items.map((entry) => entry.startSec), [12]);
    assert.equal(store.quizItems.some((entry) => entry.startSec === 99999), false);
    assert.equal(store.quizzes[0].status, 'draft');

    const studentView = await jsonRequest(serverContext.baseUrl, quizPath(), { token: studentToken });
    assert.equal(studentView.status, 200);
    assert.equal(studentView.body.data.quiz.status, 'not_published');
    assert.deepEqual(studentView.body.data.quiz.items, []);
    assert.equal(JSON.stringify(studentView.body).includes('JWT 用來做什麼？'), false);

    const teacherView = await jsonRequest(serverContext.baseUrl, quizPath(), { token: teacherToken });
    assert.equal(teacherView.body.data.quiz.status, 'draft');
    assert.equal(teacherView.body.data.quiz.items[0].question, 'JWT 用來做什麼？');
    assert.equal(teacherView.body.data.quiz.items[0].correctIndex, 0);
  });

  it('records no transcript and failed generation without saving items', async () => {
    const bareVideoId = newObjectId();
    store.videos.push({
      _id: bareVideoId,
      courseId: ids.publishedCourse,
      title: '沒有逐字稿的影片',
      uploadedBy: ids.teacher,
      processing: { status: 'completed' },
    });
    const missing = await jsonRequest(
      serverContext.baseUrl,
      `/api/v1/courses/${ids.publishedCourse}/videos/${bareVideoId}/quiz`,
      { method: 'POST', token: teacherToken },
    );
    assert.equal(missing.status, 200);
    assert.equal(missing.body.data.quiz.status, 'no_transcript');
    assert.equal(missing.body.data.quiz.items.length, 0);
    assert.match(missing.body.data.quiz.failureMessage, /逐字稿/);

    const failed = await generateVideoQuiz({
      user: teacherUser(),
      courseId: ids.publishedCourse,
      videoId: ids.publishedVideo,
      generate: async () => JSON.stringify({
        items: [item({ startSec: 99999, segmentId: 'missing', question: '失敗的題目？', explanation: '沒有對上時間。' })],
      }),
    });
    assert.equal(failed.status, 'failed');
    assert.deepEqual(failed.items, []);
    assert.equal(store.quizItems.length, 0);
  });

  it('lets the teacher edit, delete, and publish, then gives students feedback without revealing drafts', async () => {
    const generated = await jsonRequest(serverContext.baseUrl, quizPath(), { method: 'POST', token: teacherToken });
    assert.equal(generated.status, 200);
    assert.equal(generated.body.data.quiz.status, 'draft');
    assert.equal(generated.body.data.quiz.items.length >= 2, true);
    assert.equal(generated.body.data.quiz.items.some((entry) => entry.startSec === 99999), false);
    const [first, second] = generated.body.data.quiz.items;

    const invalidEdit = await jsonRequest(serverContext.baseUrl, quizPath(`/items/${first.id}`), {
      method: 'PATCH',
      token: teacherToken,
      body: {
        question: '改成不存在的時間？',
        options: ['驗證身分', '不是這段'],
        correctIndex: 0,
        explanation: '時間超出逐字稿。',
        startSec: 99999,
      },
    });
    assert.equal(invalidEdit.status, 422);
    assert.equal(invalidEdit.body.error.code, 'QUIZ_INVALID');
    assert.equal(store.quizItems.find((entry) => String(entry._id) === first.id).startSec === 99999, false);

    const edited = await jsonRequest(serverContext.baseUrl, quizPath(`/items/${first.id}`), {
      method: 'PATCH',
      token: teacherToken,
      body: {
        question: '這段在說明什麼？',
        options: ['身分驗證', '與本片無關的主題'],
        correctIndex: 0,
        explanation: '逐字稿在講身分驗證。',
        startSec: 20,
      },
    });
    assert.equal(edited.status, 200);
    assert.equal(edited.body.data.item.question, '這段在說明什麼？');
    assert.equal(edited.body.data.item.startSec, 20);

    const studentEdit = await jsonRequest(serverContext.baseUrl, quizPath(`/items/${second.id}`), {
      method: 'DELETE',
      token: studentToken,
    });
    const otherDelete = await jsonRequest(serverContext.baseUrl, quizPath(`/items/${second.id}`), {
      method: 'DELETE',
      token: otherToken,
    });
    assert.equal(studentEdit.status, 403);
    assert.equal(otherDelete.status, 403);

    const removed = await jsonRequest(serverContext.baseUrl, quizPath(`/items/${second.id}`), {
      method: 'DELETE',
      token: teacherToken,
    });
    assert.equal(removed.status, 200);
    assert.equal(removed.body.data.quiz.items.some((entry) => entry.id === second.id), false);
    assert.equal(store.quizItems.some((entry) => String(entry._id) === second.id), false);

    const unpublishedAttempt = await jsonRequest(serverContext.baseUrl, quizPath(`/items/${first.id}/attempts`), {
      method: 'POST',
      token: studentToken,
      body: { chosenIndex: 0 },
    });
    assert.equal(unpublishedAttempt.status, 409);
    assert.equal(unpublishedAttempt.body.error.code, 'QUIZ_NOT_PUBLISHED');
    assert.equal(store.quizAttempts.length, 0);

    const published = await jsonRequest(serverContext.baseUrl, quizPath('/publish'), { method: 'POST', token: teacherToken });
    assert.equal(published.status, 200);
    assert.equal(published.body.data.quiz.status, 'published');

    const studentQuiz = await jsonRequest(serverContext.baseUrl, quizPath(), { token: studentToken });
    assert.equal(studentQuiz.body.data.quiz.status, 'published');
    assert.equal(studentQuiz.body.data.quiz.items.length, 1);
    assert.equal(studentQuiz.body.data.quiz.items[0].correctIndex, undefined);
    assert.equal(studentQuiz.body.data.quiz.items[0].explanation, undefined);
    assert.equal(studentQuiz.body.data.quiz.items.some((entry) => entry.id === second.id), false);

    const wrong = await jsonRequest(serverContext.baseUrl, quizPath(`/items/${first.id}/attempts`), {
      method: 'POST',
      token: studentToken,
      body: { chosenIndex: 1 },
    });
    assert.equal(wrong.status, 200);
    assert.equal(wrong.body.data.attempt.correct, false);
    assert.equal(wrong.body.data.attempt.correctIndex, 0);
    assert.match(wrong.body.data.attempt.explanation, /身分驗證/);
    assert.equal(wrong.body.data.attempt.startSec, 20);
    assert.equal(store.quizAttempts.length, 1);
    assert.equal(String(store.quizAttempts[0].userId), ids.student);

    const heatmap = await jsonRequest(
      serverContext.baseUrl,
      `/api/v1/courses/${ids.publishedCourse}/videos/${ids.publishedVideo}/question-heatmap`,
      { token: teacherToken },
    );
    const wrongBin = heatmap.body.data.heatmap.bins.find((bin) => bin.startSec === 20);
    assert.equal(heatmap.status, 200);
    assert.equal(wrongBin.wrongCount, 1);
    assert.equal(wrongBin.questionCount, 0);
    assert.equal(heatmap.body.data.heatmap.wrongTotal, 1);

    const highId = newObjectId();
    store.users.push({
      _id: highId,
      name: '甲學生',
      email: 'high-accuracy@focusflow.local',
      role: 'student',
      isActive: true,
    });
    store.enrollments.push({
      _id: newObjectId(),
      studentId: highId,
      courseId: ids.publishedCourse,
      status: 'active',
    });
    store.quizAttempts.push({
      _id: newObjectId(),
      courseId: ids.publishedCourse,
      userId: highId,
      videoId: ids.publishedVideo,
      quizItemId: first.id,
      correct: true,
      chosenIndex: 0,
      correctIndex: 0,
      question: '這段在說明什麼？',
      options: ['身分驗證', '與本片無關的主題'],
      explanation: '逐字稿在講身分驗證。',
      startSec: 20,
      answeredAt: '2026-12-06T00:00:00.000Z',
    });
    const secondItemId = newObjectId();
    const noneId = newObjectId();
    store.users.push({
      _id: noneId,
      name: '丙學生',
      email: 'no-attempts@focusflow.local',
      role: 'student',
      isActive: true,
    });
    store.enrollments.push({
      _id: newObjectId(),
      studentId: noneId,
      courseId: ids.publishedCourse,
      status: 'active',
    });
    store.quizAttempts.push({
      _id: newObjectId(),
      courseId: ids.publishedCourse,
      userId: ids.student,
      videoId: ids.publishedVideo,
      quizItemId: secondItemId,
      correct: true,
      chosenIndex: 0,
      correctIndex: 0,
      question: '第二題第一次就對。',
      options: ['對的講法', '錯的講法'],
      explanation: '第一次就答對。',
      startSec: 40,
      answeredAt: '2026-12-06T01:00:00.000Z',
    });

    const descending = await jsonRequest(
      serverContext.baseUrl,
      `/api/v1/courses/${ids.publishedCourse}/question-dashboard/students?sort=accuracy&order=desc`,
      { token: teacherToken },
    );
    const ascending = await jsonRequest(
      serverContext.baseUrl,
      `/api/v1/courses/${ids.publishedCourse}/question-dashboard/students?sort=accuracy&order=asc`,
      { token: teacherToken },
    );
    const studentDenied = await jsonRequest(
      serverContext.baseUrl,
      `/api/v1/courses/${ids.publishedCourse}/question-dashboard/students?sort=accuracy&order=asc`,
      { token: studentToken },
    );
    assert.equal(descending.status, 200);
    assert.equal(ascending.status, 200);
    assert.equal(studentDenied.status, 403);
    const ranked = descending.body.data.students.filter((student) => student.accuracy);
    const rankedAsc = ascending.body.data.students.filter((student) => student.accuracy);
    assert.deepEqual(ranked.map((student) => student.name), ['甲學生', 'Demo Student']);
    assert.deepEqual(rankedAsc.map((student) => student.name), ['Demo Student', '甲學生']);
    const demo = descending.body.data.students.find((student) => student.userId === ids.student);
    assert.deepEqual(demo.accuracy, { correct: 1, answered: 2, rate: 0.5 });
    assert.equal(descending.body.data.students.at(-1).name, '丙學生');
    assert.equal(descending.body.data.students.at(-1).accuracy, null);
    assert.equal(ascending.body.data.students.at(-1).name, '丙學生');

    const detail = await jsonRequest(
      serverContext.baseUrl,
      `/api/v1/courses/${ids.publishedCourse}/question-dashboard/students/${ids.student}/questions`,
      { token: teacherToken },
    );
    assert.equal(detail.status, 200);
    assert.equal(detail.body.data.wrongQuizItems.length, 1);
    assert.equal(detail.body.data.wrongQuizItems[0].question, '這段在說明什麼？');
    assert.equal(detail.body.data.wrongQuizItems[0].chosenOption, '與本片無關的主題');
    assert.deepEqual(detail.body.data.quizAccuracy, { correct: 1, answered: 2, rate: 0.5 });

    const recovered = await jsonRequest(serverContext.baseUrl, quizPath(`/items/${first.id}/attempts`), {
      method: 'POST',
      token: studentToken,
      body: { chosenIndex: 0 },
    });
    assert.equal(recovered.body.data.attempt.correct, true);
    const afterHeatmap = await jsonRequest(
      serverContext.baseUrl,
      `/api/v1/courses/${ids.publishedCourse}/videos/${ids.publishedVideo}/question-heatmap`,
      { token: teacherToken },
    );
    assert.equal(afterHeatmap.body.data.heatmap.bins.find((bin) => bin.startSec === 20).wrongCount, 1);
    assert.equal(afterHeatmap.body.data.heatmap.wrongTotal, 1);
    const after = await jsonRequest(
      serverContext.baseUrl,
      `/api/v1/courses/${ids.publishedCourse}/question-dashboard/students/${ids.student}/questions`,
      { token: teacherToken },
    );
    assert.deepEqual(after.body.data.wrongQuizItems, []);
    assert.deepEqual(after.body.data.quizAccuracy, { correct: 1, answered: 2, rate: 0.5 });

    const hidden = await jsonRequest(
      serverContext.baseUrl,
      `/api/v1/courses/${ids.publishedCourse}/question-dashboard/students?sort=accuracy&order=asc`,
      { token: otherToken },
    );
    assert.equal(hidden.status, 403);
  });

  it('offers a website quiz link on LINE only after the quiz is published', async () => {
    env.lineLoginCallbackUrl = 'https://focusflow.local/line/callback';
    env.lineChannelAccessToken = 'quiz-line-token';
    const originalFetch = global.fetch;
    const sent = [];
    global.fetch = async (url, options) => {
      if (!String(url).startsWith('https://api.line.me/')) return originalFetch(url, options);
      const body = options?.body ? JSON.parse(options.body) : {};
      if (body.messages) sent.push(body.messages);
      return { ok: true, status: 200, text: async () => '{}' };
    };

    const generated = await jsonRequest(serverContext.baseUrl, quizPath(), { method: 'POST', token: teacherToken });
    assert.equal(generated.body.data.quiz.status, 'draft');
    const student = store.users.find((user) => user._id === ids.student);
    student.activeCourseId = ids.publishedCourse;

    async function ask(replyToken) {
      const payload = JSON.stringify({
        events: [{
          type: 'message',
          replyToken,
          source: { type: 'user', userId: 'line-student-001' },
          message: { type: 'text', text: 'What does the course say about JWT authentication?' },
        }],
      });
      return postLineWebhook(serverContext.baseUrl, payload, {
        'x-line-signature': createLineSignature(payload),
      });
    }

    try {
      const draftReply = await ask('reply-quiz-draft');
      assert.equal(draftReply.status, 200);
      assert.equal(draftReply.body.data.results[0].handled, true);
      assert.equal(JSON.stringify(sent).includes('到網站作答'), false);

      const published = await jsonRequest(serverContext.baseUrl, quizPath('/publish'), { method: 'POST', token: teacherToken });
      assert.equal(published.body.data.quiz.status, 'published');
      const publishedReply = await ask('reply-quiz-published');
      assert.equal(publishedReply.body.data.results[0].handled, true);
      const flat = JSON.stringify(sent.at(-1));
      assert.match(flat, /到網站作答/);
      assert.match(flat, new RegExp(`courseId=${ids.publishedCourse}`));
      assert.match(flat, new RegExp(`videoId=${ids.publishedVideo}`));

      const preview = buildQuizOfferMessage([{
        path: `/app/courses?courseId=${ids.publishedCourse}&videoId=${ids.publishedVideo}`,
        videoTitle: 'Published Video',
      }]);
      assert.equal(preview.contents.body.contents[1].action.label, '到網站作答');
      assert.match(quizOfferTextLines([{ path: '/app/courses?courseId=course&videoId=video' }])[0], /^到網站作答：https:\/\/focusflow\.local\/app\/courses/);
    } finally {
      global.fetch = originalFetch;
      env.lineLoginCallbackUrl = '';
      env.lineChannelAccessToken = '';
    }
  });
});
