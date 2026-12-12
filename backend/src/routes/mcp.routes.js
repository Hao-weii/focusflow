const express = require('express');
const env = require('../config/env');
const AppError = require('../utils/appError');
const { authenticate } = require('../middleware/auth.middleware');
const { authorizeRoles } = require('../middleware/role.middleware');
const { authenticateMcp } = require('../middleware/mcpAuth.middleware');
const { USER_ROLES } = require('../constants/enums');
const controller = require('../controllers/mcp.controller');
const oauth = require('../controllers/mcpOAuth.controller');

const router = express.Router();

// MCP 工具會操作短影片流程，所以兩個開關都開才存在；關閉時回 404，不透露功能存在（UX-31）。
// 和 short-script.routes 一樣，guard 掛在每條路由上，不用 router.use()。
function requireMcpEnabled(req, res, next) {
  if (!env.mcpEnabled || !env.shortScriptAutomationEnabled) return next(new AppError('Not found.', 404, 'NOT_FOUND'));
  return next();
}
const teacher = [requireMcpEnabled, authenticate, authorizeRoles(USER_ROLES.TEACHER)];

router.get('/mcp-tokens', teacher, controller.listTokens);
router.post('/mcp-tokens', teacher, controller.createToken);
router.delete('/mcp-tokens/:tokenId', teacher, controller.revokeToken);
router.post('/mcp', requireMcpEnabled, authenticateMcp, controller.handleMessage);
router.get('/mcp', requireMcpEnabled, controller.rejectStream);
// 初版播放連結本身就是憑證（30 分鐘、單一成品），不需要登入。
router.get('/mcp-previews/:token', requireMcpEnabled, controller.streamPreview);

// OAuth：桌面版 Claude 連接器只填網址，以 FocusFlow 教師帳號登入。
router.get('/oauth/protected-resource', requireMcpEnabled, oauth.protectedResource);
router.get('/oauth/.well-known/oauth-authorization-server', requireMcpEnabled, oauth.authorizationServer);
router.get('/oauth/.well-known/openid-configuration', requireMcpEnabled, oauth.openIdConfiguration);
router.get('/oauth/jwks', requireMcpEnabled, oauth.jwks);
router.post('/oauth/register', requireMcpEnabled, oauth.register);
router.post('/oauth/token', requireMcpEnabled, oauth.token);
router.get('/oauth/authorize', teacher, oauth.describeAuthorization);
router.post('/oauth/authorize', teacher, oauth.decideAuthorization);

module.exports = router;
