const assert = require('node:assert/strict');
const { afterEach, beforeEach, describe, it } = require('node:test');
const shortScriptService = require('../src/services/shortScript.service');
const env = require('../src/config/env');
const ShortScript = require('../src/models/shortScript.model');
const {
  ids,
  newObjectId,
  resetStore,
  store,
} = require('./helpers/backendTestHarness');

const TEACHER = { id: ids.teacher, role: 'teacher' };
const originalFetch = global.fetch;
const originalApiKey = env.geminiApiKey;

function resetEnv() {
  env.qaQueryEmbeddingProvider = 'mock';
  env.qaVectorSearchMode = 'memory';
  env.qaAnswerProvider = 'template';
  env.qaAtlasVectorIndexName = '';
  env.qaAtlasFilterMode = 'bridge_course_or_video';
  env.openaiApiKey = '';
  env.qaActiveLeafEmbeddingContractJson = '';
  env.qaActiveParentEmbeddingContractJson = '';
  env.shortScriptEvidenceExpandWindow = 1;
  env.shortScriptEvidenceMinItems = 6;
  env.shortScriptEvidenceMaxItems = 12;
  env.shortScriptMatchLimit = 6;
  env.shortScriptGenerationRetryLimit = 2;
  env.geminiApiKey = 'test-key';
}

function addQuestion({ question, askCount = 5, questionEmbedding = [1, 0, 0] } = {}) {
  for (let index = 0; index < askCount; index += 1) {
    store.questions.push({
      _id: newObjectId(),
      userId: ids.student,
      courseId: ids.teacherCourse,
      question,
      answer: 'answer',
      status: 'answered',
      source: 'api',
      matchCount: 1,
      matches: [],
      runtime: {},
      questionEmbedding,
      askedAt: '2026-08-01T00:00:00.000Z',
      createdAt: '2026-08-01T00:00:00.000Z',
    });
  }
}

function addChunkSeries({ count = 20 } = {}) {
  for (let index = 0; index < count; index += 1) {
    const chunkId = `chunk_${String(index).padStart(4, '0')}`;
    store.videoSegments.push({
      _id: newObjectId(),
      segmentId: chunkId,
      chunkId,
      courseId: ids.teacherCourse,
      videoId: ids.teacherVideo,
      startSec: index * 20,
      endSec: (index * 20) + 19,
      text: index >= 3 && index <= 9
        ? 'OpenCV 可以使用 CPU 來運算，這一段有提到 OpenCV。'
        : `這一段講其他內容，第 ${index} 格。`,
      embedding: [],
    });
  }
}

// 生成服務的假回應：依實際傳入的證據產生合法的 basedOn，確保引用驗證會通過。
function stubGeneration({ metaphorLabel = '光點網路' } = {}) {
  const calls = [];
  global.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    const prompt = body.contents[0].parts[0].text;
    calls.push(prompt);

    const chunkIds = [...prompt.matchAll(/chunkId=(\S+)/g)].map((match) => match[1]);
    const shots = Array.from({ length: 8 }, (unused, index) => ({
      shotNo: index + 1,
      narration: `第 ${index + 1} 拍`,
      subtitle: '字幕',
      hookQuestion: `埋問題 ${index + 1}`,
      sfx: '',
      basedOn: index === 7 ? 'template' : [chunkIds[index % chunkIds.length]],
    }));

    return {
      ok: true,
      json: async () => ({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                arcApplicable: true,
                // 鏡 4（index 3）的依據就是轉折片段，驗證才會通過。
                reversalBasedOn: shots[3].basedOn,
                globalSettings: { coreEvent: 'x', coreView: 'y' },
                writingPlan: { curiosity: 'a', delayedAnswer: 'b', reversal: 'c', takeaway: 'd' },
                stageMeanings: { s1: 'a', s2: 'b', s3: 'c' },
                visualMetaphorOptions: [{ label: metaphorLabel, s1: 'a', s2: 'b', s3: 'c', rationale: 'r' }],
                shots,
              }),
            }],
          },
        }],
      }),
    };
  };
  return calls;
}

async function waitUntil(check) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (check()) return;
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
  throw new Error('Condition was not reached.');
}

async function createScript() {
  addQuestion({ question: 'OpenCV 是什麼?', askCount: 8 });
  addChunkSeries();
  return shortScriptService.createScriptWithFrozenEvidence({ productionMode: 'avatar',
    user: TEACHER,
    courseId: ids.teacherCourse,
  });
}

describe('shortScript.service 審核迴圈', () => {
  beforeEach(() => {
    resetStore();
    resetEnv();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    env.geminiApiKey = originalApiKey;
  });

  it('生成後狀態轉 generated 並附加第一版', async () => {
    const script = await createScript();
    stubGeneration();

    const updated = await shortScriptService.generateScriptVersion({
      user: TEACHER,
      scriptId: script._id,
    });

    assert.equal(updated.status, 'generated');
    assert.equal(updated.versions.length, 1);
    assert.equal(updated.versions[0].versionNo, 1);
    assert.equal(updated.versions[0].payload.shots.length, 8);
  });

  it('背景產生：先標成 running 立刻回來，完成後轉 generated 並清掉進度', async () => {
    const script = await createScript();
    stubGeneration();
    let job;

    const started = await shortScriptService.startScriptGeneration({ user: TEACHER, scriptId: script._id, run: (fn) => { job = fn; } });
    assert.equal(started.generation.state, 'running');
    assert.equal(started.versions.length, 0);

    job();
    await waitUntil(() => storedScript(script).status === 'generated');
    assert.equal(storedScript(script).generation.state, null);
    assert.equal(storedScript(script).versions.length, 1);
  });

  it('背景產生失敗時記下原因，可以再按一次重新產生', async () => {
    const script = await createScript();
    global.fetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
    let job;

    await shortScriptService.startScriptGeneration({ user: TEACHER, scriptId: script._id, run: (fn) => { job = fn; } });
    job();
    await waitUntil(() => storedScript(script).generation.state === 'failed');
    assert.equal(storedScript(script).generation.errorCode, 'SHORT_SCRIPT_GENERATION_FAILED');

    stubGeneration();
    await shortScriptService.startScriptGeneration({ user: TEACHER, scriptId: script._id, run: (fn) => fn() });
    await waitUntil(() => storedScript(script).status === 'generated');
  });

  it('產生中不能再按一次產生，也不能收起', async () => {
    const script = await createScript();
    await shortScriptService.startScriptGeneration({ user: TEACHER, scriptId: script._id, run: () => {} });

    await assert.rejects(shortScriptService.startScriptGeneration({ user: TEACHER, scriptId: script._id, run: () => {} }), { code: 'SHORT_SCRIPT_STATE_INVALID' });
    await assert.rejects(shortScriptService.submitReview({ user: TEACHER, scriptId: script._id, decision: 'dismiss' }), { code: 'SHORT_SCRIPT_STATE_INVALID' });
  });

  it('同一門課的原片剪輯與數位分身合計最多 5 支同時產生', async () => {
    const script = await createScript();
    for (let index = 0; index < 3; index += 1) {
      store.shortScripts.push({ _id: newObjectId(), courseId: ids.teacherCourse, topic: `r${index}`, topicKey: `r${index}`, productionMode: 'recut', recut: { state: 'generating' }, status: 'evidence_ready', versions: [] });
    }
    for (let index = 0; index < 2; index += 1) {
      store.shortScripts.push({ _id: newObjectId(), courseId: ids.teacherCourse, topic: `a${index}`, topicKey: `a${index}`, productionMode: 'avatar', generation: { state: 'running' }, status: 'evidence_ready', versions: [] });
    }

    await assert.rejects(
      shortScriptService.startScriptGeneration({ user: TEACHER, scriptId: script._id, run: () => {} }),
      { code: 'RECUT_BATCH_LIMIT_EXCEEDED' },
    );
  });

  it('取消背景產生後回到原本的步驟，晚到的結果不寫入', async () => {
    const script = await createScript();
    stubGeneration();
    let job;
    await shortScriptService.startScriptGeneration({ user: TEACHER, scriptId: script._id, run: (fn) => { job = fn; } });

    const cancelled = await shortScriptService.cancelScriptGeneration({ user: TEACHER, scriptId: script._id });
    assert.equal(cancelled.generation.state, null);
    job();
    await new Promise((resolve) => { setTimeout(resolve, 100); });

    assert.equal(storedScript(script).status, 'evidence_ready');
    assert.equal(storedScript(script).versions.length, 0);
    assert.equal(storedScript(script).generation.state, null);
  });

  it('取消後馬上重新產生，舊的那次不會蓋掉新的結果', async () => {
    const script = await createScript();
    stubGeneration();
    let oldJob;
    await shortScriptService.startScriptGeneration({ user: TEACHER, scriptId: script._id, run: (fn) => { oldJob = fn; } });
    await shortScriptService.cancelScriptGeneration({ user: TEACHER, scriptId: script._id });
    let newJob;
    await shortScriptService.startScriptGeneration({ user: TEACHER, scriptId: script._id, run: (fn) => { newJob = fn; } });

    oldJob();
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    assert.equal(storedScript(script).versions.length, 0);
    assert.equal(storedScript(script).generation.state, 'running');

    newJob();
    await waitUntil(() => storedScript(script).status === 'generated');
    assert.equal(storedScript(script).versions.length, 1);
  });

  it('沒有在產生時不能取消', async () => {
    const script = await createScript();

    await assert.rejects(shortScriptService.cancelScriptGeneration({ user: TEACHER, scriptId: script._id }), { code: 'SHORT_SCRIPT_STATE_INVALID' });
  });

  it('後端重啟時把中斷的背景產生改成失敗，不自動重跑', async () => {
    const script = await createScript();
    await shortScriptService.startScriptGeneration({ user: TEACHER, scriptId: script._id, run: () => {} });

    const recovered = await shortScriptService.recoverInterruptedGenerations();

    assert.equal(recovered, 1);
    assert.equal(storedScript(script).generation.state, 'failed');
    assert.equal(storedScript(script).generation.errorCode, 'SHORT_SCRIPT_GENERATION_INTERRUPTED');
  });

  it('每次呼叫 Gemini 都記進這支短片的用量', async () => {
    const script = await createScript();
    stubGeneration();

    await shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id });

    const stored = store.shortScripts.find((item) => String(item._id) === String(script._id));
    assert.equal(stored.geminiCallCount, 1);
  });

  it('數位分身每支短片的 Gemini 呼叫用完後不再呼叫', async () => {
    const script = await createScript();
    stubGeneration();
    const saved = env.shortScriptMaxCalls;
    env.shortScriptMaxCalls = 1;
    try {
      await shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id });
      const stored = store.shortScripts.find((item) => String(item._id) === String(script._id));
      stored.status = 'changes_requested';
      let calls = 0; const inner = global.fetch;
      global.fetch = async (...args) => { calls += 1; return inner(...args); };
      await assert.rejects(
        shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id }),
        (error) => error.code === 'SHORT_SCRIPT_CALL_LIMIT_EXCEEDED' && error.statusCode === 409,
      );
      assert.equal(calls, 0);
      assert.equal(stored.versions.length, 1);
    } finally { env.shortScriptMaxCalls = saved; }
  });

  it('剩下的額度比重試上限少時，只呼叫到額度用完為止', async () => {
    const script = await createScript();
    const saved = env.shortScriptMaxCalls;
    env.shortScriptMaxCalls = 2;
    let calls = 0;
    // 每次都回不合法的 JSON，迫使生成一直重試。
    global.fetch = async () => { calls += 1; return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: 'not json' }] } }] }) }; };
    try {
      await assert.rejects(shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id }));
      assert.equal(calls, 2);
      assert.equal(storedScript(script).geminiCallCount, 2);
    } finally { env.shortScriptMaxCalls = saved; }
  });

  it('計次之前的舊腳本至少每版算用過一次', async () => {
    const script = await createScript();
    const stored = store.shortScripts.find((item) => String(item._id) === String(script._id));
    stored.versions = Array.from({ length: 3 }, (unused, index) => ({ versionNo: index + 1, payload: { shots: [] } }));
    stored.status = 'changes_requested';
    const saved = env.shortScriptMaxCalls;
    env.shortScriptMaxCalls = 3;
    try {
      await assert.rejects(
        shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id }),
        { code: 'SHORT_SCRIPT_CALL_LIMIT_EXCEEDED' },
      );
    } finally { env.shortScriptMaxCalls = saved; }
  });

  // 讓 provider 停在「等一個可手動放行的 promise」，確保兩個請求都在任何寫入前讀完腳本。
  function gateProvider() {
    const inner = global.fetch; let release; const gate = new Promise((resolve) => { release = resolve; });
    let waiting = 0; let reached;
    const allReached = new Promise((resolve) => { reached = resolve; });
    global.fetch = async (...args) => { waiting += 1; if (waiting >= 2) reached(); await gate; return inner(...args); };
    return { release, allReached, oneReached: () => new Promise((resolve) => { const t = setInterval(() => { if (waiting >= 1) { clearInterval(t); resolve(); } }, 1); }) };
  }
  const storedScript = (script) => store.shortScripts.find((item) => String(item._id) === String(script._id));

  it('兩個生成請求同時進行，只有一個成功，另一個回 SHORT_SCRIPT_STATE_INVALID，且只留一筆 versionNo 1', async () => {
    const script = await createScript();
    stubGeneration(); const gate = gateProvider();
    const pending = [1, 2].map(() => shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id }));
    await gate.allReached; gate.release();
    const results = await Promise.allSettled(pending);

    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    const rejected = results.find((r) => r.status === 'rejected');
    assert.equal(rejected.reason.code, 'SHORT_SCRIPT_STATE_INVALID');
    assert.equal(rejected.reason.statusCode ?? rejected.reason.status, 409);
    const stored = storedScript(script);
    assert.equal(stored.versions.length, 1);
    assert.equal(stored.versions[0].versionNo, 1);
  });

  it('生成等待模型時腳本被否決，生成回 SHORT_SCRIPT_STATE_INVALID，腳本維持 dismissed 且沒有新版本', async () => {
    const script = await createScript();
    stubGeneration(); const gate = gateProvider();
    const generating = shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id });
    const settled = generating.then(() => null, (error) => error);
    await gate.oneReached();
    await shortScriptService.submitReview({ user: TEACHER, scriptId: script._id, decision: 'dismiss', feedback: '不做' });
    gate.release();

    const error = await settled;
    assert.equal(error?.code, 'SHORT_SCRIPT_STATE_INVALID');
    const stored = storedScript(script);
    assert.equal(stored.status, 'dismissed'); assert.equal(stored.versions.length, 0);
  });

  it('退回時腳本在讀取後被別的請求新增一版，退回回 SHORT_SCRIPT_STATE_INVALID，回饋不寫到任何版本', async () => {
    const script = await createScript();
    stubGeneration();
    await shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id });
    const original = ShortScript.findById; let injected = false;
    ShortScript.findById = (id) => ({
      lean: async () => {
        const snapshot = JSON.parse(JSON.stringify(await original(id).lean()));
        if (!injected) {
          injected = true; // 讀完之後、寫入之前：另一個請求已完成「退回 + 重生」，腳本多了第 2 版。
          const stored = storedScript(script);
          stored.versions.push({ ...JSON.parse(JSON.stringify(stored.versions[0])), versionNo: 2, feedback: null, feedbackType: null });
        }
        return snapshot;
      },
    });
    try {
      await assert.rejects(
        () => shortScriptService.submitReview({
          user: TEACHER, scriptId: script._id, decision: 'request_changes', feedback: '開頭不夠吸引人', feedbackType: 'narrative',
        }),
        (error) => error.code === 'SHORT_SCRIPT_STATE_INVALID' && (error.statusCode ?? error.status) === 409,
      );
    } finally { ShortScript.findById = original; }
    assert.equal(injected, true);
    const stored = storedScript(script);
    assert.equal(stored.status, 'generated');
    for (const version of stored.versions) { assert.equal(version.feedback, null); assert.equal(version.reviewedAt, null); }
  });

  it('生成會寫入成本紀錄，且用獨立的 event 型別（DR-06）', async () => {
    const script = await createScript();
    stubGeneration();

    const before = store.usageLogs.length;
    await shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id });

    const added = store.usageLogs.slice(before);
    assert.equal(added.length, 1);
    assert.equal(added[0].event, 'short_script_generate');
    assert.equal(added[0].metadata.versionNo, 1);
    assert.equal(added[0].metadata.generationAttempts, 1);
  });

  it('成本紀錄不得計入教師儀表板的問答次數', async () => {
    const script = await createScript();
    stubGeneration();
    await shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id });

    const askCount = store.usageLogs.filter((log) => log.event === 'ask').length;
    assert.equal(askCount, 0, '腳本生成不得寫入 ask 事件');
  });

  // approved 只有一種來源：影片成功上架（2026-09-09 決議）。人工按不出來。
  it('approve 不再是可用的審核決定', async () => {
    const script = await createScript();
    stubGeneration();
    await shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id });

    await assert.rejects(
      () => shortScriptService.submitReview({ user: TEACHER, scriptId: script._id, decision: 'approve' }),
      (error) => error.code === 'VALIDATION_ERROR',
    );
  });

  it('影片上架成功時腳本標成 approved（已上架）', async () => {
    const script = await createScript();
    stubGeneration();
    await shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id });

    const updated = await shortScriptService.markScriptPublished({ scriptId: script._id });

    assert.equal(updated.status, 'approved');
  });

  it('被退回但教師直接重拍同一版並上架時，腳本同樣標成 approved', async () => {
    const script = await createScript();
    stubGeneration();
    await shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id });
    await shortScriptService.submitReview({
      user: TEACHER, scriptId: script._id, decision: 'request_changes', feedback: '再改', feedbackType: 'narrative',
    });

    const updated = await shortScriptService.markScriptPublished({ scriptId: script._id });

    assert.equal(updated.status, 'approved');
  });

  it('已否決的腳本不因影片上架而復活', async () => {
    const script = await createScript();
    stubGeneration();
    await shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id });
    await shortScriptService.submitReview({ user: TEACHER, scriptId: script._id, decision: 'dismiss', feedback: '不做' });

    const result = await shortScriptService.markScriptPublished({ scriptId: script._id });

    assert.equal(result, null);
  });

  it('退回時回饋記在被審的那一版上', async () => {
    const script = await createScript();
    stubGeneration();
    await shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id });

    const updated = await shortScriptService.submitReview({
      user: TEACHER,
      scriptId: script._id,
      decision: 'request_changes',
      feedback: '開頭不夠吸引人',
      feedbackType: 'narrative',
    });

    assert.equal(updated.status, 'changes_requested');
    assert.equal(updated.versions[0].feedback, '開頭不夠吸引人');
    assert.equal(updated.versions[0].feedbackType, 'narrative');
    assert.ok(updated.versions[0].reviewedAt);
  });

  it('退回時未指定 feedbackType 會被拒絕（系統不猜）', async () => {
    const script = await createScript();
    stubGeneration();
    await shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id });

    await assert.rejects(
      () => shortScriptService.submitReview({
        user: TEACHER,
        scriptId: script._id,
        decision: 'request_changes',
        feedback: '有問題',
      }),
      (error) => error.code === 'VALIDATION_ERROR',
    );
  });

  it('退回時沒寫回饋內容會被拒絕', async () => {
    const script = await createScript();
    stubGeneration();
    await shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id });

    await assert.rejects(
      () => shortScriptService.submitReview({
        user: TEACHER,
        scriptId: script._id,
        decision: 'request_changes',
        feedback: '   ',
        feedbackType: 'narrative',
      }),
      (error) => error.code === 'VALIDATION_ERROR',
    );
  });

  it('narrative 回饋重生時沿用同一份證據，且回饋進入 prompt', async () => {
    const script = await createScript();
    stubGeneration();
    await shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id });
    await shortScriptService.submitReview({
      user: TEACHER,
      scriptId: script._id,
      decision: 'request_changes',
      feedback: '節奏太趕',
      feedbackType: 'narrative',
    });

    const calls = stubGeneration();
    const updated = await shortScriptService.generateScriptVersion({
      user: TEACHER,
      scriptId: script._id,
    });

    assert.equal(updated.versions.length, 2);
    assert.equal(updated.versions[1].evidenceRefreshed, false, 'narrative 不應重新凍結證據');
    assert.ok(calls[0].includes('節奏太趕'), '教師回饋應進入 prompt');
  });

  it('retrieval 回饋重生時會重新凍結證據', async () => {
    const script = await createScript();
    stubGeneration();
    await shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id });
    await shortScriptService.submitReview({
      user: TEACHER,
      scriptId: script._id,
      decision: 'request_changes',
      feedback: '這裡講錯了',
      feedbackType: 'retrieval',
    });

    const calls = stubGeneration();
    const updated = await shortScriptService.generateScriptVersion({
      user: TEACHER,
      scriptId: script._id,
    });

    assert.equal(updated.versions[1].evidenceRefreshed, true, 'retrieval 應重新凍結證據');
    assert.equal(calls[0].includes('這裡講錯了'), false, 'retrieval 回饋不應當成敘事指示');
  });

  it('版本逐版保留，可比對前後兩版', async () => {
    const script = await createScript();
    stubGeneration({ metaphorLabel: '第一版隱喻' });
    await shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id });
    await shortScriptService.submitReview({
      user: TEACHER,
      scriptId: script._id,
      decision: 'request_changes',
      feedback: '換個隱喻',
      feedbackType: 'narrative',
    });

    stubGeneration({ metaphorLabel: '第二版隱喻' });
    const updated = await shortScriptService.generateScriptVersion({
      user: TEACHER,
      scriptId: script._id,
    });

    assert.equal(updated.versions.length, 2);
    assert.equal(updated.versions[0].payload.visualMetaphorOptions[0].label, '第一版隱喻');
    assert.equal(updated.versions[1].payload.visualMetaphorOptions[0].label, '第二版隱喻');
  });

  // 規格書 DR-20 起 approved 不再是終態：整支影片都是從腳本生成的，
  // 影片做出來才發現的問題只能改腳本，所以核准後仍要能退回。
  it('已上架的腳本仍可被退回，回到 changes_requested', async () => {
    const script = await createScript();
    stubGeneration();
    await shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id });
    await shortScriptService.markScriptPublished({ scriptId: script._id });

    const updated = await shortScriptService.submitReview({
      user: TEACHER,
      scriptId: script._id,
      decision: 'request_changes',
      feedback: '再改',
      feedbackType: 'narrative',
    });

    assert.equal(updated.status, 'changes_requested');
  });

  it('尚未生成就退回會被狀態機擋下', async () => {
    const script = await createScript();

    await assert.rejects(
      () => shortScriptService.submitReview({
        user: TEACHER,
        scriptId: script._id,
        decision: 'request_changes',
        feedback: '再改',
        feedbackType: 'narrative',
      }),
      (error) => error.code === 'SHORT_SCRIPT_STATE_INVALID',
    );
  });

  it('教師可在審核時直接否決整個主題', async () => {
    const script = await createScript();
    stubGeneration();
    await shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id });

    const updated = await shortScriptService.submitReview({
      user: TEACHER,
      scriptId: script._id,
      decision: 'dismiss',
      feedback: '這題不適合做影片',
    });

    assert.equal(updated.status, 'dismissed');
    assert.equal(updated.dismissReason, '這題不適合做影片');
    assert.equal(updated.returnedToPicker, false);
  });

  for (const mode of ['avatar', 'recut']) {
    it(`${mode} 退回選題後可接回同一份講稿和進度`, async () => {
      const script = await createScript();
      stubGeneration();
      await shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id });
      const stored = storedScript(script);
      stored.productionMode = mode;
      if (mode === 'recut') stored.recut = { state: 'script_review', revision: 3, currentVersionId: newObjectId() };
      const before = JSON.stringify([stored.versions, stored.recut]);
      const review = (decision) => shortScriptService.submitReview({ user: TEACHER, scriptId: script._id, decision });
      assert.equal((await review('return_to_picker')).returnedToPicker, true);
      const listed = await shortScriptService.listCourseScripts({ user: TEACHER, courseId: ids.teacherCourse });
      assert.equal(listed.filter((s) => s.returnedToPicker && s.status === 'dismissed').length, 1);
      const restored = await review('restore');
      assert.equal(String(restored._id), String(script._id));
      assert.equal(restored.status, 'generated');
      assert.equal(restored.returnedToPicker, false);
      assert.equal(JSON.stringify([restored.versions, restored.recut]), before);
      assert.equal(store.recutTasks.length, 0);
      assert.equal(store.shortScripts.length, 1);
    });
  }

  it('短片正在剪輯或已核准發布時不能退回選題', async () => {
    const script = await createScript();
    const stored = storedScript(script);
    stored.productionMode = 'recut';
    for (const state of ['generating', 'rendering', 'asset_approved', 'published']) {
      stored.recut = { state, revision: 1 };
      await assert.rejects(() => shortScriptService.submitReview({ user: TEACHER, scriptId: script._id, decision: 'return_to_picker' }),
        { code: 'RECUT_STATE_INVALID' });
      assert.notEqual(stored.status, 'dismissed');
    }
  });

  it('數位分身的成品正在上傳或已核准時保留原工作狀態', async () => {
    const script = await createScript();
    const asset = { sourceScriptId: script._id, status: 'draft', youtubeUpload: { status: 'uploading' } };
    store.shortAssets.push(asset);
    const review = () => shortScriptService.submitReview({ user: TEACHER, scriptId: script._id, decision: 'return_to_picker' });
    await assert.rejects(review, { code: 'SHORT_SCRIPT_STATE_INVALID' });
    asset.youtubeUpload.status = 'uploaded';
    asset.reviewStatus = 'approved';
    await assert.rejects(review, { code: 'SHORT_SCRIPT_STATE_INVALID' });
    assert.notEqual(storedScript(script).status, 'dismissed');
  });

  it('不做了的數位分身可恢復回收起前的狀態，主題回到選題排除清單之外的正常流程', async () => {
    const script = await createScript();
    stubGeneration();
    await shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id });
    await shortScriptService.submitReview({ user: TEACHER, scriptId: script._id, decision: 'dismiss', feedback: '先不做' });

    const restored = await shortScriptService.submitReview({ user: TEACHER, scriptId: script._id, decision: 'restore' });

    assert.equal(restored.status, 'generated');
    assert.equal(restored.dismissReason, null);
    assert.equal(restored.versions.length, 1);
  });

  it('數位分身核准腳本後狀態轉 script_approved，並記下核准人', async () => {
    const script = await createScript();
    stubGeneration();
    await shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id });

    const approved = await shortScriptService.submitReview({ user: TEACHER, scriptId: script._id, decision: 'approve_script' });

    assert.equal(approved.status, 'script_approved');
    assert.equal(String(approved.versions[0].approvedBy), String(ids.teacher));
    assert.ok(approved.versions[0].approvedAt);
  });

  it('還沒產生腳本不能核准', async () => {
    const script = await createScript();

    await assert.rejects(
      () => shortScriptService.submitReview({ user: TEACHER, scriptId: script._id, decision: 'approve_script' }),
      { code: 'SHORT_SCRIPT_STATE_INVALID' },
    );
  });

  it('已核准的腳本要先撤回核准，才能重新產生或要求修改', async () => {
    const script = await createScript();
    stubGeneration();
    await shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id });
    await shortScriptService.submitReview({ user: TEACHER, scriptId: script._id, decision: 'approve_script' });

    await assert.rejects(
      () => shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id }),
      { code: 'SHORT_SCRIPT_STATE_INVALID' },
    );
    await assert.rejects(
      () => shortScriptService.submitReview({ user: TEACHER, scriptId: script._id, decision: 'request_changes', feedbackType: 'narrative', feedback: '改' }),
      { code: 'SHORT_SCRIPT_STATE_INVALID' },
    );
    assert.equal(storedScript(script).status, 'script_approved');
  });

  it('影片還沒傳回前可撤回核准，回到 generated 並清掉核准紀錄', async () => {
    const script = await createScript();
    stubGeneration();
    await shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id });
    await shortScriptService.submitReview({ user: TEACHER, scriptId: script._id, decision: 'approve_script' });

    const withdrawn = await shortScriptService.submitReview({ user: TEACHER, scriptId: script._id, decision: 'withdraw_approval' });

    assert.equal(withdrawn.status, 'generated');
    assert.equal(withdrawn.versions[0].approvedBy, null);
  });

  it('成品被退回後仍可撤回核准回去改腳本', async () => {
    const script = await createScript();
    stubGeneration();
    await shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id });
    await shortScriptService.submitReview({ user: TEACHER, scriptId: script._id, decision: 'approve_script' });
    store.shortAssets.push({ sourceScriptId: script._id, status: 'draft', reviewStatus: 'rejected' });

    const withdrawn = await shortScriptService.submitReview({ user: TEACHER, scriptId: script._id, decision: 'withdraw_approval' });

    assert.equal(withdrawn.status, 'generated');
  });

  it('影片已傳回、等待審核時不能撤回核准', async () => {
    const script = await createScript();
    stubGeneration();
    await shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id });
    await shortScriptService.submitReview({ user: TEACHER, scriptId: script._id, decision: 'approve_script' });
    store.shortAssets.push({ sourceScriptId: script._id, status: 'draft', reviewStatus: 'pending' });

    await assert.rejects(
      () => shortScriptService.submitReview({ user: TEACHER, scriptId: script._id, decision: 'withdraw_approval' }),
      { code: 'SHORT_SCRIPT_STATE_INVALID' },
    );
    assert.equal(storedScript(script).status, 'script_approved');
  });

  it('沒有核准的腳本不能撤回核准', async () => {
    const script = await createScript();
    stubGeneration();
    await shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id });

    await assert.rejects(
      () => shortScriptService.submitReview({ user: TEACHER, scriptId: script._id, decision: 'withdraw_approval' }),
      { code: 'SHORT_SCRIPT_STATE_INVALID' },
    );
  });

  it('已核准的數位分身可以不做這支，恢復後回到已核准', async () => {
    const script = await createScript();
    stubGeneration();
    await shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id });
    await shortScriptService.submitReview({ user: TEACHER, scriptId: script._id, decision: 'approve_script' });
    await shortScriptService.submitReview({ user: TEACHER, scriptId: script._id, decision: 'dismiss' });

    const restored = await shortScriptService.submitReview({ user: TEACHER, scriptId: script._id, decision: 'restore' });

    assert.equal(restored.status, 'script_approved');
  });

  it('讀取腳本時每段依據附上原片的播放方式，可以跳到那個時間', async () => {
    const script = await createScript();

    const fetched = await shortScriptService.getScriptById({ user: TEACHER, scriptId: script._id });

    const playback = fetched.evidence[0].playback;
    assert.equal(playback.videoObjectId, String(ids.teacherVideo));
    assert.equal(typeof playback.local, 'boolean');
    assert.ok('youtubeVideoId' in playback);
    assert.equal(store.shortScripts.find((item) => String(item._id) === String(script._id)).evidence[0].playback, undefined);
  });

  it('非課程 owner 不得審核', async () => {
    const script = await createScript();
    stubGeneration();
    await shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id });

    await assert.rejects(
      () => shortScriptService.submitReview({
        user: { id: ids.otherTeacher, role: 'teacher' },
        scriptId: script._id,
        decision: 'dismiss',
      }),
      (error) => error.code === 'COURSE_MANAGE_DENIED',
    );
  });

  it('未知的審核決定回 VALIDATION_ERROR', async () => {
    const script = await createScript();
    stubGeneration();
    await shortScriptService.generateScriptVersion({ user: TEACHER, scriptId: script._id });

    await assert.rejects(
      () => shortScriptService.submitReview({
        user: TEACHER,
        scriptId: script._id,
        decision: 'maybe',
      }),
      (error) => error.code === 'VALIDATION_ERROR',
    );
  });
});
