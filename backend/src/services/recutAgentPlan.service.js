'use strict';
const AppError = require('../utils/appError');
const { validateSelection } = require('./recutSelectionValidation.service');
const { validateCardsOutput, audibleSource } = require('./recutCards.service');
const { playbackTimeline } = require('./recutCardsAutoFix.service');
const { RECUT_REASON_LABELS } = require('../constants/recut');

// 教師自己的 agent 交來的剪輯計畫（短影片決策 UX-31）。選段與配圖走和模型輸出相同的檢查，
// 但不呼叫任何模型；版本的 modelId 固定記成 teacher-agent，之後看得出是誰剪的。
const AGENT_MODEL_ID = 'teacher-agent';
const loadSourceDefault = (id) => require('../models/recutSource.model').findById(id).lean();
const loadBaseDefault = (id) => require('../models/recutVersion.model').findById(id).lean();
const round2 = (v) => Math.round(v * 100) / 100;

function playbackSeconds(source, selectionResult) {
  const timeline = playbackTimeline(source, selectionResult);
  if (!timeline) return null;
  const { order, total } = timeline;
  return Object.fromEntries(order.map((o, i) => [o.id, round2((order[i + 1]?.t0 ?? total) - o.t0)]));
}

// 回傳每一關的結果，讓 agent 一次看到要修什麼；不寫資料庫。
async function checkAgentPlan({ source, selection, cards, renderer, courseTerms = [], theme = 'N2' }) {
  if (selection?.answerable === false) {
    return { valid: false, stage: 'selection', errors: ['agent 模式只接受可回答的選段；這段原話回答不了題目時請改選別題。'] };
  }
  // 鎖定句子是教師在網頁上手動保留的紀錄，agent 不設定；空陣列視同沒給。
  const { lockedSentenceIds, ...input } = selection && typeof selection === 'object' ? selection : {};
  if (lockedSentenceIds?.length) return { valid: false, stage: 'selection', errors: ['agent 不設定 lockedSentenceIds。'] };
  const chosen = validateSelection(source, input);
  if (!chosen.valid) return { valid: false, stage: 'selection', errors: chosen.errors };
  const summary = { durationSec: chosen.durationSec, fullScript: chosen.fullScript, autoTrimmed: Boolean(chosen.autoTrimmed),
    playbackSeconds: playbackSeconds(source, chosen) };
  if (cards === undefined) return { valid: true, stage: 'selection', errors: [], ...summary };
  const data = { selection: chosen.selection, selectionResult: chosen };
  const checked = await validateCardsOutput(cards, { source, data, renderer, modelId: AGENT_MODEL_ID,
    audible: audibleSource(source, chosen), courseTerms, theme });
  if (!checked.valid) return { valid: false, stage: 'cards', errors: (checked.errors || []).map((e) => (typeof e === 'string' ? e : e.message || JSON.stringify(e))), ...summary };
  return { valid: true, stage: 'cards', errors: [], ...summary, selection: chosen.selection, plan: checked.plan, theme: checked.theme };
}

function rejected(stage, errors) {
  const message = `${stage === 'selection' ? '選段' : '配圖'}未通過檢查：${errors.slice(0, 5).join('；')}`.slice(0, 900);
  return new AppError(message, 422, 'RECUT_VALIDATION_FAILED');
}

// 佇列步驟：交件時已預檢一次，這裡在背景再檢查一次（來源或程式可能在排隊期間變了），通過才建立版本。
function createAgentPlanSteps({ renderer, courseTerms = [], loadSource = loadSourceDefault, loadBaseVersion = loadBaseDefault } = {}) {
  return [{ id: 'recut-agent-plan-v1', stage: 'cards', run: async ({ task, data }) => {
    const source = await loadSource(data.sourceId);
    if (!source || String(source.scriptId) !== String(task.scriptId)) throw new AppError('選段來源不屬於此腳本。', 422, 'RECUT_SOURCE_INVALID');
    const base = data.baseVersionId ? await loadBaseVersion(data.baseVersionId) : null;
    const result = await checkAgentPlan({ source, selection: data.agentSelection, cards: data.agentCards, renderer, courseTerms, theme: base?.theme || 'N2' });
    if (!result.valid) throw rejected(result.stage, result.errors);
    return { version: { sourceId: source._id, selection: result.selection, fullScript: result.fullScript, plan: result.plan, theme: result.theme,
      modelId: AGENT_MODEL_ID, shortRenderVersion: result.plan.versions.shortRender, assetVersions: result.plan.versions.assets } };
  } }];
}

// agent 看的來源：每句原話、時間碼、可否選用，與句內可用來切的逐字。
function describeSource(source) {
  const excluded = new Set(source.excludedSentenceIds || []);
  return { sourceId: String(source._id), videoId: String(source.videoId), startSec: source.startSec, endSec: source.endSec,
    sentences: source.sentences.map((s) => ({ id: s.id, startSec: s.startSec, endSec: s.endSec, text: s.text,
      retrievalHit: Boolean(s.retrievalHit), selectionAllowed: !excluded.has(s.id), words: s.words.map((w) => w.text) })) };
}

function describeGuide(renderer) {
  const { INSTRUCTIONS: selectionRules } = require('../prompts/recutSelection');
  const { INSTRUCTIONS: cardsRules } = require('../prompts/recutCards');
  const catalog = renderer.getComponentCatalog({ aiOnly: true }).filter((card) => card.name !== 'code')
    .map(({ name, purpose, example, doNotUse, fields, required, exampleCues }) => ({ name, purpose, example, doNotUse,
      ...(fields ? { fields, required: required || [] } : {}), ...(exampleCues ? { exampleCues } : {}) }));
  return {
    selection: { rules: selectionRules, labels: [...RECUT_REASON_LABELS],
      format: '{ answerable: true, unanswerableReason: null, ranges: [{ from, to, startAt?, endAt? }], sentenceLabels: [{ sentenceId, label }]（每句恰一個）, openingSentenceId: null|句子ID }',
      notes: 'ranges 依時間排序、不重疊；startAt／endAt 是句內完整逐字片語，用來切掉句首或句尾。總長 30～65 秒。' },
    cards: { rules: cardsRules, catalog, icons: (renderer.getAllowedIcons?.() || []).slice(0, 200),
      format: '{ scenes: [{ id, from, to, component, params: { <component>: {...} } 或平鋪欄位, cues: [{ key, sentenceId, text? }] }], subtitles: [{ from: { sentenceId, text? }, runs: [{ t }] }] }',
      notes: 'agent 模式不提供 code 圖卡。先用 check_recut_plan 只送 selection 取得每句播放秒數，再設計圖卡。' },
  };
}

module.exports = { AGENT_MODEL_ID, checkAgentPlan, createAgentPlanSteps, describeSource, describeGuide, playbackSeconds };
