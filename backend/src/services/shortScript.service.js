const { randomUUID } = require('crypto');
const ShortScript = require('../models/shortScript.model');
const ShortAsset = require('../models/shortAsset.model');
const { productionMode: readProductionMode } = require('./recutState.service');
const { PRODUCTION_MODES, RECUT_GENERATION_BATCH_LIMIT } = require('../constants/recut');
const VideoSegment = require('../models/videoSegment.model');
const AppError = require('../utils/appError');
const env = require('../config/env');
const { assertObjectId } = require('../utils/objectId');
const { getCourseByIdOrThrow, assertCanManageCourse } = require('./courseAccess.service');
const { listTopicCandidates } = require('./shortScriptTopic.service');
const { retrieveSegmentsOnly } = require('./qa.service');
const { generateScript } = require('./shortScriptGeneration.service');
const { recordUsage } = require('./usageLog.service');
const {
  SHORT_SCRIPT_STATUSES,
  SHORT_SCRIPT_FEEDBACK_TYPES,
  SHORT_ASSET_REVIEW_REASON_CODES,
  SHORT_ASSET_CONTENT_REASON_CODES,
  USAGE_LOG_EVENTS,
} = require('../constants/enums');

// 證據代號 A、B、C…，對應腳本模板 §2 的對照表。
const EVIDENCE_CODES = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

async function stampTranscriptVersions(evidence, course) {
  const { videos } = await require('./bridgeScope.service').collectScopedVideos(course);
  return evidence.map((item) => {
    const video = videos.find((entry) => [entry._id, entry.videoId, entry.video_id].filter(Boolean).some((id) => String(id) === String(item.videoId)));
    return { ...item, transcriptVersion: video?.activeTranscriptVersion || 'legacy' };
  });
}

// 已 approved / dismissed 的主題不再被自動選中（規格書附錄 F.1）。
// 其餘狀態（evidence_ready、generated、changes_requested）代表還在進行中，
// 同樣不該重複選題，因此一律排除——實際上 courseId + topicKey 有 unique 索引，
// 這裡先排除是為了讓選題階段就跳過，而不是等寫入才撞索引。
async function loadExcludedTopicKeys(courseId) {
  const existing = await ShortScript.find({ courseId }).lean();
  return existing.map((script) => script.topicKey).filter(Boolean);
}

function toNumber(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * 鄰接擴展（規格書 DR-11 / 附錄 C.1）。
 *
 * STT 是按時間切 chunk，不是按語意切的，一句完整的話常常斷在兩格之間。
 * 兩份手寫腳本的證據表可以直接佐證：V4 的 A~D 是 chunk_0038~0041 連續四格，
 * V5 的 C、D 各自是兩格合併。只取 TopK 原樣會讓反轉句被切斷。
 *
 * 四條規則：
 *   1. 只在同一 videoId 內擴展（跨影片的 chunk 沒有連續關係）
 *   2. 鄰接判定用同一 videoId 內的 startSec 排序，不解析 chunkId 的數字後綴
 *      （videoSegment 沒有 chunkIndex 欄位，chunkId 只是字串，依賴其命名格式不穩）
 *   3. 窗口可配置，不寫死 N+1
 *   4. 擴展後去重
 */
async function expandMatchesWithNeighbours(matches, { window } = {}) {
  const expandWindow = Number.isFinite(window) ? window : env.shortScriptEvidenceExpandWindow;

  if (!matches.length || expandWindow <= 0) {
    return matches.map((match) => ({ ...match, expandedFrom: null }));
  }

  const videoIds = [...new Set(matches.map((match) => match.videoId).filter(Boolean))];
  if (!videoIds.length) {
    return matches.map((match) => ({ ...match, expandedFrom: null }));
  }

  const siblings = await VideoSegment.find({ videoId: { $in: videoIds } }).lean();

  // 依 videoId 分組後以 startSec 排序，建立「第幾格」的位置索引。
  const orderedByVideo = new Map();
  for (const videoId of videoIds) {
    const ordered = siblings
      .filter((segment) => String(segment.videoId) === String(videoId))
      .sort((left, right) => (toNumber(left.startSec) ?? 0) - (toNumber(right.startSec) ?? 0));
    orderedByVideo.set(String(videoId), ordered);
  }

  const identityOf = (segment) => String(segment.chunkId || segment.segmentId || segment._id || '');
  const collected = new Map();

  function collect(segment, expandedFrom) {
    const key = identityOf(segment);
    if (!key || collected.has(key)) {
      return;
    }
    collected.set(key, {
      chunkId: key,
      segmentId: String(segment.segmentId || segment.chunkId || ''),
      videoId: segment.videoId ? String(segment.videoId) : null,
      videoTitle: segment.videoTitle || null,
      startSec: toNumber(segment.startSec),
      endSec: toNumber(segment.endSec),
      transcript: segment.transcript ?? segment.text ?? '',
      expandedFrom,
      // 收集順序＝檢索分數由高到低（命中片段先，其鄰接片段緊接其後）。
      // buildEvidence 依此截斷，確保上限砍掉的是最不相關的，而不是最晚出現的。
      priority: collected.size,
    });
  }

  // 兩階段收集：先收全部命中片段，再收擴展片段。
  // 若混在一起收（一個命中接著它的鄰居），第二個命中會排在第一個命中的鄰居後面，
  // 證據上限緊的時候會丟掉真正命中的片段——鄰居只是補上下文，不該擠掉命中。
  for (const match of matches) {
    collect(match, null);
  }

  for (const match of matches) {
    const ordered = orderedByVideo.get(String(match.videoId)) || [];
    const position = ordered.findIndex((segment) => identityOf(segment) === identityOf(match));
    if (position === -1) {
      continue;
    }

    for (let offset = 1; offset <= expandWindow; offset += 1) {
      const before = ordered[position - offset];
      const after = ordered[position + offset];
      if (before) collect(before, identityOf(match));
      if (after) collect(after, identityOf(match));
    }
  }

  // 依影片、時間排序，讓證據表的順序符合原片播放順序（手寫腳本也是這樣排的）。
  return [...collected.values()].sort((left, right) => {
    const videoDiff = String(left.videoId || '').localeCompare(String(right.videoId || ''));
    if (videoDiff !== 0) {
      return videoDiff;
    }
    return (left.startSec ?? 0) - (right.startSec ?? 0);
  });
}

// 截斷順序很重要：expandedMatches 進來時是「依原片時間排序」（給人看的順序），
// 但直接切前 N 筆等於只留最早的片段，會把後段的高分命中整批丟掉。
// 因此先依 priority（檢索分數順序）取前 N 筆，再排回時間順序顯示。
function buildEvidence(expandedMatches, { limit } = {}) {
  const maxEvidence = Number.isFinite(limit) ? limit : env.shortScriptEvidenceMaxItems;

  const kept = [...expandedMatches]
    .sort((left, right) => (left.priority ?? 0) - (right.priority ?? 0))
    .slice(0, maxEvidence)
    .sort((left, right) => {
      const videoDiff = String(left.videoId || '').localeCompare(String(right.videoId || ''));
      if (videoDiff !== 0) {
        return videoDiff;
      }
      return (left.startSec ?? 0) - (right.startSec ?? 0);
    });

  return kept.map((match, index) => ({
    code: EVIDENCE_CODES[index] || `X${index}`,
    chunkId: match.chunkId,
    videoId: match.videoId,
    videoTitle: match.videoTitle,
    startSec: match.startSec,
    endSec: match.endSec,
    rawText: match.transcript || '',
    expandedFrom: match.expandedFrom,
  }));
}

/**
 * 自動選題並凍結證據（規格書 DR-02 / DR-08 / DR-11）。
 *
 * 本輪只實作 DR-12 的第 1～2 層（零成本過濾 + 熱度排序）與證據凍結。
 * 第 3 層（涵蓋度過濾）在此以 minEvidenceItems 落地；
 * 第 4 層（弧線適用性判定）需要 LLM，留到腳本生成的工作項。
 */
// productionMode 必填，不再預設數位分身（2026-11-23 決策 Q5）。
async function createScriptWithFrozenEvidence({ user, courseId, topicKey = null, productionMode } = {}) {
  assertObjectId(courseId, 'course');
  if (!Object.values(PRODUCTION_MODES).includes(productionMode)) {
    throw new AppError('productionMode must be avatar or recut.', 400, 'VALIDATION_ERROR');
  }

  const course = await getCourseByIdOrThrow(courseId);
  await assertCanManageCourse(user, course);

  const excludedTopicKeys = await loadExcludedTopicKeys(course._id);
  const { candidates: allCandidates } = await listTopicCandidates({ user, courseId, excludedTopicKeys });

  if (!allCandidates.length) {
    throw new AppError(
      'No topic candidate passed the automatic selection filters.',
      422,
      'SHORT_SCRIPT_NO_CANDIDATE',
    );
  }

  // 教師指定主題時只評估那一個候選（DR-02 補充，2026-09-09）。
  // 排序規則是給「沒有意見時」用的預設，不是替教師決定；教師知道課程脈絡，
  // 系統不該逼他接受第一名。指定的候選證據不足就直接失敗，不偷偷換成別題——
  // 換題等於系統擅自改掉教師的決定。
  const candidates = topicKey
    ? allCandidates.filter((candidate) => candidate.topicKey === topicKey)
    : allCandidates;

  if (!candidates.length) {
    throw new AppError(
      'The requested topic is not an eligible candidate.',
      422,
      'SHORT_SCRIPT_NO_CANDIDATE',
    );
  }

  // DR-12 第 3 層：依序評估候選，證據不足者淘汰後換下一名，不是撞到第一名就失敗。
  // 分層淘汰的用意是避免對全部候選跑檢索——只評估到第一個通過的為止。
  // 第 4 層（弧線適用性）需要 LLM，留到腳本生成的工作項。
  let selected = null;
  let retrieval = null;
  let evidence = [];
  const rejected = [];

  for (const [index, candidate] of candidates.entries()) {
    const candidateRetrieval = await retrieveSegmentsOnly({
      user,
      courseId,
      question: candidate.question,
      // 低於 QA 的命中上限，讓證據名額留得下鄰接擴展（規格書 DR-16）。
      limit: env.shortScriptMatchLimit,
    });

    const candidateEvidence = await stampTranscriptVersions(buildEvidence(
      await expandMatchesWithNeighbours(candidateRetrieval.matches),
    ), course);

    if (candidateEvidence.length >= env.shortScriptEvidenceMinItems) {
      selected = candidate;
      retrieval = candidateRetrieval;
      evidence = candidateEvidence;
      // 教師指定時，排名以完整候選清單為準，不是過濾後那一筆的位置。
      selected.rank = topicKey
        ? allCandidates.findIndex((item) => item.topicKey === topicKey) + 1
        : index + 1;
      break;
    }

    // 被淘汰的候選要留痕，否則教師看到的是第 N 名卻不知道前面幾名為何出局。
    rejected.push({
      rank: index + 1,
      topicKey: candidate.topicKey,
      question: candidate.question,
      evidenceCount: candidateEvidence.length,
      reason: 'insufficient_evidence',
    });
  }

  if (!selected) {
    throw new AppError(
      'Not enough transcript evidence to build a script.',
      422,
      'SHORT_SCRIPT_EVIDENCE_EMPTY',
    );
  }

  const frozenAt = new Date();

  return ShortScript.create({
    courseId: course._id,
    topic: selected.question,
    productionMode,
    topicKey: selected.topicKey,
    sourceQuestions: selected.variants.map((variant) => ({
      question: variant.question,
      askCount: variant.askCount,
      uniqueAskerCount: variant.uniqueAskerCount,
    })),
    // 教師必須能回答「為什麼系統選了這一題」（規格書 R-04）。
    selectionReason: {
      selectedTopicKey: selected.topicKey,
      totalAskCount: selected.totalAskCount,
      uniqueAskerCount: selected.uniqueAskerCount,
      variantCount: selected.variants.length,
      lastAskedAt: selected.lastAskedAt,
      evidenceCount: evidence.length,
      directMatchCount: retrieval.matches.length,
      rank: selected.rank,
      // 這一題是教師指定的，還是系統依 DR-12 排序自動選的。
      selectedBy: topicKey ? 'teacher' : 'auto',
      // 因證據不足而在第 3 層被淘汰的候選（DR-12）。
      rejectedForEvidence: rejected,
      runnersUp: allCandidates
        .filter((candidate) => candidate.topicKey !== selected.topicKey)
        .slice(0, 3)
        .map((candidate, index) => ({
          rank: index + 1,
          topicKey: candidate.topicKey,
          question: candidate.question,
          totalAskCount: candidate.totalAskCount,
          uniqueAskerCount: candidate.uniqueAskerCount,
        })),
      excludedTopicKeyCount: excludedTopicKeys.length,
      selectedAt: frozenAt,
    },
    evidence,
    evidenceFrozenAt: frozenAt,
    versions: [],
    status: SHORT_SCRIPT_STATUSES.EVIDENCE_READY,
    createdBy: user?.id || null,
  });
}

// 狀態機（規格書附錄 F）。非法轉換一律回 SHORT_SCRIPT_STATE_INVALID，
// 不靜默忽略——狀態跳掉會讓「哪些腳本等著審核」這件事失去意義。
//
// dismissed 的來源比附錄 F 的表格多一個：第 2 章的流程圖顯示教師在審核 generated
// 腳本時也可以直接否決整個主題。三個進行中的狀態都允許轉 dismissed。
const ALLOWED_TRANSITIONS = {
  [SHORT_SCRIPT_STATUSES.EVIDENCE_READY]: [
    SHORT_SCRIPT_STATUSES.GENERATED,
    SHORT_SCRIPT_STATUSES.DISMISSED,
  ],
  [SHORT_SCRIPT_STATUSES.GENERATED]: [
    SHORT_SCRIPT_STATUSES.SCRIPT_APPROVED,
    // 核准腳本之前已上傳、審核中的舊資料，通過審核後仍要能標成已上架。
    SHORT_SCRIPT_STATUSES.APPROVED,
    SHORT_SCRIPT_STATUSES.CHANGES_REQUESTED,
    SHORT_SCRIPT_STATUSES.DISMISSED,
  ],
  // 老師核准腳本後交給教授製作（與原片剪輯對齊）。影片傳回前可撤回核准回到 generated；
  // 成品因內容問題退回時轉 changes_requested；只有聲音、畫面、字幕問題時維持這個狀態，重新傳回影片。
  [SHORT_SCRIPT_STATUSES.SCRIPT_APPROVED]: [
    SHORT_SCRIPT_STATUSES.GENERATED,
    SHORT_SCRIPT_STATUSES.CHANGES_REQUESTED,
    SHORT_SCRIPT_STATUSES.APPROVED,
    SHORT_SCRIPT_STATUSES.DISMISSED,
  ],
  [SHORT_SCRIPT_STATUSES.CHANGES_REQUESTED]: [
    SHORT_SCRIPT_STATUSES.GENERATED,
    // 教師沒重生、直接重拍同一版並通過成品審核時，腳本仍要能標成已上架。
    SHORT_SCRIPT_STATUSES.APPROVED,
    SHORT_SCRIPT_STATUSES.DISMISSED,
  ],
  // approved 不是終態（規格書 DR-20）：整支影片都是從腳本生成的，成品被退回時
  // 問題一定追得回腳本，必須讓它回到 changes_requested 重生。
  [SHORT_SCRIPT_STATUSES.APPROVED]: [
    SHORT_SCRIPT_STATUSES.CHANGES_REQUESTED,
    SHORT_SCRIPT_STATUSES.DISMISSED,
  ],
  [SHORT_SCRIPT_STATUSES.DISMISSED]: [],
};

function assertTransition(from, to) {
  if (!(ALLOWED_TRANSITIONS[from] || []).includes(to)) {
    throw new AppError(
      `Cannot move a short script from ${from} to ${to}.`,
      409,
      'SHORT_SCRIPT_STATE_INVALID',
    );
  }
}

// 生成與審核都是「先讀、判斷、最後才寫」，中間可能隔一次模型呼叫（數十秒）。
// 寫入時以讀到的狀態與版本數當條件：這段時間腳本被另一個請求改過（教師連點、兩個分頁、
// 同時否決）就不寫入，避免出現兩筆相同版本號，或把回饋寫到別的版本上。
function unchangedScriptFilter(script) {
  return {
    _id: script._id,
    status: script.status,
    [`versions.${(script.versions || []).length}`]: { $exists: false },
  };
}

function scriptChangedError() {
  return new AppError(
    'The short script was changed by another request. Reload and try again.',
    409,
    'SHORT_SCRIPT_STATE_INVALID',
  );
}

// 已用的 Gemini 呼叫次數。計次（geminiCallCount）是 2026-11-23 才加的，舊腳本至少每版用過一次。
function usedGeminiCalls(script) {
  return Math.max(Number(script.geminiCallCount) || 0, (script.versions || []).length);
}

// 回傳這支短片還能呼叫幾次；用完回 409，老師改用手動修改或原片剪輯。
function assertCallBudget(script) {
  const remaining = env.shortScriptMaxCalls - usedGeminiCalls(script);
  if (remaining <= 0) {
    throw new AppError(`This short script has used all ${env.shortScriptMaxCalls} AI calls.`, 409, 'SHORT_SCRIPT_CALL_LIMIT_EXCEEDED');
  }
  return remaining;
}

function countGeminiCall(scriptId) {
  return ShortScript.findByIdAndUpdate(scriptId, { $inc: { geminiCallCount: 1 } });
}

function generationCancelledError() {
  return new AppError('The script generation was cancelled.', 409, 'SHORT_SCRIPT_GENERATION_CANCELLED');
}

// 背景產生：只有還在 running 時才記一次並繼續呼叫；已被取消就停下。
async function countBackgroundCall(scriptId, runId) {
  const counted = await ShortScript.findOneAndUpdate(
    { _id: scriptId, 'generation.state': 'running', 'generation.runId': runId },
    { $inc: { geminiCallCount: 1 } },
  );
  if (!counted) throw generationCancelledError();
}

function approvedScriptLockedError() {
  return new AppError(
    'Withdraw the script approval before changing this script.',
    409,
    'SHORT_SCRIPT_STATE_INVALID',
  );
}

// 撤回核准只在影片還沒傳回時開放：已傳回、審核中或已核准的成品要走成品審核。
// 被退回或已封存的成品不擋——老師正要改腳本重來。
function assetBlocksWithdrawal(asset) {
  if (asset.status === 'archived') return false;
  return asset.reviewStatus !== 'rejected';
}

async function loadScriptForManage({ user, scriptId }) {
  assertObjectId(scriptId, 'short script');

  const script = await ShortScript.findById(scriptId).lean();
  if (!script) {
    throw new AppError('Short script not found.', 404, 'SHORT_SCRIPT_NOT_FOUND');
  }

  const course = await getCourseByIdOrThrow(script.courseId);
  await assertCanManageCourse(user, course);

  return { script, course };
}

// 同課程其他腳本用過的視覺隱喻。模板明訂「新主題要換新隱喻，不要重複用過的」，
// 否則不同影片看起來像換皮。
async function collectUsedMetaphors(courseId, excludeScriptId) {
  const others = await ShortScript.find({ courseId }).lean();

  return others
    .filter((item) => String(item._id) !== String(excludeScriptId))
    .flatMap((item) => {
      const latest = (item.versions || [])[(item.versions || []).length - 1];
      return (latest?.payload?.visualMetaphorOptions || []).map((option) => option.label);
    })
    .filter(Boolean);
}

function latestVersion(script) {
  const versions = script.versions || [];
  return versions[versions.length - 1] || null;
}

/**
 * 生成腳本並附加為新版本（規格書 WO-05 / WO-06）。
 *
 * 回饋分流（DR-09）在呼叫端之前就決定好了：
 *   - retrieval 類回饋 → 先重新凍結證據，再生成（證據換了，敘事才有意義）
 *   - narrative 類回饋 → 沿用同一份證據，只重寫敘事
 * 若不分流、一律重生敘事，模型會在錯誤的證據上反覆重寫，越改越像編的。
 */
function assertCanGenerate(script) {
  assertAvatarMode(script);
  // script_approved → generated 只開放給「撤回核准」，已核准的腳本要先撤回才能重新產生。
  if (script.status === SHORT_SCRIPT_STATUSES.SCRIPT_APPROVED) throw approvedScriptLockedError();
  assertTransition(script.status, SHORT_SCRIPT_STATUSES.GENERATED);
  // 每支短片合計的 Gemini 呼叫有上限，避免重複按「重新產生」一直花費用。
  return assertCallBudget(script);
}

// runId：背景產生那一次的識別碼（startScriptGeneration 設定）；直接呼叫時為 null。
async function generateScriptVersion({ user, scriptId, runId = null } = {}) {
  const { script, course } = await loadScriptForManage({ user, scriptId });
  if (!runId && script.generation?.state === 'running') throw generationRunningError();
  const remainingCalls = assertCanGenerate(script);

  const previous = latestVersion(script);
  const feedbackType = previous?.feedbackType || null;
  const feedback = previous?.feedback || null;

  let evidence = script.evidence;
  let evidenceFrozenAt = script.evidenceFrozenAt;
  let evidenceRefreshed = false;

  if (feedbackType === SHORT_SCRIPT_FEEDBACK_TYPES.RETRIEVAL) {
    const retrieval = await retrieveSegmentsOnly({
      user,
      courseId: course._id,
      question: script.topic,
      limit: env.shortScriptMatchLimit,
    });
    const refreshed = await stampTranscriptVersions(buildEvidence(await expandMatchesWithNeighbours(retrieval.matches)), course);

    if (refreshed.length < env.shortScriptEvidenceMinItems) {
      throw new AppError(
        'Not enough transcript evidence to rebuild the script.',
        422,
        'SHORT_SCRIPT_EVIDENCE_EMPTY',
      );
    }

    evidence = refreshed;
    evidenceFrozenAt = new Date();
    evidenceRefreshed = true;
  }

  const usedMetaphors = await collectUsedMetaphors(course._id, script._id);
  const generated = await generateScript({
    topic: script.topic,
    evidence,
    usedMetaphors,
    // narrative 類回饋要帶進 prompt；retrieval 類已經換過證據，不重複施加敘事指示。
    feedback: feedbackType === SHORT_SCRIPT_FEEDBACK_TYPES.NARRATIVE ? feedback : null,
    attemptLimit: remainingCalls,
    // 背景產生時每次呼叫前確認還沒被取消；取消後不再送出下一次呼叫。
    onCall: () => (runId ? countBackgroundCall(script._id, runId) : countGeminiCall(script._id)),
  });

  const version = {
    versionNo: (script.versions || []).length + 1,
    payload: generated.payload,
    generatedAt: new Date(),
    feedback: null,
    feedbackType: null,
    reviewedBy: null,
    reviewedAt: null,
    evidenceFrozenAt,
    // retrieval 類回饋會換掉證據，這裡標記讓教師知道這一版依據的是新證據。
    evidenceRefreshed,
    generationAttempts: generated.attempts,
  };

  // 成本紀錄（規格書 DR-06）。用獨立的 event 型別，不得計入 teacherStats 的 queriesCount。
  // recordUsage 內部吞錯，寫入失敗不會中斷生成——成本紀錄是觀測用途，不是正確性依賴。
  await recordUsage({
    userId: user?.id || null,
    courseId: course._id,
    event: USAGE_LOG_EVENTS.SHORT_SCRIPT_GENERATE,
    metadata: {
      scriptId: String(script._id),
      versionNo: version.versionNo,
      generationAttempts: generated.attempts,
      evidenceCount: evidence.length,
      evidenceRefreshed,
      feedbackType,
    },
  });

  const updated = await ShortScript.findOneAndUpdate(
    // 背景產生被取消後，晚到的結果不寫入。
    { ...unchangedScriptFilter(script), ...(runId ? { 'generation.state': 'running', 'generation.runId': runId } : {}) },
    {
      $set: {
        status: SHORT_SCRIPT_STATUSES.GENERATED,
        evidence,
        evidenceFrozenAt,
        'generation.state': null,
        'generation.runId': null,
        'generation.finishedAt': new Date(),
        'generation.errorCode': null,
        'generation.errorMessage': null,
      },
      $push: { versions: version },
    },
    { new: true },
  );
  if (!updated) throw scriptChangedError();
  return updated;
}

function generationRunningError() {
  return new AppError('The script is still being generated.', 409, 'SHORT_SCRIPT_STATE_INVALID');
}

// 一批最多 5 支（與原片剪輯共用）：同一門課已有 5 支原片剪輯在排隊或產生講稿、或數位分身在產生腳本時，不再接受新的。
async function assertSharedBatchLimit(script) {
  const busy = (await ShortScript.find({ courseId: script.courseId }).lean())
    .filter((item) => String(item._id) !== String(script._id))
    .filter((item) => (readProductionMode(item) === PRODUCTION_MODES.RECUT
      ? ['queued', 'generating'].includes(item.recut?.state)
      : item.generation?.state === 'running'));
  if (busy.length >= RECUT_GENERATION_BATCH_LIMIT) {
    throw new AppError(`同一門課最多同時產生 ${RECUT_GENERATION_BATCH_LIMIT} 支短片的講稿，請等目前的完成後再開始。`,
      409, 'RECUT_BATCH_LIMIT_EXCEEDED');
  }
}

// 背景失敗時給老師看的原因只留錯誤碼與英文訊息，前端依錯誤碼轉成中文；不保存模型原始輸出。
async function markGenerationFailed(scriptId, error, runId = null) {
  await ShortScript.findOneAndUpdate({ _id: scriptId, 'generation.state': 'running', ...(runId ? { 'generation.runId': runId } : {}) }, {
    $set: {
      'generation.state': 'failed',
      'generation.finishedAt': new Date(),
      'generation.errorCode': error?.code || 'SHORT_SCRIPT_GENERATION_FAILED',
      'generation.errorMessage': String(error?.message || '').slice(0, 300) || null,
    },
  });
}

/**
 * 在背景產生腳本（2026-11-23 與原片剪輯對齊）：先檢查狀態、額度與每門課 5 支的共用上限，
 * 標成 running 後立刻回應，產生在背景進行；完成後狀態轉 generated，失敗記在 generation。
 * 重新產生（generated → 先要求修改）由前端依序呼叫 review 再呼叫這裡。
 */
async function startScriptGeneration({ user, scriptId, run = setImmediate } = {}) {
  const { script } = await loadScriptForManage({ user, scriptId });
  if (script.generation?.state === 'running') throw generationRunningError();
  assertCanGenerate(script);
  await assertSharedBatchLimit(script);

  const runId = randomUUID();
  const started = await ShortScript.findOneAndUpdate(
    { _id: script._id, status: script.status, 'generation.state': { $ne: 'running' } },
    { $set: { generation: { state: 'running', runId, startedAt: new Date(), finishedAt: null, errorCode: null, errorMessage: null } } },
    { new: true },
  );
  if (!started) throw scriptChangedError();

  run(() => {
    generateScriptVersion({ user, scriptId, runId })
      .catch((error) => markGenerationFailed(script._id, error, runId))
      .catch((error) => console.error('[shortScript] failed to record generation failure', { scriptId: String(script._id), message: error.message }));
  });
  return started;
}

/**
 * 取消背景產生（與原片剪輯可取消產生講稿對齊）。腳本回到原本的步驟（待產生或需修改），
 * 不新增版本；已送出的 Gemini 呼叫照算額度，之後的呼叫不再送出，晚到的結果也不寫入。
 */
async function cancelScriptGeneration({ user, scriptId } = {}) {
  const { script } = await loadScriptForManage({ user, scriptId });
  assertAvatarMode(script);
  const updated = await ShortScript.findOneAndUpdate(
    { _id: script._id, 'generation.state': 'running' },
    { $set: { 'generation.state': null, 'generation.runId': null, 'generation.finishedAt': new Date(), 'generation.errorCode': null, 'generation.errorMessage': null } },
    { new: true },
  );
  if (!updated) throw new AppError('There is no script generation to cancel.', 409, 'SHORT_SCRIPT_STATE_INVALID');
  return updated;
}

// 後端重啟時，還標著 running 的背景產生已經中斷：改成 failed，老師按重新產生即可（不自動重跑，避免重複花費）。
async function recoverInterruptedGenerations() {
  const stale = await ShortScript.find({ 'generation.state': 'running' }).lean();
  for (const script of stale) {
    await markGenerationFailed(script._id, { code: 'SHORT_SCRIPT_GENERATION_INTERRUPTED', message: 'The backend restarted during generation.' });
  }
  return stale.length;
}

/**
 * 教師審核（規格書 WO-06 / DR-09）。
 *
 * @param {'approve_script'|'withdraw_approval'|'request_changes'|'dismiss'|'return_to_picker'|'restore'} decision
 * @param {'retrieval'|'narrative'} feedbackType  request_changes 時必填，系統不猜
 */
async function submitReview({
  user, scriptId, decision, feedback = null, feedbackType = null,
} = {}) {
  const { script } = await loadScriptForManage({ user, scriptId });
  // 不做這支與恢復兩種產片方式共用（UX-26）；退回修改只屬於數位分身。
  if (['dismiss', 'restore', 'return_to_picker'].includes(decision)) return setScriptClosed({ script, decision, feedback });
  assertAvatarMode(script);
  if (decision === 'approve_script') return approveScript({ user, script });
  if (decision === 'withdraw_approval') return withdrawApproval({ script });
  // 已核准的腳本要先撤回核准才能要求修改（成品內容被退回時由 applyAssetRejection 處理）。
  if (decision === 'request_changes' && script.status === SHORT_SCRIPT_STATUSES.SCRIPT_APPROVED) {
    throw approvedScriptLockedError();
  }

  // approved 不開放人工按出來（2026-09-09 決議）：它只有一種來源——這份腳本的影片
  // 已成功上架 YouTube（markScriptPublished）。兩種來源會讓「已上架」這個標籤不可信。
  const targetStatus = {
    request_changes: SHORT_SCRIPT_STATUSES.CHANGES_REQUESTED,
    dismiss: SHORT_SCRIPT_STATUSES.DISMISSED,
  }[decision];

  if (!targetStatus) {
    throw new AppError('Unknown review decision.', 400, 'VALIDATION_ERROR');
  }

  assertTransition(script.status, targetStatus);

  if (targetStatus === SHORT_SCRIPT_STATUSES.CHANGES_REQUESTED) {
    // 回饋類型由教師指定，系統不猜（DR-09）。猜錯會讓模型在錯證據上反覆重寫。
    if (!Object.values(SHORT_SCRIPT_FEEDBACK_TYPES).includes(feedbackType)) {
      throw new AppError(
        'feedbackType must be retrieval or narrative when requesting changes.',
        400,
        'VALIDATION_ERROR',
      );
    }
    if (!String(feedback || '').trim()) {
      throw new AppError('Feedback is required when requesting changes.', 400, 'VALIDATION_ERROR');
    }
  }

  const versions = script.versions || [];
  const update = {
    $set: {
      status: targetStatus,
      ...(targetStatus === SHORT_SCRIPT_STATUSES.DISMISSED
        ? { dismissReason: String(feedback || '').trim() || null }
        : {}),
    },
  };

  // 把回饋記在「被審的那一版」上，而不是腳本層級——教師需要看得出
  // 哪一版被退回、退回的理由是什麼，才能確認下一版有沒有吃掉意見。
  if (versions.length) {
    update.$set[`versions.${versions.length - 1}.feedback`] = String(feedback || '').trim() || null;
    update.$set[`versions.${versions.length - 1}.feedbackType`] = feedbackType;
    update.$set[`versions.${versions.length - 1}.reviewedBy`] = user?.id || null;
    update.$set[`versions.${versions.length - 1}.reviewedAt`] = new Date();
  }

  const updated = await ShortScript.findOneAndUpdate(unchangedScriptFilter(script), update, { new: true });
  if (!updated) throw scriptChangedError();
  return updated;
}

// 數位分身的「核准腳本」：與原片剪輯的核准講稿對齊，核准後才能交給教授製作、傳回影片。
async function approveScript({ user, script }) {
  const versions = script.versions || [];
  if (!versions.length) {
    throw new AppError('The script has no generated version to approve.', 409, 'SHORT_SCRIPT_STATE_INVALID');
  }
  assertTransition(script.status, SHORT_SCRIPT_STATUSES.SCRIPT_APPROVED);
  const last = versions.length - 1;
  const updated = await ShortScript.findOneAndUpdate(unchangedScriptFilter(script), {
    $set: {
      status: SHORT_SCRIPT_STATUSES.SCRIPT_APPROVED,
      [`versions.${last}.approvedBy`]: user?.id || null,
      [`versions.${last}.approvedAt`]: new Date(),
    },
  }, { new: true });
  if (!updated) throw scriptChangedError();
  return updated;
}

// 撤回核准：影片還沒傳回前，老師可以回到確認腳本重新修改。教授可能已開始製作，由團隊通知停手（UX-28 不記交接）。
async function withdrawApproval({ script }) {
  if (script.status !== SHORT_SCRIPT_STATUSES.SCRIPT_APPROVED) {
    throw new AppError('Only an approved script can be withdrawn.', 409, 'SHORT_SCRIPT_STATE_INVALID');
  }
  const assets = await ShortAsset.find({ sourceScriptId: script._id }).lean();
  if (assets.some(assetBlocksWithdrawal)) {
    throw new AppError('The video has already been returned. Review it instead.', 409, 'SHORT_SCRIPT_STATE_INVALID');
  }
  const last = (script.versions || []).length - 1;
  const updated = await ShortScript.findOneAndUpdate(unchangedScriptFilter(script), {
    $set: {
      status: SHORT_SCRIPT_STATUSES.GENERATED,
      ...(last >= 0 ? { [`versions.${last}.approvedBy`]: null, [`versions.${last}.approvedAt`]: null } : {}),
    },
  }, { new: true });
  if (!updated) throw scriptChangedError();
  return updated;
}

// recut 正在產生、製作或已核准上架時不能收起；寫入時比對 recut.revision，
// 避免讀完之後剛好開始產生講稿。
const RECUT_CLOSE_BLOCKED = ['queued', 'generating', 'updating', 'render_queued', 'rendering', 'asset_approved', 'published'];

function assetBlocksTopicReturn(asset) {
  if (asset.status === 'archived') return false;
  if (asset.status === 'published' || asset.reviewStatus === 'approved') return true;
  const upload = asset.youtubeUpload;
  return upload?.status !== 'uploaded' && !(upload?.status === 'failed' && upload.retrySafe);
}

async function setScriptClosed({ script, decision, feedback }) {
  const recut = readProductionMode(script) === PRODUCTION_MODES.RECUT;
  let update;
  // 數位分身正在背景產生腳本時不能收起，和原片剪輯產生講稿中一樣（UX-26）。
  if (decision !== 'restore' && !recut && script.generation?.state === 'running') throw generationRunningError();
  if (decision !== 'restore') {
    if (decision === 'return_to_picker' && script.status === SHORT_SCRIPT_STATUSES.APPROVED) {
      throw scriptChangedError();
    }
    if (decision === 'return_to_picker' && !recut) {
      const assets = await ShortAsset.find({ sourceScriptId: script._id }).lean();
      if (assets.some(assetBlocksTopicReturn)) throw scriptChangedError();
    }
    if (recut && (script.recut?.activeTaskId || RECUT_CLOSE_BLOCKED.includes(script.recut?.state))) {
      throw new AppError('Wait for the current recut work to finish before closing this short.', 409, 'RECUT_STATE_INVALID');
    }
    assertTransition(script.status, SHORT_SCRIPT_STATUSES.DISMISSED);
    update = { $set: { status: SHORT_SCRIPT_STATUSES.DISMISSED, statusBeforeDismiss: script.status,
      returnedToPicker: decision === 'return_to_picker', dismissReason: String(feedback || '').trim() || null } };
  } else {
    if (script.status !== SHORT_SCRIPT_STATUSES.DISMISSED) {
      throw new AppError('Only a closed short can be restored.', 409, 'SHORT_SCRIPT_STATE_INVALID');
    }
    // 舊資料沒有記收起前的狀態：有腳本版本就回到待審，沒有就回到待產生。
    const previous = Object.values(SHORT_SCRIPT_STATUSES).includes(script.statusBeforeDismiss)
      && script.statusBeforeDismiss !== SHORT_SCRIPT_STATUSES.DISMISSED
      ? script.statusBeforeDismiss
      : ((script.versions || []).length ? SHORT_SCRIPT_STATUSES.GENERATED : SHORT_SCRIPT_STATUSES.EVIDENCE_READY);
    update = { $set: { status: previous, statusBeforeDismiss: null, dismissReason: null, returnedToPicker: false } };
  }
  const filter = { ...unchangedScriptFilter(script), ...(recut ? { 'recut.revision': script.recut?.revision ?? null } : {}) };
  if (decision === 'return_to_picker' || script.returnedToPicker) {
    filter.productionMode = script.productionMode ?? null;
    filter.$or = [{ 'recutMutationLock.token': null }, { 'recutMutationLock.expiresAt': { $lte: new Date() } }];
  }
  const updated = await ShortScript.findOneAndUpdate(filter, update, { new: true });
  if (!updated) throw scriptChangedError();
  return updated;
}

// 成品退回理由 → 腳本回饋類型（規格書 DR-20）。
//
// 整支影片（畫面、音訊、字幕）都是從腳本生成的，沒有實拍環節，因此六種理由
// 全都追得回腳本；差別只在追到腳本的哪一部分：
//   - contentIncorrect 是「講錯了」→ 證據撈錯，必須重撈（retrieval）
//   - 其餘都是同一份證據下的表達問題 → 只重寫敘事（narrative）
//
// 把 audioIssue 之類的當成 retrieval 會重撈一份本來就正確的證據，等於在對的
// 證據上瞎改；反過來把 contentIncorrect 當成 narrative，則會讓模型在錯誤的
// 證據上反覆重寫，越改越像編的。
const REJECTION_REASON_TO_FEEDBACK_TYPE = {
  [SHORT_ASSET_REVIEW_REASON_CODES.CONTENT_INCORRECT]: SHORT_SCRIPT_FEEDBACK_TYPES.RETRIEVAL,
  [SHORT_ASSET_REVIEW_REASON_CODES.INCOMPLETE]: SHORT_SCRIPT_FEEDBACK_TYPES.NARRATIVE,
  [SHORT_ASSET_REVIEW_REASON_CODES.SUBTITLE_ISSUE]: SHORT_SCRIPT_FEEDBACK_TYPES.NARRATIVE,
  [SHORT_ASSET_REVIEW_REASON_CODES.AUDIO_ISSUE]: SHORT_SCRIPT_FEEDBACK_TYPES.NARRATIVE,
  [SHORT_ASSET_REVIEW_REASON_CODES.VISUAL_QUALITY]: SHORT_SCRIPT_FEEDBACK_TYPES.NARRATIVE,
  [SHORT_ASSET_REVIEW_REASON_CODES.OTHER]: SHORT_SCRIPT_FEEDBACK_TYPES.NARRATIVE,
};

function resolveFeedbackTypeFromReasons(reasons = []) {
  // 只要其中一項是「內容有誤」就走 retrieval——證據錯是更根本的問題，
  // 在錯的證據上重寫敘事不會讓內容變正確。
  const hasContentIssue = reasons.some(
    (reason) => reason?.code === SHORT_ASSET_REVIEW_REASON_CODES.CONTENT_INCORRECT,
  );

  if (hasContentIssue) {
    return SHORT_SCRIPT_FEEDBACK_TYPES.RETRIEVAL;
  }

  return reasons
    .map((reason) => REJECTION_REASON_TO_FEEDBACK_TYPE[reason?.code])
    .find(Boolean) || SHORT_SCRIPT_FEEDBACK_TYPES.NARRATIVE;
}

function buildFeedbackFromReasons(reasons = []) {
  return reasons
    .map((reason) => (reason?.note ? `${reason.code}：${reason.note}` : reason?.code))
    .filter(Boolean)
    .join('；');
}

// 退回範圍與原片剪輯一致：有內容類原因（內容不正確、不完整、其他）回到腳本；只有聲音、畫面、字幕問題時腳本不動。
function isContentRejection(reasons = []) {
  return reasons.some((reason) => SHORT_ASSET_CONTENT_REASON_CODES.includes(reason?.code));
}

/**
 * 成品影片被退回時依原因決定腳本去向（規格書 DR-20，2026-11-23 與原片剪輯對齊）：
 * 內容類原因讓腳本回到 changes_requested 並帶上回饋，老師改好要重新核准；
 * 只有聲音、畫面、字幕問題時腳本維持（或補成）已核准，重新傳回影片即可。
 *
 * 由 shortAsset.service 在成品審核退回後呼叫。**不得因為這裡失敗而讓成品審核失敗**——
 * 審核當下已經寫入資料庫，這裡再拋錯會留下「審核已記錄但 API 回錯誤」的不一致狀態。
 * 因此呼叫端吞錯並記 log，腳本狀態本身在腳本頁看得到。
 *
 * @returns {Promise<object|null>} 更新後的腳本；沒有連結或狀態不允許時回 null
 */
async function applyAssetRejection({
  scriptId, versionNo = null, reasons = [], reviewedBy = null,
} = {}) {
  if (!scriptId) {
    return null;
  }

  const script = await ShortScript.findById(scriptId).lean();
  if (!script) {
    return null;
  }

  const allowed = ALLOWED_TRANSITIONS[script.status] || [];
  if (!isContentRejection(reasons)) {
    // 核准腳本之前就上傳的舊資料（generated）補成已核准，讓老師直接重新傳回影片。
    if (script.status === SHORT_SCRIPT_STATUSES.SCRIPT_APPROVED) return script;
    if (!allowed.includes(SHORT_SCRIPT_STATUSES.SCRIPT_APPROVED)) return null;
    return ShortScript.findOneAndUpdate(
      { _id: script._id, status: script.status },
      { $set: { status: SHORT_SCRIPT_STATUSES.SCRIPT_APPROVED } },
      { new: true },
    );
  }
  if (!allowed.includes(SHORT_SCRIPT_STATUSES.CHANGES_REQUESTED)) {
    return null;
  }

  const versions = script.versions || [];
  // 回饋要記在教師實際看過的那一版。沒有版本號時退回最後一版，並在回饋文字裡標明。
  const targetIndex = versionNo
    ? versions.findIndex((version) => version.versionNo === versionNo)
    : versions.length - 1;

  if (targetIndex < 0) {
    return null;
  }

  const feedbackType = resolveFeedbackTypeFromReasons(reasons);
  const feedback = `成品審核退回：${buildFeedbackFromReasons(reasons) || '未提供理由'}`;

  return ShortScript.findByIdAndUpdate(
    script._id,
    {
      $set: {
        status: SHORT_SCRIPT_STATUSES.CHANGES_REQUESTED,
        [`versions.${targetIndex}.feedback`]: feedback,
        [`versions.${targetIndex}.feedbackType`]: feedbackType,
        [`versions.${targetIndex}.reviewedBy`]: reviewedBy,
        [`versions.${targetIndex}.reviewedAt`]: new Date(),
        [`versions.${targetIndex}.rejectedAsAsset`]: true,
      },
    },
    { new: true },
  );
}

/**
 * 影片成功上架後，把腳本標成 approved（＝已上架）。由 shortAssetPublish.service 呼叫。
 *
 * fail soft：上架已經完成（影片在 YouTube 上），這裡失敗只是標籤沒更新，不能讓上架回錯誤。
 * 已否決的腳本不因此復活；已是 approved 的直接回傳。
 */
async function markScriptPublished({ scriptId } = {}) {
  if (!scriptId) return null;

  const script = await ShortScript.findById(scriptId).lean();
  if (!script) return null;
  if (script.status === SHORT_SCRIPT_STATUSES.APPROVED) return script;

  const allowed = ALLOWED_TRANSITIONS[script.status] || [];
  if (!allowed.includes(SHORT_SCRIPT_STATUSES.APPROVED)) return null;

  return ShortScript.findByIdAndUpdate(
    script._id,
    { $set: { status: SHORT_SCRIPT_STATUSES.APPROVED } },
    { new: true },
  );
}

async function getScriptById({ user, scriptId } = {}) {
  assertObjectId(scriptId, 'short script');

  const script = await ShortScript.findById(scriptId).lean();
  if (!script) {
    throw new AppError('Short script not found.', 404, 'SHORT_SCRIPT_NOT_FOUND');
  }

  const course = await getCourseByIdOrThrow(script.courseId);
  await assertCanManageCourse(user, course);

  const withPlayback = await buildEvidencePlayback(course);
  return withPlayback({ ...script, productionMode: readProductionMode(script) });
}

async function listCourseScripts({ user, courseId } = {}) {
  assertObjectId(courseId, 'course');

  const course = await getCourseByIdOrThrow(courseId);
  await assertCanManageCourse(user, course);

  const scripts = await ShortScript.find({ courseId: course._id }).lean();
  const withPlayback = await buildEvidencePlayback(course);
  return scripts.map((script) => withPlayback({ ...script, productionMode: readProductionMode(script) }));
}

// 數位分身逐句改稿的「依據」要能跳到原片那個時間（2026-11-23 決策 Q1）。
// 證據裡的 videoId 可能是 Video 的 _id 或管線的 videoId，讀取時才對到課程影片，回傳播放方式；
// 不寫回資料庫。本機原片優先（老師可以就地聽，和原片剪輯聽原音一樣），沒有本機檔才用 YouTube。
async function buildEvidencePlayback(course) {
  let videos = [];
  try {
    ({ videos } = await require('./bridgeScope.service').collectScopedVideos(course));
  } catch {
    videos = [];
  }
  const lookup = (videoId) => videos.find((video) => [video._id, video.videoId, video.video_id]
    .filter(Boolean).some((id) => String(id) === String(videoId)));
  return (script) => ({
    ...script,
    evidence: (script.evidence || []).map((item) => {
      const video = item.videoId ? lookup(item.videoId) : null;
      if (!video) return { ...item, playback: null };
      const localAvailable = env.localPlaybackEnabled && Boolean(video.filePath || video.file_path)
        && !video.localCleanupAt && !video.youtubeUpload?.localCleanupAt
        && video.localPlayback?.compatible !== false && !video.metadataOnly;
      return {
        ...item,
        playback: {
          videoObjectId: String(video._id),
          local: localAvailable,
          youtubeVideoId: video.youtubeVideoId || video.youtube_video_id || null,
        },
      };
    }),
  });
}

function assertAvatarMode(script) {
  if (readProductionMode(script) !== PRODUCTION_MODES.AVATAR) {
    throw new AppError('Use the recut workflow for this script.', 409, 'RECUT_STATE_INVALID');
  }
}

module.exports = {
  createScriptWithFrozenEvidence,
  loadExcludedTopicKeys,
  generateScriptVersion,
  startScriptGeneration,
  cancelScriptGeneration,
  recoverInterruptedGenerations,
  submitReview,
  getScriptById,
  listCourseScripts,
  expandMatchesWithNeighbours,
  buildEvidence,
  applyAssetRejection,
  markScriptPublished,
  resolveFeedbackTypeFromReasons,
  isContentRejection,
  ALLOWED_TRANSITIONS,
  // 逐句改稿（shortScriptEdit.service）共用的讀取、額度與並行保護。
  loadScriptForManage,
  assertAvatarMode,
  assertCallBudget,
  countGeminiCall,
  unchangedScriptFilter,
  scriptChangedError,
  latestVersion,
};
