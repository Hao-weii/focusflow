const assert = require('node:assert/strict');
const { afterEach, beforeEach, describe, it } = require('node:test');
const env = require('../src/config/env');
const editService = require('../src/services/shortScriptEdit.service');
const { BEAT_PLAN } = require('../src/services/shortScriptGeneration.service');
const { ids, newObjectId, resetStore, store } = require('./helpers/backendTestHarness');

const TEACHER = { id: ids.teacher, role: 'teacher' };
const originalFetch = global.fetch;
const originalApiKey = env.geminiApiKey;

function addScript({ status = 'generated', geminiCallCount = 1 } = {}) {
  const shots = BEAT_PLAN.map((beat, index) => ({
    shotNo: index + 1,
    arcRole: beat.role,
    timeRange: beat.timeRange,
    narration: `第 ${index + 1} 句口白`,
    subtitle: `字卡 ${index + 1}`,
    basedOn: index === 7 ? 'template' : ['chunk_0001'],
  }));
  const script = {
    _id: newObjectId(),
    courseId: ids.teacherCourse,
    topic: 'OpenCV 是什麼',
    topicKey: 'opencv',
    productionMode: 'avatar',
    evidence: [{ code: 'A', chunkId: 'chunk_0001', rawText: 'OpenCV 是影像處理函式庫', startSec: 0, endSec: 10 },
      { code: 'B', chunkId: 'chunk_0002', rawText: '它可以用 CPU 運算', startSec: 10, endSec: 20 }],
    versions: [{ versionNo: 1, payload: { shots }, generatedAt: '2026-11-23T00:00:00.000Z' }],
    status,
    geminiCallCount,
    createdBy: ids.teacher,
  };
  store.shortScripts.push(script);
  return script;
}

function stubGemini(text) {
  const calls = [];
  global.fetch = async (url, options) => {
    calls.push(JSON.parse(options.body));
    return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: typeof text === 'function' ? text() : text }] } }] }) };
  };
  return calls;
}

const stored = (script) => store.shortScripts.find((item) => String(item._id) === String(script._id));

describe('數位分身逐句改稿', () => {
  beforeEach(() => { resetStore(); env.geminiApiKey = 'test-key'; });
  afterEach(() => { global.fetch = originalFetch; env.geminiApiKey = originalApiKey; });

  it('老師可以直接改一句的口白和字幕，原文留下來、這一版標成已修改', async () => {
    const script = addScript();

    const updated = await editService.editShot({ user: TEACHER, scriptId: script._id, shotNo: 2, narration: '改過的口白', subtitle: '新字卡' });

    const shot = updated.versions[0].payload.shots[1];
    assert.equal(shot.narration, '改過的口白');
    assert.equal(shot.subtitle, '新字卡');
    assert.equal(shot.original.narration, '第 2 句口白');
    assert.equal(updated.versions[0].edited, true);
  });

  it('手動改字不算 AI 額度', async () => {
    const script = addScript({ geminiCallCount: 5 });

    await editService.editShot({ user: TEACHER, scriptId: script._id, shotNo: 1, narration: '新的開場' });

    assert.equal(stored(script).geminiCallCount, 5);
  });

  it('字幕超過上限、和口白一樣或是簡體字時不寫入', async () => {
    const script = addScript();
    const edit = (patch) => editService.editShot({ user: TEACHER, scriptId: script._id, shotNo: 3, ...patch });

    await assert.rejects(edit({ subtitle: '這一行字卡寫得實在是太長了超過二十個字的上限了吧' }), { code: 'VALIDATION_ERROR' });
    await assert.rejects(edit({ narration: '一樣', subtitle: '一樣' }), { code: 'VALIDATION_ERROR' });
    await assert.rejects(edit({ narration: '这是简体' }), { code: 'VALIDATION_ERROR' });
    await assert.rejects(edit({ narration: '   ' }), { code: 'VALIDATION_ERROR' });
    assert.equal(stored(script).versions[0].payload.shots[2].narration, '第 3 句口白');
  });

  it('每一句都可以移除再加回，但至少要留一句', async () => {
    const script = addScript();

    const removed = await editService.editShot({ user: TEACHER, scriptId: script._id, shotNo: 6, removed: true });
    assert.equal(removed.versions[0].payload.shots[5].removed, true);
    const restored = await editService.editShot({ user: TEACHER, scriptId: script._id, shotNo: 6, removed: false });
    assert.equal(restored.versions[0].payload.shots[5].removed, false);

    for (let shotNo = 1; shotNo <= 7; shotNo += 1) {
      await editService.editShot({ user: TEACHER, scriptId: script._id, shotNo, removed: true });
    }
    await assert.rejects(editService.editShot({ user: TEACHER, scriptId: script._id, shotNo: 8, removed: true }), { code: 'VALIDATION_ERROR' });
  });

  it('已核准的腳本要先撤回核准才能改', async () => {
    const script = addScript({ status: 'script_approved' });

    await assert.rejects(
      editService.editShot({ user: TEACHER, scriptId: script._id, shotNo: 1, narration: '改' }),
      { code: 'SHORT_SCRIPT_STATE_INVALID' },
    );
  });

  it('成品因內容退回後直接改句子，腳本回到待核准', async () => {
    const script = addScript({ status: 'changes_requested' });

    const updated = await editService.editShot({ user: TEACHER, scriptId: script._id, shotNo: 4, narration: '改正的反轉' });

    assert.equal(updated.status, 'generated');
  });

  it('改任何一句都會清掉上一次的銜接檢查', async () => {
    const script = addScript();
    script.versions[0].flowCheck = { checkedAt: new Date(), issues: [] };

    const updated = await editService.editShot({ user: TEACHER, scriptId: script._id, shotNo: 5, removed: true });

    assert.equal(updated.versions[0].flowCheck, null);
  });

  it('請 AI 重寫一句時口白和字幕一起換，並算一次額度', async () => {
    const script = addScript({ geminiCallCount: 2 });
    const calls = stubGemini(JSON.stringify({ narration: '重寫後的口白', subtitle: '重寫字卡', basedOn: ['chunk_0002'] }));

    const updated = await editService.rewriteShot({ user: TEACHER, scriptId: script._id, shotNo: 3, note: '講得更直接' });

    const shot = updated.versions[0].payload.shots[2];
    assert.equal(shot.narration, '重寫後的口白');
    assert.equal(shot.subtitle, '重寫字卡');
    assert.deepEqual(shot.basedOn, ['chunk_0002']);
    assert.equal(stored(script).geminiCallCount, 3);
    assert.equal(calls.length, 1);
    assert.match(calls[0].contents[0].parts[0].text, /講得更直接/);
  });

  it('AI 重寫引用了證據外的片段時不寫入，但額度照算', async () => {
    const script = addScript({ geminiCallCount: 2 });
    stubGemini(JSON.stringify({ narration: '捏造的內容', subtitle: '字卡', basedOn: ['chunk_9999'] }));

    await assert.rejects(
      editService.rewriteShot({ user: TEACHER, scriptId: script._id, shotNo: 3 }),
      { code: 'SHORT_SCRIPT_OUTPUT_INVALID' },
    );
    assert.equal(stored(script).versions[0].payload.shots[2].narration, '第 3 句口白');
    assert.equal(stored(script).geminiCallCount, 3);
  });

  it('AI 額度用完時不能再請 AI 重寫或檢查', async () => {
    const script = addScript({ geminiCallCount: env.shortScriptMaxCalls });
    const calls = stubGemini('{}');

    await assert.rejects(editService.rewriteShot({ user: TEACHER, scriptId: script._id, shotNo: 1 }), { code: 'SHORT_SCRIPT_CALL_LIMIT_EXCEEDED' });
    await assert.rejects(editService.checkFlow({ user: TEACHER, scriptId: script._id }), { code: 'SHORT_SCRIPT_CALL_LIMIT_EXCEEDED' });
    assert.equal(calls.length, 0);
  });

  it('銜接檢查只看留下的句子，結果存進這一版', async () => {
    const script = addScript();
    script.versions[0].payload.shots[5].removed = true;
    const calls = stubGemini(JSON.stringify({ issues: [{ shotNo: 7, message: '第 7 句的結論前面沒有交代' }, { shotNo: 6, message: '已移除的句子不該列出' }] }));

    const updated = await editService.checkFlow({ user: TEACHER, scriptId: script._id });

    const prompt = calls[0].contents[0].parts[0].text;
    assert.doesNotMatch(prompt, /第 6 句口白/);
    assert.deepEqual(updated.versions[0].flowCheck.issues, [{ shotNo: 7, message: '第 7 句的結論前面沒有交代' }]);
    assert.ok(updated.versions[0].flowCheck.checkedAt);
  });

  it('原片剪輯的短片不能用數位分身的改稿', async () => {
    const script = addScript();
    script.productionMode = 'recut';

    await assert.rejects(
      editService.editShot({ user: TEACHER, scriptId: script._id, shotNo: 1, narration: '改' }),
      { code: 'RECUT_STATE_INVALID' },
    );
  });

  it('非課程 owner 不得改稿', async () => {
    const script = addScript();

    await assert.rejects(
      editService.editShot({ user: { id: ids.otherTeacher, role: 'teacher' }, scriptId: script._id, shotNo: 1, narration: '改' }),
      { code: 'COURSE_MANAGE_DENIED' },
    );
  });
});
