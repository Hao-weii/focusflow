const asyncHandler = require('../utils/asyncHandler');
const AppError = require('../utils/appError');
const { sendSuccess } = require('../utils/apiResponse');
const oauth = require('../services/mcpOAuth.service');

// 中繼資料、註冊與 token 端點依 OAuth 規格回應（{ error, error_description }），和 MCP 端點一樣是統一回應格式的例外；
// 給 FocusFlow 授權頁用的 GET／POST /oauth/authorize 仍用一般格式。
const requestOrigin = (req) => `${req.protocol}://${req.get('host')}`;
const cacheable = (res) => res.set('Cache-Control', 'public, max-age=300');
function oauthJson(handler, status = 200) {
  return async (req, res) => {
    res.set({ 'Cache-Control': 'no-store', Pragma: 'no-cache' });
    try {
      return res.status(status).json(await handler(req));
    } catch (error) {
      if (!(error instanceof oauth.OAuthError)) {
        console.error('[mcp-oauth] unexpected failure', { message: error.message });
        return res.status(500).json({ error: 'server_error' });
      }
      return res.status(error.status).json({ error: error.oauthError, error_description: error.message });
    }
  };
}
const toAppError = (error) => (error instanceof oauth.OAuthError ? new AppError(error.message, error.status === 403 ? 403 : 400, 'VALIDATION_ERROR') : error);

module.exports = {
  protectedResource: (req, res) => cacheable(res).json(oauth.protectedResourceMetadata(requestOrigin(req))),
  authorizationServer: (req, res) => cacheable(res).json(oauth.authorizationServerMetadata(requestOrigin(req))),
  openIdConfiguration: (req, res) => cacheable(res).json(oauth.openIdConfiguration(requestOrigin(req))),
  jwks: (req, res) => cacheable(res).json({ keys: [] }),
  register: oauthJson((req) => oauth.registerClient(req.body || {}), 201),
  token: oauthJson((req) => oauth.token(req.body || {}, requestOrigin(req))),
  describeAuthorization: asyncHandler(async (req, res) => {
    let request;
    try { request = oauth.validateAuthorizeRequest(req.query, requestOrigin(req)); } catch (error) { throw toAppError(error); }
    return sendSuccess(res, { data: { clientName: request.client.name, redirectHost: request.redirectHost } });
  }),
  decideAuthorization: asyncHandler(async (req, res) => {
    const { params, approve } = req.body || {};
    if (!params || typeof params !== 'object' || Array.isArray(params) || typeof approve !== 'boolean') {
      throw new AppError('params 與 approve 為必填。', 400, 'VALIDATION_ERROR');
    }
    let result;
    try { result = oauth.decide({ user: req.user, params, approve, origin: requestOrigin(req) }); } catch (error) { throw toAppError(error); }
    res.set('Cache-Control', 'no-store');
    return sendSuccess(res, { data: result });
  }),
};
