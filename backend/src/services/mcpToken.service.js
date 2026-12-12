const crypto = require('crypto');
const User = require('../models/user.model');
const AppError = require('../utils/appError');
const { versionOf, unavailable } = require('./authTokens.service');
const { USER_ROLES } = require('../constants/enums');

// MCP 手動權杖（短影片決策 UX-31）。教師在連線對話框建立後貼進自己的 agent 設定；
// 權杖本身只在建立時回傳一次，User 只存 SHA-256 雜湊。OAuth 授權（kind: oauth）也記在同一份清單，由 mcpOAuth.service 管理。
const MAX_TOKENS = 5;
const LIFETIME_MS = 30 * 86400000;
const LAST_USED_WRITE_INTERVAL_MS = 10 * 60000;
const TOKEN_PATTERN = /^ffmcp_([a-f0-9]{24})_([a-f0-9]{16})_([A-Za-z0-9_-]{43})$/;
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');

function invalidToken() {
  return new AppError('Invalid or expired MCP token.', 401, 'INVALID_TOKEN');
}
function plain(token) {
  return typeof token.toObject === 'function' ? token.toObject() : { ...token };
}
function liveTokens(user, now = Date.now()) {
  return (user.mcpTokens || []).filter((token) => token.tokenVersion === versionOf(user)
    && new Date(token.expiresAt).getTime() > now).map(plain);
}
const toPublicToken = (token) => ({ id: token.id, label: token.label, createdAt: token.createdAt, expiresAt: token.expiresAt,
  lastUsedAt: token.lastUsedAt || null, clientName: token.clientName || null, kind: token.kind === 'oauth' ? 'oauth' : 'token' });

function assertTeacher(user) {
  if (user?.role !== USER_ROLES.TEACHER) throw new AppError('Only teachers can use MCP access.', 403, 'FORBIDDEN');
}
async function loadAccount(userId) {
  let account;
  try { account = await User.findById(userId); } catch { throw unavailable(); }
  if (!account) throw new AppError('User not found.', 404, 'USER_NOT_FOUND');
  return account;
}
async function saveTokens(userId, tokens) {
  try { await User.findByIdAndUpdate(userId, { $set: { mcpTokens: tokens } }); } catch { throw unavailable(); }
}

async function listTokens(user) {
  assertTeacher(user);
  const account = await loadAccount(user.id);
  return liveTokens(account).map(toPublicToken);
}

async function createToken(user, { label } = {}) {
  assertTeacher(user);
  const name = String(label ?? '').trim();
  if (!name || name.length > 40) throw new AppError('label 須為 1～40 字。', 400, 'VALIDATION_ERROR');
  const account = await loadAccount(user.id);
  const tokens = liveTokens(account);
  if (tokens.length >= MAX_TOKENS) {
    throw new AppError(`最多同時保留 ${MAX_TOKENS} 把 MCP 權杖，請先撤銷不用的。`, 409, 'MCP_TOKEN_LIMIT_EXCEEDED');
  }
  const id = crypto.randomBytes(8).toString('hex');
  const secret = crypto.randomBytes(32).toString('base64url');
  const createdAt = new Date();
  const record = { id, kind: 'token', hash: hash(secret), label: name, createdAt, expiresAt: new Date(createdAt.getTime() + LIFETIME_MS),
    lastUsedAt: null, tokenVersion: versionOf(account), clientName: null };
  await saveTokens(account._id, [...tokens, record]);
  return { ...toPublicToken(record), token: `ffmcp_${String(account._id)}_${id}_${secret}` };
}

async function revokeToken(user, tokenId) {
  assertTeacher(user);
  if (!/^[a-f0-9]{16}$/.test(String(tokenId || ''))) throw new AppError('MCP token not found.', 404, 'MCP_TOKEN_NOT_FOUND');
  const account = await loadAccount(user.id);
  if (!(account.mcpTokens || []).some((token) => token.id === tokenId)) throw new AppError('MCP token not found.', 404, 'MCP_TOKEN_NOT_FOUND');
  await saveTokens(account._id, liveTokens(account).filter((token) => token.id !== tokenId));
}

// 每次請求都重查帳號：停用、降級、改密碼或全裝置登出（tokenVersion 遞增）後立即失效。
async function authenticateToken(raw, { now = Date.now() } = {}) {
  const match = TOKEN_PATTERN.exec(String(raw || ''));
  if (!match) throw invalidToken();
  const [, userId, tokenId, secret] = match;
  let account;
  try { account = await User.findById(userId); } catch { throw unavailable(); }
  if (!account || account.isActive === false || account.role !== USER_ROLES.TEACHER || account.mustChangePassword === true) {
    throw invalidToken();
  }
  // OAuth 授權的密鑰是 refresh token，不能當手動權杖用。
  const tokens = liveTokens(account, now);
  const record = tokens.find((token) => token.id === tokenId && token.kind !== 'oauth');
  const expected = Buffer.from(record?.hash || '0'.repeat(64), 'hex');
  const actual = Buffer.from(hash(secret), 'hex');
  if (!record || !crypto.timingSafeEqual(expected, actual)) throw invalidToken();
  if (!record.lastUsedAt || now - new Date(record.lastUsedAt).getTime() > LAST_USED_WRITE_INTERVAL_MS) {
    await saveTokens(account._id, tokens.map((token) => (token.id === tokenId ? { ...token, lastUsedAt: new Date(now) } : token))).catch(() => {});
  }
  return { account, tokenId };
}

// MCP initialize 帶來的 clientInfo.name（例如 claude-code、claude-ai、codex-mcp-client），讓短影片頁知道要開哪個 agent。
async function recordClient(userId, tokenId, clientInfo) {
  const name = String(clientInfo?.name || '').trim().slice(0, 60);
  if (!name) return;
  let account;
  try { account = await User.findById(userId); } catch { return; }
  if (!account) return;
  const tokens = liveTokens(account);
  const target = tokens.find((token) => token.id === tokenId);
  if (!target || target.clientName === name) return;
  target.clientName = name;
  target.lastUsedAt = new Date();
  await saveTokens(account._id, tokens).catch(() => {});
}

module.exports = { listTokens, createToken, revokeToken, authenticateToken, recordClient, MAX_TOKENS, TOKEN_PATTERN };
