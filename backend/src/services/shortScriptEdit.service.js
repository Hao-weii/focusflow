const ShortScript = require('../models/shortScript.model');
const AppError = require('../utils/appError');
const { recordUsage } = require('./usageLog.service');
const { SHORT_SCRIPT_STATUSES, USAGE_LOG_EVENTS } = require('../constants/enums');
const {
  loadScriptForManage,
  assertAvatarMode,
  assertCallBudget,
  countGeminiCall,
  unchangedScriptFilter,
  scriptChangedError,
  latestVersion,
} = require('./shortScript.service');
const {
  callGemini,
  buildEvidenceBlock,
  parseJsonPayload,
  findSimplifiedCharacters,
  SUBTITLE_MAX_LENGTH,
  BEAT_PLAN,
} = require('./shortScriptGeneration.service');

// 數位分身逐句改稿（2026-11-23 決策 Q1、Q1-1、Q1-1a、Q8）：和原片剪輯一樣一句一句看、一句一句改。
// 每一句可以直接改口白與字幕、請 AI 只重寫這一句、移除或加回；改完由系統檢查前後句接不接得上。
// 改的是最新一版的內容，改前的原文留在 shots[n].original，版本歷程仍只記 AI 產生的版本。

const NARRATION_MAX_LENGTH = 80;
const TEMPLATE_BASIS = 'template';
// 刪除這些鏡時畫面上要說明影響（Q1-1a），由前端依 arcRole 顯示；這裡只用來告訴模型各鏡的作用。
const ROLE_TEXT = Object.fromEntries(BEAT_PLAN.map((beat) => [beat.role, beat.guide]));

const EDITABLE_STATUSES = [SHORT_SCRIPT_STATUSES.GENERATED, SHORT_SCRIPT_STATUSES.CHANGES_REQUESTED];

function invalid(message) {
  return new AppError(message, 400, 'VALIDATION_ERROR');
}

// 已核准的腳本要先撤回核准；改稿後腳本回到「確認腳本」，要重新核准。
async function loadEditable({ user, scriptId, shotNo = null }) {
  const { script, course } = await loadScriptForManage({ user, scriptId });
  assertAvatarMode(script);
  if (script.generation?.state === 'running') {
    throw new AppError('The script is still being generated.', 409, 'SHORT_SCRIPT_STATE_INVALID');
  }
  if (!EDITABLE_STATUSES.includes(script.status)) {
    throw new AppError(
      script.status === SHORT_SCRIPT_STATUSES.SCRIPT_APPROVED
        ? 'Withdraw the script approval before changing this script.'
        : 'This script cannot be edited now.',
      409,
      'SHORT_SCRIPT_STATE_INVALID',
    );
  }
  const version = latestVersion(script);
  const shots = version?.payload?.shots || [];
  if (!shots.length) throw new AppError('The script has no generated version to edit.', 409, 'SHORT_SCRIPT_STATE_INVALID');
  let index = null;
  if (shotNo !== null) {
    index = shots.findIndex((shot) => Number(shot.shotNo) === Number(shotNo));
    if (index < 0) throw new AppError('Shot not found.', 404, 'NOT_FOUND');
  }
  return { script, course, version, shots, index, versionIndex: script.versions.length - 1 };
}

function validateLine({ shotNo, narration, subtitle }) {
  if (!narration) throw invalid(`鏡 ${shotNo}：口白不能空白。`);
  if (narration.length > NARRATION_MAX_LENGTH) throw invalid(`鏡 ${shotNo}：口白最多 ${NARRATION_MAX_LENGTH} 字。`);
  if (subtitle.length > SUBTITLE_MAX_LENGTH) throw invalid(`鏡 ${shotNo}：字幕最多 ${SUBTITLE_MAX_LENGTH} 字。`);
  if (subtitle && subtitle === narration) throw invalid(`鏡 ${shotNo}：字幕是短字卡，不能和口白一模一樣。`);
  const simplified = [...findSimplifiedCharacters(narration), ...findSimplifiedCharacters(subtitle)];
  if (simplified.length) throw invalid(`鏡 ${shotNo}：請改用繁體中文（${[...new Set(simplified)].join('、')}）。`);
}

// 寫回這一句。比對讀到的狀態與版本數，避免兩個分頁同時改、或改到一半腳本被重新產生。
async function saveShot({ script, versionIndex, index, shot, patch }) {
  const base = `versions.${versionIndex}`;
  const set = {
    status: SHORT_SCRIPT_STATUSES.GENERATED,
    [`${base}.edited`]: true,
    [`${base}.flowCheck`]: null,
  };
  // 第一次改這一句時留下 AI 原文，畫面才能標「已修改」。
  if (!shot.original && ('narration' in patch || 'subtitle' in patch || 'basedOn' in patch)) {
    set[`${base}.payload.shots.${index}.original`] = { narration: shot.narration, subtitle: shot.subtitle };
  }
  for (const [key, value] of Object.entries(patch)) set[`${base}.payload.shots.${index}.${key}`] = value;

  const updated = await ShortScript.findOneAndUpdate(unchangedScriptFilter(script), { $set: set }, { new: true });
  if (!updated) throw scriptChangedError();
  return updated;
}

/**
 * 老師手動改一句（口白、字幕），或移除／加回這一句。不呼叫 AI，不算額度。
 * 內容是否完整由老師判斷（Q1-1）：每一句都能移除，但至少要留一句。
 */
async function editShot({ user, scriptId, shotNo, narration, subtitle, removed } = {}) {
  const { script, shots, index, versionIndex } = await loadEditable({ user, scriptId, shotNo });
  const shot = shots[index];
  const patch = {};

  if (removed !== undefined) {
    if (typeof removed !== 'boolean') throw invalid('removed must be true or false.');
    if (removed && shots.filter((item, i) => i !== index && !item.removed).length === 0) {
      throw invalid('至少要留一句。');
    }
    patch.removed = removed;
  }
  if (narration !== undefined || subtitle !== undefined) {
    const next = {
      shotNo: shot.shotNo,
      narration: String(narration ?? shot.narration ?? '').trim(),
      subtitle: String(subtitle ?? shot.subtitle ?? '').trim(),
    };
    validateLine(next);
    patch.narration = next.narration;
    patch.subtitle = next.subtitle;
  }
  if (!Object.keys(patch).length) throw invalid('Nothing to change.');

  return saveShot({ script, versionIndex, index, shot, patch });
}

const REWRITE_INSTRUCTION = [
  'You rewrite ONE line of a 30-second educational short-video script, grounded ONLY in the provided transcript evidence.',
  'Write in Traditional Chinese as used in Taiwan (zh-TW). NEVER output Simplified Chinese characters.',
  'Keep the line\'s role in the story and roughly the same length so it still fits its duration. Make it connect naturally with the lines before and after it.',
  'Never invent facts, names, numbers, or claims that are absent from the evidence.',
  `The subtitle is a short on-screen card within ${SUBTITLE_MAX_LENGTH} characters and never identical to the narration.`,
  'basedOn is an array of chunkId values taken verbatim from the evidence list. Use "template" only if the original line used "template" (an open question with no answer).',
  'Return ONLY a JSON object: {"narration":string,"subtitle":string,"basedOn":string[]|"template"}',
].join(' ');

function describeLines(shots, highlightIndex = null) {
  return shots.map((shot, i) => {
    const mark = i === highlightIndex ? '【要重寫的這一句】' : '';
    const state = shot.removed ? '（已移除，不會出現在影片裡）' : '';
    return `鏡 ${shot.shotNo}（${shot.arcRole || '—'}，${shot.timeRange || ''}）${mark}${state}：${shot.narration}`;
  }).join('\n');
}

/**
 * 請 AI 只重寫這一句（口白與字幕一起，Q8）。算一次 Gemini 額度；輸出不合規則時不寫入、額度照算。
 */
async function rewriteShot({ user, scriptId, shotNo, note = '' } = {}) {
  const { script, course, shots, index, versionIndex } = await loadEditable({ user, scriptId, shotNo });
  assertCallBudget(script);
  const shot = shots[index];
  const trimmedNote = String(note || '').trim().slice(0, 300);

  const prompt = [
    `主題：${script.topic}`,
    '',
    '可用證據（只能用這些，不得引用未列出的 chunkId）：',
    buildEvidenceBlock(script.evidence || []),
    '',
    '目前整份腳本：',
    describeLines(shots, index),
    '',
    `這一句的作用：${ROLE_TEXT[shot.arcRole] || '—'}`,
    `這一句原本的依據：${Array.isArray(shot.basedOn) ? shot.basedOn.join('、') : shot.basedOn || '—'}`,
    trimmedNote ? `老師的修改意見：${trimmedNote}` : '老師沒有寫修改意見，請讓這一句更清楚、和前後句接得更順。',
  ].join('\n');

  await countGeminiCall(script._id);
  const raw = await callGemini(prompt, { systemInstruction: REWRITE_INSTRUCTION });
  await recordUsage({
    userId: user?.id || null,
    courseId: course._id,
    event: USAGE_LOG_EVENTS.SHORT_SCRIPT_GENERATE,
    metadata: { scriptId: String(script._id), action: 'rewrite_shot', shotNo: shot.shotNo },
  });

  let parsed;
  try { parsed = parseJsonPayload(raw); } catch { parsed = null; }
  const narration = String(parsed?.narration || '').trim();
  const subtitle = String(parsed?.subtitle || '').trim();
  const allowed = new Set((script.evidence || []).map((item) => String(item.chunkId)));
  const basedOn = parsed?.basedOn === TEMPLATE_BASIS && shot.basedOn === TEMPLATE_BASIS
    ? TEMPLATE_BASIS
    : (Array.isArray(parsed?.basedOn) ? parsed.basedOn.map(String) : []);
  const citedOk = basedOn === TEMPLATE_BASIS || (basedOn.length > 0 && basedOn.every((id) => allowed.has(id)));
  try {
    if (!citedOk) throw invalid('引用不在證據裡');
    validateLine({ shotNo: shot.shotNo, narration, subtitle });
  } catch {
    throw new AppError('The AI rewrite did not pass the script checks. Try again or edit the line yourself.', 502, 'SHORT_SCRIPT_OUTPUT_INVALID');
  }

  return saveShot({ script, versionIndex, index, shot, patch: { narration, subtitle, basedOn } });
}

const FLOW_INSTRUCTION = [
  'You check whether a short educational script reads smoothly after the teacher edited or removed some lines.',
  'Only consider the lines that remain, in order. Report a problem only when a line does not follow from the previous remaining line, refers to something that was removed, or the opening question is never answered.',
  'Do not comment on style or wording you merely dislike. If everything connects, return an empty list.',
  'Write each message in Traditional Chinese (zh-TW), under 40 characters, saying what does not connect.',
  'Return ONLY a JSON object: {"issues":[{"shotNo":number,"message":string}]} where shotNo is the remaining line that does not connect.',
].join(' ');

/**
 * 改稿後檢查前後句接不接得上（Q1-1a）。不順的列成建議，老師可以請 AI 重寫那一句，也可以照樣核准。
 * 算一次 Gemini 額度；結果存在最新一版的 flowCheck，再改任何一句就清空。
 */
async function checkFlow({ user, scriptId } = {}) {
  const { script, course, shots, versionIndex } = await loadEditable({ user, scriptId });
  assertCallBudget(script);
  const kept = shots.filter((shot) => !shot.removed);

  await countGeminiCall(script._id);
  const raw = await callGemini([
    `主題：${script.topic}`,
    '',
    '剩下的句子（依播放順序）：',
    describeLines(kept),
  ].join('\n'), { systemInstruction: FLOW_INSTRUCTION });
  await recordUsage({
    userId: user?.id || null,
    courseId: course._id,
    event: USAGE_LOG_EVENTS.SHORT_SCRIPT_GENERATE,
    metadata: { scriptId: String(script._id), action: 'flow_check', keptCount: kept.length },
  });

  let parsed;
  try { parsed = parseJsonPayload(raw); } catch {
    throw new AppError('The flow check returned an unreadable result. Try again.', 502, 'SHORT_SCRIPT_OUTPUT_INVALID');
  }
  const keptNos = new Set(kept.map((shot) => Number(shot.shotNo)));
  const issues = (Array.isArray(parsed?.issues) ? parsed.issues : [])
    .map((issue) => ({ shotNo: Number(issue?.shotNo), message: String(issue?.message || '').trim().slice(0, 80) }))
    .filter((issue) => keptNos.has(issue.shotNo) && issue.message)
    .filter((issue) => !findSimplifiedCharacters(issue.message).length);

  const updated = await ShortScript.findOneAndUpdate(unchangedScriptFilter(script), {
    $set: { [`versions.${versionIndex}.flowCheck`]: { checkedAt: new Date(), issues } },
  }, { new: true });
  if (!updated) throw scriptChangedError();
  return updated;
}

module.exports = { editShot, rewriteShot, checkFlow, NARRATION_MAX_LENGTH };
