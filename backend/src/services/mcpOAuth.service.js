'use strict';
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const env = require('../config/env');
const User = require('../models/user.model');
const { versionOf } = require('./authTokens.service');
const { USER_ROLES } = require('../constants/enums');

// 教師用桌面版 Claude 的連接器登入 FocusFlow（短影片決策 UX-31）。
// OAuth 2.1：PKCE（S256）、動態客戶端註冊（RFC 7591）、資源中繼資料（RFC 9728）與授權伺服器中繼資料（RFC 8414）。
// - 客戶端不落地：client_id 是簽章過的「名稱＋導回網址」，伺服器重啟後仍可驗證。
// - 授權碼只放記憶體、5 分鐘、只能用一次；後端重啟時教師重新按一次連線即可。
// - 授權記在 User.mcpTokens（kind: oauth），和手動權杖一起列出、撤銷；改密碼或全裝置登出即失效。
const ACCESS_TTL_SECONDS = 3600;
const GRANT_TTL_MS = 30 * 86400000;
const CODE_TTL_MS = 5 * 60000;
const MAX_GRANTS = 5;
const SCOPE = 'shorts';
const REFRESH_PATTERN = /^ffmcpr_([a-f0-9]{24})_([a-f0-9]{16})_([A-Za-z0-9_-]{43})$/;
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
const b64url = (value) => Buffer.from(value).toString('base64url');
const sign = (value) => crypto.createHmac('sha256', env.jwtSecret).update(`mcp-oauth-client:${value}`).digest('base64url');
const codes = new Map();

class OAuthError extends Error {
  constructor(error, description, status = 400) { super(description); this.oauthError = error; this.status = status; }
}

function urls(origin) {
  const base = env.csrfTrustedOrigins[0] || origin;
  return { origin: base, issuer: `${base}/api/v1/oauth`, resource: `${base}/api/v1/mcp`,
    resourceMetadata: `${base}/api/v1/oauth/protected-resource`, authorize: `${base}/oauth/authorize`,
    token: `${base}/api/v1/oauth/token`, register: `${base}/api/v1/oauth/register` };
}
function protectedResourceMetadata(origin) {
  const u = urls(origin);
  return { resource: u.resource, authorization_servers: [u.issuer], bearer_methods_supported: ['header'], scopes_supported: [SCOPE],
    resource_name: 'FocusFlow 短影片' };
}
function authorizationServerMetadata(origin) {
  const u = urls(origin);
  return { issuer: u.issuer, authorization_endpoint: u.authorize, token_endpoint: u.token, registration_endpoint: u.register,
    response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'], scopes_supported: [SCOPE] };
}
// OpenID 路徑的探索結果必須符合 OIDC 欄位格式（官方 MCP SDK 會驗證）；本伺服器不發 id_token，jwks 為空。
function openIdConfiguration(origin) {
  return { ...authorizationServerMetadata(origin), jwks_uri: `${urls(origin).issuer}/jwks`, subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['RS256'] };
}

// 只接受已知 agent 的導回網址：Claude 網頁／桌面版，以及本機 CLI（Claude Code、Codex）的 localhost 回呼。
function redirectAllowed(value) {
  let url;
  try { url = new URL(value); } catch { return false; }
  if (url.hash || url.username || url.password) return false;
  if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return ['http:', 'https:'].includes(url.protocol);
  return url.protocol === 'https:' && (env.mcpOAuthRedirectHosts || []).includes(url.hostname);
}
function registerClient(body = {}) {
  const name = String(body.client_name || 'AI agent').trim().slice(0, 60) || 'AI agent';
  const redirects = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
  if (!redirects.length || redirects.length > 5 || redirects.some((uri) => uri.length > 300 || !redirectAllowed(uri))) {
    throw new OAuthError('invalid_redirect_uri', '只接受 Claude 或本機 agent 的導回網址。');
  }
  if (body.token_endpoint_auth_method && body.token_endpoint_auth_method !== 'none') {
    throw new OAuthError('invalid_client_metadata', '只支援公開客戶端（token_endpoint_auth_method=none）。');
  }
  const payload = b64url(JSON.stringify({ n: name, r: redirects }));
  return { client_id: `ffc_${payload}.${sign(payload)}`, client_id_issued_at: Math.floor(Date.now() / 1000), client_name: name,
    redirect_uris: redirects, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' };
}
function parseClient(clientId) {
  const match = /^ffc_([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(String(clientId || ''));
  if (!match) throw new OAuthError('invalid_client', '未註冊的客戶端。', 401);
  const expected = Buffer.from(sign(match[1])); const actual = Buffer.from(match[2]);
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) throw new OAuthError('invalid_client', '未註冊的客戶端。', 401);
  try {
    const data = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8'));
    return { id: clientId, name: String(data.n || 'AI agent'), redirectUris: Array.isArray(data.r) ? data.r : [] };
  } catch { throw new OAuthError('invalid_client', '未註冊的客戶端。', 401); }
}

// 授權頁與同意送出共用：參數不合法時不導回（無法確認導回網址可信）。
function validateAuthorizeRequest(params = {}, origin) {
  const client = parseClient(params.client_id);
  const redirectUri = String(params.redirect_uri || '');
  if (!client.redirectUris.includes(redirectUri)) throw new OAuthError('invalid_request', '導回網址與註冊時不同。');
  if (params.response_type !== 'code') throw new OAuthError('unsupported_response_type', '只支援 response_type=code。');
  if (params.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(String(params.code_challenge || ''))) {
    throw new OAuthError('invalid_request', '需要 PKCE（S256）。');
  }
  if (params.resource !== undefined && params.resource !== urls(origin).resource) throw new OAuthError('invalid_target', '授權對象不是這個 MCP 伺服器。');
  return { client, redirectUri, codeChallenge: params.code_challenge, state: params.state === undefined ? undefined : String(params.state).slice(0, 500),
    redirectHost: new URL(redirectUri).host };
}
function withQuery(uri, values) {
  const url = new URL(uri);
  for (const [key, value] of Object.entries(values)) if (value !== undefined) url.searchParams.set(key, value);
  return url.toString();
}
function decide({ user, params, approve, origin }, { now = Date.now } = {}) {
  if (user?.role !== USER_ROLES.TEACHER) throw new OAuthError('access_denied', '只有教師可以連接 AI agent。', 403);
  const request = validateAuthorizeRequest(params, origin);
  if (!approve) return { redirectUrl: withQuery(request.redirectUri, { error: 'access_denied', state: request.state }) };
  for (const [key, value] of codes) if (value.expiresAt <= now()) codes.delete(key);
  const code = crypto.randomBytes(32).toString('base64url');
  codes.set(hash(code), { userId: String(user.id), clientId: request.client.id, clientName: request.client.name,
    redirectUri: request.redirectUri, codeChallenge: request.codeChallenge, expiresAt: now() + CODE_TTL_MS });
  return { redirectUrl: withQuery(request.redirectUri, { code, state: request.state, iss: urls(origin).issuer }) };
}

const plain = (token) => (typeof token.toObject === 'function' ? token.toObject() : { ...token });
function liveGrants(account, now) {
  return (account.mcpTokens || []).filter((t) => t.tokenVersion === versionOf(account) && new Date(t.expiresAt).getTime() > now).map(plain);
}
async function loadTeacher(userId) {
  const account = await User.findById(userId);
  if (!account || account.isActive === false || account.role !== USER_ROLES.TEACHER || account.mustChangePassword === true) {
    throw new OAuthError('invalid_grant', '帳號無法使用。');
  }
  return account;
}
function issueAccess(account, grantId, origin, now) {
  const iat = Math.floor(now / 1000);
  return jwt.sign({ typ: 'mcp_access', sub: String(account._id), gid: grantId, ver: versionOf(account), aud: urls(origin).resource, iat, exp: iat + ACCESS_TTL_SECONDS },
    env.jwtSecret, { algorithm: 'HS256' });
}
function tokenResponse(account, grantId, secret, origin, now) {
  return { access_token: issueAccess(account, grantId, origin, now), token_type: 'Bearer', expires_in: ACCESS_TTL_SECONDS,
    refresh_token: `ffmcpr_${String(account._id)}_${grantId}_${secret}`, scope: SCOPE };
}
async function exchangeCode(body, origin, now) {
  const key = hash(String(body.code || ''));
  const entry = codes.get(key);
  codes.delete(key);
  if (!entry || entry.expiresAt <= now) throw new OAuthError('invalid_grant', '授權碼無效或已過期。');
  if (entry.clientId !== body.client_id || entry.redirectUri !== body.redirect_uri) throw new OAuthError('invalid_grant', '授權碼不屬於這個客戶端。');
  const verifier = String(body.code_verifier || '');
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || crypto.createHash('sha256').update(verifier).digest('base64url') !== entry.codeChallenge) {
    throw new OAuthError('invalid_grant', 'PKCE 驗證失敗。');
  }
  if (body.resource !== undefined && body.resource !== urls(origin).resource) throw new OAuthError('invalid_target', '授權對象不是這個 MCP 伺服器。');
  const account = await loadTeacher(entry.userId);
  let grants = liveGrants(account, now);
  // 額滿時讓出最舊的 OAuth 授權；全是手動權杖時請教師先撤銷。
  while (grants.length >= MAX_GRANTS) {
    const oldest = grants.filter((g) => g.kind === 'oauth').sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))[0];
    if (!oldest) throw new OAuthError('invalid_request', `已有 ${MAX_GRANTS} 把 MCP 權杖，請先在 FocusFlow 撤銷不用的。`);
    grants = grants.filter((g) => g.id !== oldest.id);
  }
  const id = crypto.randomBytes(8).toString('hex'); const secret = crypto.randomBytes(32).toString('base64url');
  grants.push({ id, kind: 'oauth', hash: hash(secret), label: entry.clientName, clientName: entry.clientName, oauthClientId: entry.clientId,
    createdAt: new Date(now), expiresAt: new Date(now + GRANT_TTL_MS), lastUsedAt: new Date(now), tokenVersion: versionOf(account) });
  await User.findByIdAndUpdate(account._id, { $set: { mcpTokens: grants } });
  return tokenResponse(account, id, secret, origin, now);
}
async function refresh(body, origin, now) {
  const match = REFRESH_PATTERN.exec(String(body.refresh_token || ''));
  if (!match) throw new OAuthError('invalid_grant', 'refresh token 無效。');
  const [, userId, grantId, secret] = match;
  const account = await loadTeacher(userId);
  const grants = liveGrants(account, now);
  const grant = grants.find((g) => g.id === grantId && g.kind === 'oauth');
  const expected = Buffer.from(grant?.hash || '0'.repeat(64), 'hex'); const actual = Buffer.from(hash(secret), 'hex');
  if (!grant || !crypto.timingSafeEqual(expected, actual) || grant.oauthClientId !== body.client_id) throw new OAuthError('invalid_grant', 'refresh token 無效。');
  const next = crypto.randomBytes(32).toString('base64url');
  grant.hash = hash(next); grant.lastUsedAt = new Date(now);
  await User.findByIdAndUpdate(account._id, { $set: { mcpTokens: grants } });
  return tokenResponse(account, grantId, next, origin, now);
}
async function token(body = {}, origin, { now = Date.now() } = {}) {
  parseClient(body.client_id);
  if (body.grant_type === 'authorization_code') return exchangeCode(body, origin, now);
  if (body.grant_type === 'refresh_token') return refresh(body, origin, now);
  throw new OAuthError('unsupported_grant_type', '只支援 authorization_code 與 refresh_token。');
}

// MCP 端點驗證 OAuth access token：簽章、對象、帳號版本與授權是否仍在（撤銷後立即失效）。
async function authenticateAccessToken(raw, origin, { now = Date.now() } = {}) {
  let payload;
  try { payload = jwt.verify(raw, env.jwtSecret, { algorithms: ['HS256'], audience: urls(origin).resource }); } catch { return null; }
  if (payload.typ !== 'mcp_access' || !/^[a-f0-9]{24}$/.test(payload.sub || '') || !/^[a-f0-9]{16}$/.test(payload.gid || '')) return null;
  const account = await User.findById(payload.sub);
  if (!account || account.isActive === false || account.role !== USER_ROLES.TEACHER || payload.ver !== versionOf(account)) return null;
  if (!liveGrants(account, now).some((g) => g.id === payload.gid && g.kind === 'oauth')) return null;
  return { account, tokenId: payload.gid };
}

module.exports = { OAuthError, protectedResourceMetadata, authorizationServerMetadata, openIdConfiguration, registerClient, parseClient,
  validateAuthorizeRequest, decide, token, authenticateAccessToken, urls, redirectAllowed, ACCESS_TTL_SECONDS, resetForTests: () => codes.clear() };
