const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { after, afterEach, before, beforeEach, describe, it } = require('node:test');
const {
  env,
  ids,
  resetStore,
  startServer,
  stopServer,
  jsonRequest,
  loginAs,
  store,
  createLineSignature,
  postLineWebhook,
} = require('./helpers/backendTestHarness');
const { embedWithGemini } = require('../src/services/queryEmbedding.service');
const { generateAnswer } = require('../src/services/answerGeneration.service');
const { NO_ANSWER_INSUFFICIENT } = require('../src/services/answerGeneration.service');

const BUSY_MESSAGE = '系統暫時忙碌，請稍後再試一次。';
const QUESTION = 'What does the course say about JWT authentication?';
const originalFetch = global.fetch;
const originalConsoleError = console.error;
const ENV_KEYS = [
  'qaQueryEmbeddingProvider',
  'qaVectorSearchMode',
  'qaAnswerProvider',
  'qaEmbeddingTimeoutMs',
  'qaAnswerTimeoutMs',
  'qaProviderRetryDelayMs',
  'geminiApiKey',
  'geminiChatModel',
  'lineChannelAccessToken',
];
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, env[key]]));

function hangUntilAbort(options) {
  let watchdog;
  let onAbort;
  return new Promise((resolve, reject) => {
    if (!options?.signal) {
      reject(new Error('fetch was called without an abort signal'));
      return;
    }
    watchdog = setTimeout(() => reject(new Error('timeout signal did not fire')), 1500);
    onAbort = () => reject(options.signal.reason);
    options.signal.addEventListener('abort', onAbort, { once: true });
    if (options.signal.aborted) onAbort();
  }).finally(() => {
    clearTimeout(watchdog);
    options.signal?.removeEventListener('abort', onAbort);
  });
}

function geminiAnswer(answer, supportingEvidenceIds) {
  return {
    ok: true,
    status: 200,
    async text() {
      return JSON.stringify({
        candidates: [{
          content: {
            parts: [{ text: JSON.stringify({ answer, supportingEvidenceIds }) }],
          },
        }],
      });
    },
  };
}

function useGeminiAnswer() {
  env.qaQueryEmbeddingProvider = 'mock';
  env.qaVectorSearchMode = 'memory';
  env.qaAnswerProvider = 'gemini';
  env.geminiApiKey = 'gemini-test-key';
  env.qaProviderRetryDelayMs = 0;
  env.qaAnswerTimeoutMs = 40;
}

function assertNoSecret(value) {
  const serialized = JSON.stringify(value);
  assert.equal(serialized.includes('SECRET_UPSTREAM_BODY'), false);
  assert.equal(serialized.includes('stack'), false);
  assert.equal(serialized.includes('TimeoutError'), false);
}

describe('QA provider timeout defaults', () => {
  it('defaults embedding to 10s and answer to 30s when the env vars are unset', () => {
    const childEnv = { ...process.env };
    delete childEnv.QA_EMBEDDING_TIMEOUT_MS;
    delete childEnv.QA_ANSWER_TIMEOUT_MS;
    const result = spawnSync(process.execPath, ['-e', `
      const env = require('./src/config/env');
      if (env.qaEmbeddingTimeoutMs !== 10000) process.exit(2);
      if (env.qaAnswerTimeoutMs !== 30000) process.exit(3);
    `], {
      cwd: path.join(__dirname, '..'),
      env: childEnv,
      encoding: 'utf8',
    });

    assert.equal(result.status, 0, result.stderr || result.stdout);
  });
});

describe('Gemini Q&A fetch deadlines and caller signals', () => {
  afterEach(() => {
    Object.assign(env, originalEnv);
    global.fetch = originalFetch;
    console.error = originalConsoleError;
  });

  it('aborts a hung embedding call at the configured deadline without dropping the caller signal', async () => {
    env.geminiApiKey = 'gemini-test-key';
    env.qaEmbeddingTimeoutMs = 40;
    env.qaProviderRetryDelayMs = 0;
    const caller = new AbortController();
    let calls = 0;
    global.fetch = async (_url, options) => {
      calls += 1;
      assert.notEqual(options.signal, caller.signal);
      return hangUntilAbort(options);
    };
    const startedAt = Date.now();

    await assert.rejects(
      embedWithGemini('問題', { signal: caller.signal }),
      (error) => error.code === 'EMBEDDING_PROVIDER_ERROR' && error.details?.timedOut === true,
    );

    assert.equal(caller.signal.aborted, false);
    assert.equal(calls, 3);
    assert.ok(Date.now() - startedAt < 1500);
  });

  it('aborts an in-flight embedding call when the caller signal aborts', async () => {
    env.geminiApiKey = 'gemini-test-key';
    env.qaEmbeddingTimeoutMs = 10000;
    env.qaProviderRetryDelayMs = 0;
    const caller = new AbortController();
    global.fetch = async (_url, options) => hangUntilAbort(options);
    const startedAt = Date.now();
    const pending = embedWithGemini('問題', { signal: caller.signal });
    setTimeout(() => caller.abort(), 20);

    await assert.rejects(pending, (error) => error?.name === 'AbortError');
    assert.ok(Date.now() - startedAt < 1000);
  });

  it('aborts a hung Gemini answer call at the configured deadline and keeps the caller signal', async () => {
    env.qaAnswerProvider = 'gemini';
    env.geminiApiKey = 'gemini-test-key';
    env.qaAnswerTimeoutMs = 40;
    env.qaProviderRetryDelayMs = 0;
    console.error = () => {};
    const caller = new AbortController();
    let calls = 0;
    global.fetch = async (_url, options) => {
      calls += 1;
      assert.notEqual(options.signal, caller.signal);
      return hangUntilAbort(options);
    };
    const startedAt = Date.now();

    const result = await generateAnswer('問題', [{
      segmentId: 'segment-1',
      videoId: 'video-1',
      startSec: 12,
      endSec: 34,
      transcript: 'JWT 用於身分驗證。',
      score: 0.9,
    }], null, { signal: caller.signal });

    assert.equal(calls, 2);
    assert.equal(caller.signal.aborted, false);
    assert.equal(result.fallback.timedOut, true);
    assert.ok(Date.now() - startedAt < 1500);
  });
});

describe('student-facing QA provider failures', () => {
  let context;
  let lineEventSequence = 0;

  before(async () => {
    context = await startServer();
  });

  after(async () => {
    await stopServer(context.server);
  });

  beforeEach(() => {
    resetStore();
    Object.assign(env, originalEnv);
    env.qaVectorSearchMode = 'memory';
    env.qaProviderRetryDelayMs = 0;
    global.fetch = originalFetch;
    console.error = () => {};
  });

  afterEach(() => {
    Object.assign(env, originalEnv);
    global.fetch = originalFetch;
    console.error = originalConsoleError;
  });

  function installFetch({ gemini, failReply = false, lineCalls = [] } = {}) {
    global.fetch = async (url, options) => {
      const href = String(url);
      if (href.startsWith('https://api.line.me')) {
        lineCalls.push({ url: href, body: options?.body || '' });
        if (href.endsWith('/message/reply') && failReply) {
          return { ok: false, status: 400, text: async () => '{"message":"Invalid reply token"}' };
        }
        return { ok: true, status: 200, text: async () => '{}', json: async () => ({}) };
      }
      if (href.includes('generativelanguage.googleapis.com')) {
        return gemini(href, options);
      }
      return originalFetch(url, options);
    };
  }

  async function postLineText(text) {
    lineEventSequence += 1;
    const payload = JSON.stringify({
      events: [{
        type: 'message',
        webhookEventId: `qa-timeout-${lineEventSequence}`,
        replyToken: `reply-qa-timeout-${lineEventSequence}`,
        source: { userId: 'line-student-001' },
        message: { type: 'text', text },
      }],
    });
    return postLineWebhook(context.baseUrl, payload, {
      'x-line-signature': createLineSignature(payload),
    });
  }

  it('returns the busy message on the web ask route when query embedding times out', async () => {
    env.qaQueryEmbeddingProvider = 'gemini';
    env.qaAnswerProvider = 'template';
    env.geminiApiKey = 'gemini-test-key';
    env.qaEmbeddingTimeoutMs = 40;
    installFetch({
      gemini: (_href, options) => hangUntilAbort(options),
    });
    const token = await loginAs(context.baseUrl, 'student@focusflow.local', 'Student123!');

    const result = await jsonRequest(context.baseUrl, '/api/v1/qa/ask', {
      method: 'POST',
      token,
      body: { courseId: ids.publishedCourse, question: QUESTION },
    });

    assert.equal(result.status, 503);
    assert.equal(result.body.success, false);
    assert.equal(result.body.message, BUSY_MESSAGE);
    assert.equal(result.body.error.code, 'QA_PROVIDER_UNAVAILABLE');
    assert.equal(result.body.error.details.stage, 'embedding');
    assert.equal(result.body.error.details.timedOut, true);
    assertNoSecret(result.body);
  });

  it('returns the busy message on the web ask route when the answer provider returns an upstream error', async () => {
    useGeminiAnswer();
    installFetch({
      gemini: () => ({ ok: false, status: 502, text: async () => 'SECRET_UPSTREAM_BODY' }),
    });
    const token = await loginAs(context.baseUrl, 'student@focusflow.local', 'Student123!');

    const result = await jsonRequest(context.baseUrl, '/api/v1/qa/ask', {
      method: 'POST',
      token,
      body: { courseId: ids.publishedCourse, question: QUESTION },
    });

    assert.equal(result.status, 503);
    assert.equal(result.body.message, BUSY_MESSAGE);
    assert.equal(result.body.error.code, 'QA_PROVIDER_UNAVAILABLE');
    assert.equal(result.body.error.details.stage, 'answer');
    assert.equal(result.body.error.details.timedOut, false);
    assertNoSecret(result.body);
    assert.equal(store.questions.at(-1).answer, BUSY_MESSAGE);
    assert.equal(store.questions.at(-1).status, 'failed');
  });

  it('puts the busy message in the conversation stream when the answer call times out', async () => {
    useGeminiAnswer();
    installFetch({
      gemini: (_href, options) => hangUntilAbort(options),
    });
    const token = await loginAs(context.baseUrl, 'student@focusflow.local', 'Student123!');
    const created = await jsonRequest(context.baseUrl, '/api/v1/conversations', {
      method: 'POST',
      token,
      body: { courseId: ids.publishedCourse },
    });
    const response = await fetch(`${context.baseUrl}/api/v1/conversations/${created.body.data.id}/messages/stream`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: QUESTION }),
    });
    const text = await response.text();
    const done = text.split('\n\n').filter((part) => part.startsWith('event: done')).at(-1);
    const payload = JSON.parse(done.split('\n')[1].slice(6));

    assert.equal(response.status, 201);
    assert.equal(payload.data.failed, true);
    assert.equal(payload.data.assistantMessage.content, BUSY_MESSAGE);
    assert.equal(payload.data.assistantMessage.status, 'failed');
    assert.equal(text.includes('SECRET_UPSTREAM_BODY'), false);
    assert.equal(text.includes('TimeoutError'), false);
    assert.equal(text.includes('stack'), false);
  });

  it('keeps a normal Gemini answer with the video timestamp', async () => {
    useGeminiAnswer();
    env.qaAnswerTimeoutMs = 30000;
    installFetch({
      gemini: () => geminiAnswer('JWT 用來確認身分。', ['S1']),
    });
    const token = await loginAs(context.baseUrl, 'student@focusflow.local', 'Student123!');

    const result = await jsonRequest(context.baseUrl, '/api/v1/qa/ask', {
      method: 'POST',
      token,
      body: { courseId: ids.publishedCourse, question: QUESTION },
    });

    assert.equal(result.status, 200);
    assert.equal(result.body.data.answer, 'JWT 用來確認身分。');
    assert.equal(result.body.data.citations[0].timestamp.label, '0:12');
    assert.equal(result.body.data.citations[0].timestamp.startSec, 12);
    assert.notEqual(result.body.data.answer, BUSY_MESSAGE);
  });

  it('keeps the no-evidence reply unchanged', async () => {
    useGeminiAnswer();
    env.qaAnswerTimeoutMs = 30000;
    installFetch({
      gemini: () => geminiAnswer(NO_ANSWER_INSUFFICIENT, []),
    });
    const token = await loginAs(context.baseUrl, 'student@focusflow.local', 'Student123!');

    const result = await jsonRequest(context.baseUrl, '/api/v1/qa/ask', {
      method: 'POST',
      token,
      body: { courseId: ids.publishedCourse, question: QUESTION },
    });

    assert.equal(result.status, 200);
    assert.equal(result.body.data.answer, NO_ANSWER_INSUFFICIENT);
    assert.deepEqual(result.body.data.citations, []);
    assert.equal(result.body.data.answerStatus.status, 'no_answer');
  });

  it('sends the busy message on LINE when embedding fails upstream', async () => {
    env.qaQueryEmbeddingProvider = 'gemini';
    env.qaAnswerProvider = 'template';
    env.geminiApiKey = 'gemini-test-key';
    env.lineChannelAccessToken = 'line-access-token';
    store.users.find((user) => user._id === ids.student).activeCourseId = ids.publishedCourse;
    const lineCalls = [];
    installFetch({
      gemini: () => ({ ok: false, status: 502, text: async () => 'SECRET_UPSTREAM_BODY' }),
      lineCalls,
    });

    const result = await postLineText(QUESTION);
    const reply = lineCalls.find((call) => call.url.endsWith('/message/reply'));

    assert.equal(result.status, 200);
    assert.equal(result.body.data.results[0].handled, false);
    assert.equal(result.body.data.results[0].replySent, true);
    assert.ok(reply);
    assert.equal(reply.body.includes(BUSY_MESSAGE), true);
    assert.equal(lineCalls.some((call) => call.url.endsWith('/message/push')), false);
    assertNoSecret(reply.body);
  });

  it('pushes the busy message when the LINE reply token can no longer be used', async () => {
    useGeminiAnswer();
    env.lineChannelAccessToken = 'line-access-token';
    store.users.find((user) => user._id === ids.student).activeCourseId = ids.publishedCourse;
    const lineCalls = [];
    installFetch({
      gemini: (_href, options) => hangUntilAbort(options),
      failReply: true,
      lineCalls,
    });

    const result = await postLineText(QUESTION);
    const push = lineCalls.find((call) => call.url.endsWith('/message/push'));

    assert.equal(result.status, 200);
    assert.equal(result.body.data.results[0].replyReason, 'reply_failed_push_fallback');
    assert.ok(lineCalls.some((call) => call.url.endsWith('/message/reply')));
    assert.ok(push);
    assert.equal(push.body.includes(BUSY_MESSAGE), true);
    assertNoSecret(push.body);
  });
});
