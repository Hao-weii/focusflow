const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const renderer = require(process.env.RECUT_TEST_RENDERER_ROOT || '../../short_render/src/plan');
const { store, ids, resetStore } = require('./helpers/backendTestHarness');
const { seedScript, snapshot } = require('./helpers/recutFixtures');
const { sourceData, selection } = require('./helpers/recutSelectionFixtures');
const { fixture, fakeRenderer } = require('./helpers/recutPipelineFixtures');
const { createRecutSource } = require('../src/services/recutState.service');
const { createRecutQueue } = require('../src/services/recutQueue.service');
const { createRecutPipeline } = require('../src/services/recutPipeline.service');
const { checkAgentPlan, createAgentPlanSteps, describeGuide, AGENT_MODEL_ID } = require('../src/services/recutAgentPlan.service');

describe('教師 agent 剪輯計畫檢查（UX-31）', () => {
  it('只送選段時回傳總長與每句播放秒數', async () => {
    const f = fixture();
    const result = await checkAgentPlan({ source: f.source, selection: f.selection, renderer });
    assert.equal(result.valid, true, result.errors.join('\n'));
    assert.equal(result.stage, 'selection');
    assert.ok(result.durationSec >= 30 && result.durationSec <= 65);
    assert.deepEqual(Object.keys(result.playbackSeconds), ['s1', 's2', 's3', 's4', 's5', 's6']);
  });
  it('完整計畫用真實渲染契約組成 plan，並記成 teacher-agent', async () => {
    const f = fixture();
    const result = await checkAgentPlan({ source: f.source, selection: f.selection, cards: f.cards, renderer });
    assert.equal(result.valid, true, result.errors.join('\n'));
    assert.equal(result.plan.versions.modelId, AGENT_MODEL_ID);
    assert.equal(renderer.validatePlan(result.plan, { sentences: f.source.sentences, evidence: f.source }).valid, true);
  });
  it('字幕加了原話沒有的數字時擋在配圖關', async () => {
    const f = fixture(); f.cards.subtitles[0].runs[0].t = 'OpenCV 是工具999';
    const result = await checkAgentPlan({ source: f.source, selection: f.selection, cards: f.cards, renderer });
    assert.equal(result.valid, false); assert.equal(result.stage, 'cards');
  });
  it('範圍倒序時擋在選段關，不檢查圖卡', async () => {
    const f = fixture(); f.selection.ranges = [{ from: 's4', to: 's6' }, { from: 's1', to: 's3' }];
    const result = await checkAgentPlan({ source: f.source, selection: f.selection, cards: f.cards, renderer });
    assert.equal(result.valid, false); assert.equal(result.stage, 'selection');
  });
  it('不接受無法回答的選段或 agent 自設的鎖定句子', async () => {
    const f = fixture();
    assert.equal((await checkAgentPlan({ source: f.source, selection: { ...f.selection, answerable: false }, renderer })).valid, false);
    assert.equal((await checkAgentPlan({ source: f.source, selection: { ...f.selection, lockedSentenceIds: ['s1'] }, renderer })).valid, false);
  });
  it('背景步驟未通過時以 RECUT_VALIDATION_FAILED 結束', async () => {
    const f = fixture();
    const [step] = createAgentPlanSteps({ renderer, loadSource: async () => f.source });
    f.cards.subtitles[0].runs[0].t = 'TensorFlow';
    await assert.rejects(step.run({ task: { scriptId: 'script' }, data: { sourceId: 'source', agentSelection: f.selection, agentCards: f.cards } }),
      { code: 'RECUT_VALIDATION_FAILED' });
  });
  it('規則說明含理由標籤與圖卡清單，不含需要模型辨識的 code 圖卡', () => {
    const guide = describeGuide(renderer);
    assert.ok(guide.selection.labels.includes('結論或定義'));
    assert.ok(guide.cards.catalog.length > 0);
    assert.ok(!guide.cards.catalog.some((card) => card.name === 'code'));
  });
});

describe('教師 agent 任務走正式 queue（UX-31）', () => {
  const queues = [];
  beforeEach(resetStore);
  afterEach(async () => { for (const q of queues) { q.stop(); await q.idle(); } queues.length = 0; });
  async function setup() {
    const script = seedScript();
    const source = await createRecutSource({ ...sourceData(), scriptId: script._id });
    const q = createRecutQueue({ getSetting: () => 5, captureSettings: () => ({}), notify: async () => {}, beforeEnqueue: async () => {}, checkWork: async () => {} });
    queues.push(q);
    let modelCalls = 0;
    createRecutPipeline({ renderer: fakeRenderer(), decide: async () => { modelCalls += 1; throw new Error('不應呼叫模型'); },
      sourceSteps: [{ id: 'fake-source', stage: 'sourceCheck', run: async () => ({ sourceId: String(source._id) }) }] }).register(q);
    return { script, source, q, modelCalls: () => modelCalls };
  }
  const agentCards = { scenes: [{ id: 'scene1', from: 's2', to: 's6', component: 'quote-reveal', params: { text: '原文' } }], subtitles: [] };

  it('準備來源只留下來源，短片回到原本狀態且不產生版本', async () => {
    const { script, source, q, modelCalls } = await setup();
    const task = await q.enqueue({ script, requestedBy: ids.teacher, type: 'agent_source' }); await q.idle();
    const done = store.recutTasks.find((t) => String(t._id) === String(task._id));
    assert.equal(done.status, 'succeeded');
    assert.equal(String(done.resultSourceId), String(source._id));
    assert.equal(snapshot(script).state, 'idle');
    assert.equal(store.recutVersions.length, 0);
    assert.equal(modelCalls(), 0);
  });
  it('agent 計畫建立第一版講稿並進入 script_review，不呼叫模型', async () => {
    const { script, source, q, modelCalls } = await setup();
    await q.enqueue({ script, requestedBy: ids.teacher, type: 'agent_plan', input: { sourceId: String(source._id), agentSelection: selection(), agentCards } });
    await q.idle();
    assert.equal(store.recutTasks[0].status, 'succeeded', JSON.stringify(store.recutTasks[0].error));
    assert.equal(snapshot(script).state, 'script_review');
    assert.equal(store.recutVersions[0].modelId, AGENT_MODEL_ID);
    assert.equal(modelCalls(), 0);
  });
  it('未通過檢查的計畫不建立版本並還原狀態', async () => {
    const { script, source, q } = await setup();
    await q.enqueue({ script, requestedBy: ids.teacher, type: 'agent_plan', input: { sourceId: String(source._id), agentSelection: selection(2, 3), agentCards } });
    await q.idle();
    assert.equal(store.recutTasks[0].status, 'failed');
    assert.equal(store.recutTasks[0].error.code, 'RECUT_VALIDATION_FAILED');
    assert.equal(snapshot(script).state, 'idle');
    assert.equal(store.recutVersions.length, 0);
  });
});
