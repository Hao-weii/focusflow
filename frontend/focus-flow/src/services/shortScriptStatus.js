// 給教師看的腳本狀態：由 script.status 加上同一份腳本的成品（listAssets 的
// sourceScriptId）推算，只在前端顯示，不新增後端狀態。
//
// group：action＝需要教師處理；waiting＝等教授、系統或管理員；done＝已結束（已上架、已否決）。
// 工作區的步驟與待辦分組在 recutFlow.js 的 AVATAR_INFO。

export const DISPLAY_STATUS = {
  to_generate: { label: '待生成', group: 'action' },
  to_approve: { label: '待核准腳本', group: 'action' },
  to_film: { label: '等教授製作', group: 'waiting' },
  upload_waiting: { label: '等待補傳', group: 'waiting' },
  uploading: { label: '傳送中', group: 'waiting' },
  upload_failed: { label: '上傳失敗', group: 'action' },
  upload_needs_admin: { label: '上傳失敗', group: 'waiting' },
  in_review: { label: '待審核', group: 'action' },
  // 審核已通過但影片還沒傳完：傳完後系統自動上架（publishApprovedShortAsset）。
  approved_waiting_upload: { label: '審核通過，等上架', group: 'waiting' },
  // 因聲音、畫面、字幕退回，或腳本沒轉成 changes_requested（applyAssetRejection 失敗時不擋審核）。
  asset_rejected: { label: '成品已退回', group: 'action' },
  changes_requested: { label: '需修改', group: 'action' },
  published: { label: '已上架（學生可見）', group: 'done' },
  dismissed: { label: '已否決', group: 'done' },
};

// 同一份腳本的「目前這支」成品：優先取還沒進學生牆的那支（重拍會在它身上換代），
// 沒有才取已發布的。封存的不算。
export function findScriptAsset(scriptId, assets = []) {
  const own = assets.filter((asset) => asset.sourceScriptId === String(scriptId) && asset.status !== 'archived');
  return own.find((asset) => asset.status !== 'published') || own.find((asset) => asset.status === 'published') || null;
}

export function deriveDisplayStatus(script, assets = []) {
  const key = deriveDisplayStatusKey(script, assets);
  return { key, ...DISPLAY_STATUS[key] };
}

function deriveDisplayStatusKey(script, assets) {
  switch (script?.status) {
    case 'dismissed': return 'dismissed';
    case 'approved': return 'published';
    case 'changes_requested': return 'changes_requested';
    case 'evidence_ready': return 'to_generate';
    default: break;
  }

  const asset = findScriptAsset(script?._id, assets);
  // 數位分身要先核准腳本才能傳回影片。核准前就上傳、還在審核或上傳中的舊資料照成品狀態顯示；
  // 被退回的舊資料要先核准，才能重新傳回。
  if (script?.status === 'generated' && (!asset || asset.reviewStatus === 'rejected')) return 'to_approve';
  if (!asset) return 'to_film';
  if (asset.status === 'published') return 'published';
  if (asset.upload?.status === 'waiting') return 'upload_waiting';
  if (asset.upload?.status === 'failed') return asset.upload.retrySafe ? 'upload_failed' : 'upload_needs_admin';
  // upload.status 為 null：成品剛建立，排程上傳還沒寫入狀態，一樣是傳送中。
  if (asset.upload?.status !== 'uploaded') return 'uploading';
  if (asset.reviewStatus === 'rejected') return 'asset_rejected';
  if (asset.reviewStatus === 'approved') return 'approved_waiting_upload';
  return 'in_review';
}
