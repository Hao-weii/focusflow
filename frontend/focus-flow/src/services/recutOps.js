import { apiFetch } from '../api.js';

// 管理員的短片維運 API：剪片工作機（/admin/recut-workers）與授權撤回待手動處理（/admin/recut-consent/manual-actions）。
// 只有 API 呼叫與純顯示邏輯，方便用 node:test 驗證。

const enc = encodeURIComponent;
const json = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });

export async function listRecutWorkers() {
  const response = await apiFetch('/admin/recut-workers');
  return Array.isArray(response.data?.items) ? response.data.items : [];
}

// 回傳的 key 只會出現這一次，畫面要提示管理員立即複製。
export async function createRecutWorker(name) {
  const response = await apiFetch('/admin/recut-workers', json('POST', { name }));
  return response.data;
}

export async function setRecutWorkerAccepting(workerId, accepting) {
  const response = await apiFetch(`/admin/recut-workers/${enc(workerId)}`, json('PATCH', { accepting }));
  return response.data;
}

// 撤銷是永久的；要讓同一台電腦再接單，需新增工作機取得新金鑰。
export async function revokeRecutWorker(workerId) {
  const response = await apiFetch(`/admin/recut-workers/${enc(workerId)}`, json('PATCH', { isActive: false }));
  return response.data;
}

export async function listRecutManualActions() {
  const response = await apiFetch('/admin/recut-consent/manual-actions');
  return Array.isArray(response.data) ? response.data : [];
}

export async function getShortAsset(assetId) {
  const response = await apiFetch(`/shorts/${enc(assetId)}`);
  return response.data;
}

// 工作機狀態：撤銷 > 製作中 > 暫停 > 待命。
export function workerState(worker) {
  if (!worker?.isActive) return { key: 'revoked', label: '已撤銷', cls: 'br' };
  if (worker.activeJobId) return { key: 'busy', label: '製作中', cls: 'by' };
  if (!worker.accepting) return { key: 'paused', label: '暫停接單', cls: 'bb' };
  return { key: 'idle', label: '接單中', cls: 'bg' };
}

export function youtubeStudioUrl(youtubeVideoId) {
  return youtubeVideoId ? `https://studio.youtube.com/video/${enc(youtubeVideoId)}/edit` : null;
}
