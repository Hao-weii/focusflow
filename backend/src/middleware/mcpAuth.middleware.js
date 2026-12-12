const AppError = require('../utils/appError');
const { toPublicUser } = require('../utils/publicUser');
const { authenticateToken, TOKEN_PATTERN } = require('../services/mcpToken.service');
const oauth = require('../services/mcpOAuth.service');

// Claude 網頁／桌面版的連接器由 Anthropic 雲端連線，可能帶自家 Origin；其他瀏覽器來源一律拒絕。
const AGENT_ORIGINS = new Set(['https://claude.ai', 'https://claude.com']);
const requestOrigin = (req) => `${req.protocol}://${req.get('host')}`;
const challenge = (req, error) => `Bearer resource_metadata="${oauth.urls(requestOrigin(req)).resourceMetadata}"${error ? `, error="${error}"` : ''}`;

// MCP 端點只接受教師的手動權杖或 OAuth access token（UX-31），不吃 cookie 或一般 session。
// 未帶或無效時依 MCP 授權規格回 WWW-Authenticate，指向資源中繼資料，讓 agent 自動走 OAuth 登入。
async function authenticateMcp(req, res, next) {
  if (req.headers.origin && !AGENT_ORIGINS.has(req.headers.origin)) return next(new AppError('Browser requests are not allowed.', 403, 'FORBIDDEN'));
  const match = /^Bearer ([^\s]+)$/.exec(req.headers.authorization || '');
  if (!match) { res.set('WWW-Authenticate', challenge(req)); return next(new AppError('Authentication required.', 401, 'UNAUTHORIZED')); }
  try {
    const found = TOKEN_PATTERN.test(match[1]) ? await authenticateToken(match[1]) : await oauth.authenticateAccessToken(match[1], requestOrigin(req));
    if (!found) { res.set('WWW-Authenticate', challenge(req, 'invalid_token')); return next(new AppError('Invalid or expired token.', 401, 'INVALID_TOKEN')); }
    req.mcpTokenId = found.tokenId;
    req.user = { id: String(found.account._id), ...toPublicUser(found.account) };
    return next();
  } catch (error) {
    if (error.statusCode === 401) res.set('WWW-Authenticate', challenge(req, 'invalid_token'));
    return next(error);
  }
}
module.exports = { authenticateMcp };
