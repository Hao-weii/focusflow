const ShortScript = require('../models/shortScript.model');
const RecutTask = require('../models/recutTask.model');
const RecutRenderJob = require('../models/recutRenderJob.model');
const AppError = require('../utils/appError');
const { assertObjectId } = require('../utils/objectId');
const { getCourseByIdOrThrow, assertCanManageCourse } = require('./courseAccess.service');
const { productionMode, recutSnapshot, setProductionModeForScript } = require('./recutState.service');
const { recutQueue } = require('./recutQueue.service');
const { RECUT_GENERATION_BATCH_LIMIT, RECUT_STATES } = require('../constants/recut');

async function loadForManage({ user, scriptId }) {
  assertObjectId(scriptId, 'short script');
  const script = await ShortScript.findById(scriptId).lean();
  if (!script) throw new AppError('Short script not found.', 404, 'SHORT_SCRIPT_NOT_FOUND');
  const course = await getCourseByIdOrThrow(script.courseId);
  await assertCanManageCourse(user, course);
  return script;
}
function toPublicTask(task) {
  if (!task) return null;
  return { id: String(task._id), scriptId: String(task.scriptId), type: task.type, status: task.status,
    callLimit: task.callLimit, callsUsed: task.callsUsed, stepIds: task.stepIds,
    resultVersionId: task.resultVersionId ? String(task.resultVersionId) : null,
    resultSourceId: task.resultSourceId ? String(task.resultSourceId) : null,
    queuedAt: task.queuedAt, startedAt: task.startedAt || null, finishedAt: task.finishedAt || null, error: task.error || null };
}
// 「不做了」的短片要先恢復，才能換產片方式或產生（UX-26）。
function assertNotClosed(script) {
  if (script.status === 'dismissed') throw new AppError('Restore this short before continuing.', 409, 'RECUT_STATE_INVALID');
}
async function setProductionMode({ user, scriptId, mode }) {
  const current = await loadForManage({ user, scriptId });
  assertNotClosed(current);
  // 數位分身正在背景產生腳本時不能換產片方式，和原片剪輯產生講稿中一樣（UX-26）。
  if (current.generation?.state === 'running') throw new AppError('Wait for the script generation to finish.', 409, 'RECUT_STATE_INVALID');
  const script = await setProductionModeForScript({ scriptId, mode });
  return { scriptId: String(script._id), productionMode: productionMode(script), recut: recutSnapshot(script) };
}
// 一批最多 5 支：同一門課已有 5 支在排隊或產生講稿（含數位分身在背景產生腳本）時，不再接受新的產生。
// 這是額度保護；兩個請求同時送出時可能都通過計數，前端一律依序送出。
async function assertGenerationBatchLimit(script) {
  const generating = new Set([RECUT_STATES.QUEUED, RECUT_STATES.GENERATING]);
  const active = (await ShortScript.find({ courseId: script.courseId }).lean())
    .filter((item) => String(item._id) !== String(script._id))
    .filter((item) => (item.productionMode === 'recut'
      ? generating.has(item.recut?.state)
      : item.generation?.state === 'running'));
  if (active.length >= RECUT_GENERATION_BATCH_LIMIT) {
    throw new AppError(`同一門課最多同時產生 ${RECUT_GENERATION_BATCH_LIMIT} 支短片的講稿，請等目前的完成後再開始。`,
      409, 'RECUT_BATCH_LIMIT_EXCEEDED');
  }
}
async function startGeneration({ user, scriptId }, queue = recutQueue) {
  const script = await loadForManage({ user, scriptId });
  assertNotClosed(script);
  await assertGenerationBatchLimit(script);
  if (script.recut?.state === RECUT_STATES.RENDER_FAILED && script.recut.currentVersionId && !script.recut.pendingEditId) {
    const versionId = script.recut.currentVersionId;
    const job = await RecutRenderJob.findOne({ scriptId: script._id, versionId, status: 'failed' }).lean();
    if (job?.error?.code === 'RECUT_RENDER_CHECK_FAILED') {
      const base = await require('../models/recutVersion.model').findById(versionId).lean();
      const source = base && await require('../models/recutSource.model').findById(base.sourceId).lean();
      const checks = job.attempts?.at(-1)?.checks;
      const version = String(base?.scriptId) === String(script._id) &&
        require('./recutPauseRevision.service').buildPauseRevision(base, source, checks, require('../../../short_render/src/plan'));
      if (version) return toPublicTask(await queue.enqueue({ script, requestedBy: user.id, type: 'trim_pauses', input: { version, baseVersionId: versionId } }));
    }
  }
  return toPublicTask(await queue.enqueue({ script, requestedBy: user.id }));
}
// 只公開目前版本渲染工作的狀態與錯誤代碼；worker 回報的原始訊息可能含技術細節，不給教師端。
function toPublicRender(job) {
  if (!job) return null;
  return { status: job.status, errorCode: job.status === 'failed' ? job.error?.code || 'RECUT_RENDER_FAILED' : null,
    attemptCount: job.attemptCount || 0, queuedAt: job.queuedAt || null, finishedAt: job.finishedAt || null };
}
async function getState({ user, scriptId }) {
  const script = await loadForManage({ user, scriptId });
  const snapshot = recutSnapshot(script);
  const tasks = await RecutTask.find({ scriptId }).sort({ createdAt: -1, _id: -1 }).limit(1).lean();
  const render = snapshot.currentVersionId
    ? await RecutRenderJob.findOne({ scriptId: script._id, versionId: snapshot.currentVersionId }).lean() : null;
  return { scriptId: String(script._id), productionMode: productionMode(script), recut: snapshot, task: toPublicTask(tasks[0]),
    render: toPublicRender(render) };
}
async function loadTask(options) {
  await loadForManage(options);
  assertObjectId(options.taskId, 'recut task');
  const task = await RecutTask.findById(options.taskId).lean();
  if (!task || String(task.scriptId) !== String(options.scriptId)) {
    throw new AppError('Recut task not found.', 404, 'RECUT_TASK_NOT_FOUND');
  }
  return task;
}
async function getTask(options) { return toPublicTask(await loadTask(options)); }
async function cancelTask(options, queue = recutQueue) {
  await loadTask(options);
  return toPublicTask(await queue.requestCancel(options.taskId));
}
// ── 教師 agent（短影片決策 UX-31）：剪法由教師自己的 agent 決定，伺服器只檢查與渲染，不呼叫模型。
const defaultAgentRuntime = () => require('./recutApplication.service').peekRecutApplication()?.pipeline?.agent || null;
function requireAgentRuntime(getRuntime) {
  const runtime = getRuntime();
  if (!runtime?.renderer) throw new AppError('Recut 尚未在這台主機啟用。', 503, 'RECUT_STEPS_NOT_CONFIGURED');
  return runtime;
}
async function prepareAgentSource({ user, scriptId }, queue = recutQueue) {
  const script = await loadForManage({ user, scriptId });
  assertNotClosed(script);
  await assertGenerationBatchLimit(script);
  return toPublicTask(await queue.enqueue({ script, requestedBy: user.id, type: 'agent_source' }));
}
// 最近一次準備好的來源；沒有時退回目前版本用的來源。
async function loadAgentSource(script) {
  const RecutSource = require('../models/recutSource.model');
  const prepared = await RecutTask.find({ scriptId: script._id, type: 'agent_source', status: 'succeeded' }).sort({ createdAt: -1, _id: -1 }).limit(1).lean();
  let sourceId = prepared[0]?.resultSourceId;
  if (!sourceId && script.recut?.currentVersionId) sourceId = (await require('../models/recutVersion.model').findById(script.recut.currentVersionId).lean())?.sourceId;
  const source = sourceId && await RecutSource.findById(sourceId).lean();
  if (!source || String(source.scriptId) !== String(script._id)) throw new AppError('還沒有準備好的來源，請先準備來源。', 409, 'RECUT_REVIEW_NOT_READY');
  return source;
}
async function getAgentSource({ user, scriptId }) {
  const script = await loadForManage({ user, scriptId });
  const { describeSource } = require('./recutAgentPlan.service');
  return { scriptId: String(script._id), topic: script.topic,
    sourceQuestions: (script.sourceQuestions || []).slice(0, 5).map((q) => ({ question: q.question, askCount: q.askCount })),
    source: describeSource(await loadAgentSource(script)) };
}
function getAgentGuide(getRuntime = defaultAgentRuntime) {
  return require('./recutAgentPlan.service').describeGuide(requireAgentRuntime(getRuntime).renderer);
}
async function checkAgentPlan({ user, scriptId, sourceId, selection, cards }, getRuntime = defaultAgentRuntime) {
  const runtime = requireAgentRuntime(getRuntime);
  const script = await loadForManage({ user, scriptId });
  const source = await loadAgentSource(script);
  if (String(source._id) !== String(sourceId)) throw new AppError('來源已更新，請重新讀取來源。', 409, 'RECUT_STATE_INVALID');
  const base = script.recut?.currentVersionId ? await require('../models/recutVersion.model').findById(script.recut.currentVersionId).lean() : null;
  const result = await require('./recutAgentPlan.service').checkAgentPlan({ source, selection, cards, renderer: runtime.renderer,
    courseTerms: runtime.courseTerms || [], theme: base?.theme || 'N2' });
  const { plan, selection: normalized, ...publicResult } = result;
  return publicResult;
}
async function submitAgentPlan(options, queue = recutQueue, getRuntime = defaultAgentRuntime) {
  const checked = await checkAgentPlan(options, getRuntime);
  if (!checked.valid || checked.stage !== 'cards') {
    throw new AppError(`剪輯計畫未通過檢查：${(checked.errors.length ? checked.errors : ['缺少圖卡與字幕']).slice(0, 5).join('；')}`.slice(0, 900), 422, 'RECUT_VALIDATION_FAILED');
  }
  const script = await loadForManage(options);
  assertNotClosed(script);
  const input = { sourceId: String(options.sourceId), agentSelection: options.selection, agentCards: options.cards,
    ...(script.recut?.currentVersionId ? { baseVersionId: String(script.recut.currentVersionId) } : {}) };
  return toPublicTask(await queue.enqueue({ script, requestedBy: options.user.id, type: 'agent_plan', input }));
}
function createRecutService({ queue = recutQueue } = {}) {
  return { setProductionMode, startGeneration: (options) => startGeneration(options, queue), getState, getTask,
    cancelTask: (options) => cancelTask(options, queue), loadForManage, toPublicTask,
    prepareAgentSource: (options) => prepareAgentSource(options, queue), getAgentSource, getAgentGuide, checkAgentPlan,
    submitAgentPlan: (options) => submitAgentPlan(options, queue) };
}
module.exports = { createRecutService, ...createRecutService() };
