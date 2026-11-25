// 管理員已發布公告的本機紀錄。
// 後端的 POST /admin/notifications 只把公告送給啟用中的學生，沒有「列出已發布公告」的 API，
// 所以「已發布」分頁只能列出這個瀏覽器送出過的公告；換裝置或清除瀏覽器資料就看不到。
// 每位管理員分開存，最多留 MAX_ITEMS 筆，最新的在前。

export const MAX_ITEMS = 50;
const keyFor = (userId) => `ff_admin_broadcasts:${userId || 'unknown'}`;

export function readBroadcastHistory(userId, storage = globalThis.localStorage) {
  try {
    const list = JSON.parse(storage?.getItem(keyFor(userId)) || '[]');
    return Array.isArray(list) ? list.filter((item) => item && item.title) : [];
  } catch {
    return [];
  }
}

export function addBroadcastHistory(userId, entry, storage = globalThis.localStorage) {
  const item = {
    id: entry.id || `b-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
    title: String(entry.title || ''),
    content: String(entry.content || ''),
    urgent: Boolean(entry.urgent),
    recipientCount: Number(entry.recipientCount) || 0,
    sentAt: entry.sentAt || new Date().toISOString(),
  };
  const next = [item, ...readBroadcastHistory(userId, storage)].slice(0, MAX_ITEMS);
  try { storage?.setItem(keyFor(userId), JSON.stringify(next)); } catch { /* storage blocked: 只保留在畫面上 */ }
  return next;
}
