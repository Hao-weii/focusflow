'use strict';
const jwt = require('jsonwebtoken');
const env = require('../config/env');
const AppError = require('../utils/appError');
const { verifyToken } = require('./authTokens.service');
const { USER_ROLES } = require('../constants/enums');

// 初版播放連結（短影片決策 UX-31）：教師在自己的 agent 裡直接看渲染好的初版，確定沒問題再到網站上架。
// 連結 30 分鐘內有效，只對這支成品有效；每次播放都重查教師帳號、課程權限與檔案。
const PREVIEW_TTL_SECONDS = 30 * 60;
const notFound = () => new AppError('Preview not found or expired.', 404, 'NOT_FOUND');

async function loadCurrentAsset(script) {
  const { recutSnapshot } = require('./recutState.service');
  const state = recutSnapshot(script);
  if (!state.currentAssetId) throw new AppError('還沒有渲染完成的成品。', 409, 'RECUT_RENDER_UNAVAILABLE');
  const asset = await require('../models/shortAsset.model').findById(state.currentAssetId).lean();
  if (!asset || String(asset.sourceScriptId) !== String(script._id)) throw new AppError('成品不存在。', 409, 'RECUT_RENDER_UNAVAILABLE');
  return asset;
}

function localFile(asset) {
  const { inspectLocalUploadFile } = require('../utils/localVideoSource');
  let file = null;
  try { file = asset?.filePath && inspectLocalUploadFile(asset.filePath); } catch { file = null; }
  return file?.safe && file.exists ? file.localPath : null;
}

async function createPreviewLink({ user, scriptId, origin }, { now = () => Date.now() } = {}) {
  const script = await require('./recut.service').loadForManage({ user, scriptId });
  const asset = await loadCurrentAsset(script);
  if (!localFile(asset)) throw new AppError('成品檔案已不在主機上，請到網站的短影片頁觀看。', 409, 'RECUT_RENDER_UNAVAILABLE');
  const exp = Math.floor(now() / 1000) + PREVIEW_TTL_SECONDS;
  const token = jwt.sign({ typ: 'mcp_preview', sub: String(user.id), sid: String(script._id), aid: String(asset._id), exp },
    env.jwtSecret, { algorithm: 'HS256' });
  return { url: `${origin}/api/v1/mcp-previews/${token}`, expiresAt: new Date(exp * 1000).toISOString(),
    generationVersion: asset.generationVersion ?? null };
}

async function resolvePreview(token) {
  let payload;
  try { payload = verifyToken(token); } catch { throw notFound(); }
  if (payload.typ !== 'mcp_preview' || !payload.sub || !payload.sid || !payload.aid) throw notFound();
  const account = await require('../models/user.model').findById(payload.sub).lean();
  if (!account || account.isActive === false || account.role !== USER_ROLES.TEACHER) throw notFound();
  const user = { id: String(account._id), role: account.role };
  let script;
  try { script = await require('./recut.service').loadForManage({ user, scriptId: payload.sid }); } catch { throw notFound(); }
  const asset = await loadCurrentAsset(script).catch(() => null);
  const file = asset && String(asset._id) === payload.aid && localFile(asset);
  if (!file) throw notFound();
  return file;
}

module.exports = { createPreviewLink, resolvePreview, PREVIEW_TTL_SECONDS };
