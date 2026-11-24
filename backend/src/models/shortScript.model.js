const mongoose = require('mongoose');
const { PRODUCTION_MODES, RECUT_STATES } = require('../constants/recut');
const {
  SHORT_SCRIPT_STATUSES,
  SHORT_SCRIPT_STATUS_VALUES,
  SHORT_SCRIPT_FEEDBACK_TYPE_VALUES,
} = require('../constants/enums');

// 凍結的證據片段（規格書附錄 C）。
// 這是快照，不是參照：來源影片被刪除、重新處理或自課程移除，都不影響已凍結的內容。
// rawText 存未修飾的 STT 原文，不得自動糾錯後覆蓋——糾錯會引入幻覺，
// 也會讓引用無法比對回原始片段。
const evidenceSchema = new mongoose.Schema(
  {
    code: { type: String, required: true, trim: true },
    chunkId: { type: String, required: true, trim: true },
    videoId: { type: String, default: null, trim: true },
    videoTitle: { type: String, default: null, trim: true },
    startSec: { type: Number, default: null },
    endSec: { type: Number, default: null },
    rawText: { type: String, default: '' },
    transcriptVersion: { type: String, default: 'legacy' },
    // 這一筆是檢索直接命中，還是鄰接擴展補進來的（規格書 C.1）。
    // 兩者在 basedOn 引用時地位相同，但診斷時需要分得出來。
    expandedFrom: { type: String, default: null, trim: true },
  },
  { _id: false },
);

// 候選主題合併前的原始問句（規格書 DR-14：來源為 questions，不是 faqs）。
const sourceQuestionSchema = new mongoose.Schema(
  {
    question: { type: String, required: true, trim: true },
    askCount: { type: Number, default: 0, min: 0 },
    // 提問人數是比次數更可靠的需求訊號（DR-17）。
    uniqueAskerCount: { type: Number, default: 0, min: 0 },
  },
  { _id: false },
);

const versionSchema = new mongoose.Schema(
  {
    versionNo: { type: Number, required: true, min: 1 },
    payload: { type: mongoose.Schema.Types.Mixed, default: null },
    generatedAt: { type: Date, default: null },
    feedback: { type: String, default: null, trim: true },
    feedbackType: { type: String, enum: [...SHORT_SCRIPT_FEEDBACK_TYPE_VALUES, null], default: null },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    reviewedAt: { type: Date, default: null },
    // retrieval 類回饋會重新凍結證據，這裡標記該版本用的是哪一次的證據
    evidenceFrozenAt: { type: Date, default: null },
    // 這一版的回饋是來自「成品影片被退回」而非腳本本身的審核（規格書 DR-20）。
    // 兩者都寫進 feedback，但來源不同：診斷生成品質時必須分得出來，
    // 否則會把「影片做出來才發現的問題」誤算成腳本階段就該攔下的問題。
    rejectedAsAsset: { type: Boolean, default: false },
    // 老師逐句改過這一版（手動改字、移除或請 AI 重寫單句）；每句改前的原文存在 payload.shots[n].original。
    edited: { type: Boolean, default: false },
    // 改稿後的銜接檢查：{ checkedAt, issues: [{ shotNo, message }] }；再改一次就清空。
    flowCheck: { type: mongoose.Schema.Types.Mixed, default: null },
    // 數位分身老師核准這一版腳本的人與時間；撤回核准時清空。
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    approvedAt: { type: Date, default: null },
  },
  { _id: false },
);

const shortScriptSchema = new mongoose.Schema(
  {
    courseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Course',
      required: true,
      index: true,
    },
    topic: { type: String, required: true, trim: true },
    // 候選分群的代表題正規化文字。自動選題以此排除已 approved / dismissed 的主題，
    // 因此同一課程內不得重複（見下方 unique 複合索引）。
    topicKey: { type: String, required: true, trim: true },
    sourceQuestions: { type: [sourceQuestionSchema], default: [] },
    // 為什麼選這一題（規格書 R-04）：教師必須能追溯排名依據。
    selectionReason: { type: mongoose.Schema.Types.Mixed, default: null },
    evidence: { type: [evidenceSchema], default: [] },
    evidenceFrozenAt: { type: Date, default: null },
    versions: { type: [versionSchema], default: [] },
    // 建立時一定要指定產片方式（2026-11-23 起不再預設 avatar）；Shared Atlas 上沒有這個欄位的舊腳本已補成 avatar。
    productionMode: { type: String, enum: Object.values(PRODUCTION_MODES), required: true },
    // Short database mutations only; media/model work never holds this lease.
    recutMutationLock: {
      token: { type: String, default: null, select: false },
      expiresAt: { type: Date, default: null, select: false },
    },
    recut: {
      state: { type: String, enum: Object.values(RECUT_STATES), default: RECUT_STATES.IDLE },
      revision: { type: Number, default: 0 },
      currentVersionId: { type: mongoose.Schema.Types.ObjectId, ref: 'RecutVersion', default: null },
      currentAssetId: { type: mongoose.Schema.Types.ObjectId, ref: 'ShortAsset', default: null },
      currentAssetGenerationVersion: { type: Number, default: null },
      activeTaskId: { type: mongoose.Schema.Types.ObjectId, ref: 'RecutTask', default: null },
      lastCompletedTaskId: { type: mongoose.Schema.Types.ObjectId, ref: 'RecutTask', default: null },
      pendingEditId: { type: mongoose.Schema.Types.ObjectId, ref: 'RecutReviewEvent', default: null },
    },
    status: {
      type: String,
      enum: SHORT_SCRIPT_STATUS_VALUES,
      default: SHORT_SCRIPT_STATUSES.EVIDENCE_READY,
      index: true,
    },
    dismissReason: { type: String, default: null, trim: true },
    // 收起前的狀態，恢復時回到這裡（UX-26）。
    statusBeforeDismiss: { type: String, default: null },
    // 數位分身在背景產生腳本的進度（2026-11-23 與原片剪輯對齊）。running 時不能改稿或收起；
    // failed 記下原因，老師按重新產生再試。後端重啟時 running 的會改成 failed（interrupted）。
    generation: {
      state: { type: String, enum: [null, 'running', 'failed'], default: null },
      // 每次背景產生的識別碼：取消後再開始新的一次時，舊的那次晚到的結果不會寫進來。
      runId: { type: String, default: null },
      startedAt: { type: Date, default: null },
      finishedAt: { type: Date, default: null },
      errorCode: { type: String, default: null },
      errorMessage: { type: String, default: null },
    },
    // 數位分身這支短片已呼叫 Gemini 的次數（產生、請 AI 重寫、修改後重新檢查），上限 SHORT_SCRIPT_MAX_CALLS。
    geminiCallCount: { type: Number, default: 0, min: 0 },
    returnedToPicker: { type: Boolean, default: false },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
  },
  { timestamps: true },
);

shortScriptSchema.index({ courseId: 1, status: 1, createdAt: -1 });
shortScriptSchema.index({ courseId: 1, topicKey: 1 }, { unique: true });

module.exports = mongoose.model('ShortScript', shortScriptSchema);
