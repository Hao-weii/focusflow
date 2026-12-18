const asyncHandler = require('../utils/asyncHandler');
const AppError = require('../utils/appError');
const env = require('../config/env');
const { sendSuccess } = require('../utils/apiResponse');
const tokenService = require('../services/mcpToken.service');
const mcpServer = require('../services/mcpServer.service');
const previewService = require('../services/mcpPreview.service');

// 給 agent 的連結用網站的對外網址（正式站為 CSRF_TRUSTED_ORIGINS 的第一個），不信任請求帶來的 Host。
const publicOrigin = (req) => env.csrfTrustedOrigins[0] || `${req.protocol}://${req.get('host')}`;

// JSON-RPC 是 MCP 協定格式，和 SSE 一樣是統一回應格式的例外（.claude/rules/api-design.md）。
const handleMessage = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const response = await mcpServer.handle(req.body, req.user, {
    onInitialize: (clientInfo) => tokenService.recordClient(req.user.id, req.mcpTokenId, clientInfo),
    origin: publicOrigin(req),
  });
  if (!response) return res.status(202).end();
  return res.status(200).json(response);
});
const rejectStream = (req, res, next) => {
  res.set('Allow', 'POST');
  next(new AppError('This MCP server does not offer an SSE stream.', 405, 'METHOD_NOT_ALLOWED'));
};
const listTokens = asyncHandler(async (req, res) => {
  const tokens = await tokenService.listTokens(req.user);
  return sendSuccess(res, { data: tokens, meta: { total: tokens.length, limit: tokenService.MAX_TOKENS } });
});
const createToken = asyncHandler(async (req, res) => {
  const body = req.body || {};
  if (typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => key !== 'label')) {
    throw new AppError('Unexpected MCP token fields.', 400, 'VALIDATION_ERROR');
  }
  res.set('Cache-Control', 'no-store');
  return sendSuccess(res, { statusCode: 201, message: 'MCP token created.', data: await tokenService.createToken(req.user, body) });
});
const revokeToken = asyncHandler(async (req, res) => {
  await tokenService.revokeToken(req.user, req.params.tokenId);
  return res.status(204).end();
});
// 初版播放：回傳 MP4 本體（支援拖曳播放的 Range 請求），錯誤沿用一般 JSON 格式。
const streamPreview = asyncHandler(async (req, res) => {
  const file = await previewService.resolvePreview(req.params.token);
  res.set({ 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' });
  return res.sendFile(file, { headers: { 'Content-Type': 'video/mp4' } });
});
module.exports = { handleMessage, rejectStream, listTokens, createToken, revokeToken, streamPreview };
