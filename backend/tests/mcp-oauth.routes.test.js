'use strict';
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { describe, it, before, after, beforeEach } = require('node:test');
const { env, resetStore, startServer, stopServer, jsonRequest, loginAs } = require('./helpers/backendTestHarness');
const oauthService = require('../src/services/mcpOAuth.service');

const TEACHER = ['teacher@focusflow.local', 'Teacher123!', 'teacher'];
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

describe('MCP OAuth（桌面版 Claude 連接器，UX-31）', () => {
  let server; let previous;
  const request = (p, options) => jsonRequest(server.baseUrl, `/api/v1${p}`, options);
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const resource = () => `${env.csrfTrustedOrigins[0]}/api/v1/mcp`;
  const form = (p, values) => fetch(`${server.baseUrl}/api/v1${p}`, { method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(values) })
    .then(async (response) => ({ status: response.status, body: await response.json() }));
  const register = (redirect = REDIRECT) => request('/oauth/register', { method: 'POST', body: { client_name: 'Claude', redirect_uris: [redirect] } });
  const authorizeParams = (clientId, extra = {}) => ({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge,
    code_challenge_method: 'S256', state: 'xyz', resource: resource(), ...extra });
  async function authorize(approve = true) {
    const clientId = (await register()).body.client_id;
    const session = await loginAs(server.baseUrl, ...TEACHER);
    const decided = await request('/oauth/authorize', { method: 'POST', token: session, body: { params: authorizeParams(clientId), approve } });
    assert.equal(decided.status, 200);
    return { clientId, session, redirect: new URL(decided.body.data.redirectUrl) };
  }
  async function connect() {
    const { clientId, session, redirect } = await authorize();
    const tokens = await form('/oauth/token', { grant_type: 'authorization_code', code: redirect.searchParams.get('code'), code_verifier: verifier,
      client_id: clientId, redirect_uri: REDIRECT, resource: resource() });
    assert.equal(tokens.status, 200, JSON.stringify(tokens.body));
    return { clientId, session, tokens: tokens.body };
  }
  const rpc = (token, message) => request('/mcp', { method: 'POST', token, body: message });

  before(async () => { previous = { mcpEnabled: env.mcpEnabled, shortScriptAutomationEnabled: env.shortScriptAutomationEnabled }; server = await startServer(); });
  after(async () => { Object.assign(env, previous); await stopServer(server.server); });
  beforeEach(() => { resetStore(); oauthService.resetForTests(); env.mcpEnabled = true; env.shortScriptAutomationEnabled = true; });

  it('未登入呼叫 MCP 時回 401 並指向資源中繼資料，可一路探索到授權伺服器', async () => {
    const result = await rpc(undefined, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(result.status, 401);
    const metadataUrl = /resource_metadata="([^"]+)"/.exec(result.response.headers.get('www-authenticate'))[1];
    const metadata = await request(new URL(metadataUrl).pathname.replace('/api/v1', ''));
    assert.equal(metadata.body.resource, resource());
    const issuer = metadata.body.authorization_servers[0];
    const asm = await request(`${new URL(issuer).pathname.replace('/api/v1', '')}/.well-known/oauth-authorization-server`);
    assert.equal(asm.body.issuer, issuer);
    assert.deepEqual(asm.body.code_challenge_methods_supported, ['S256']);
  });

  it('根目錄標準位置與 OpenID 相容位置都可讀，OpenID 版含 OIDC 必填欄位', async () => {
    assert.equal((await jsonRequest(server.baseUrl, '/.well-known/oauth-protected-resource/api/v1/mcp')).status, 200);
    const asm = await jsonRequest(server.baseUrl, '/.well-known/oauth-authorization-server/api/v1/oauth');
    assert.equal(asm.body.token_endpoint, `${env.csrfTrustedOrigins[0]}/api/v1/oauth/token`);
    const oidc = await request('/oauth/.well-known/openid-configuration');
    assert.ok(oidc.body.jwks_uri && oidc.body.subject_types_supported.length && oidc.body.id_token_signing_alg_values_supported.length);
    assert.deepEqual((await request('/oauth/jwks')).body, { keys: [] });
  });

  it('開關關閉時中繼資料與 OAuth 端點都回 404', async () => {
    env.mcpEnabled = false;
    assert.equal((await request('/oauth/protected-resource')).status, 404);
    assert.equal((await jsonRequest(server.baseUrl, '/.well-known/oauth-protected-resource')).status, 404);
    assert.equal((await register()).status, 404);
  });

  it('只接受 Claude 或本機的導回網址', async () => {
    assert.equal((await register()).status, 201);
    assert.equal((await register('http://localhost:33418/callback')).status, 201);
    const evil = await register('https://evil.example/callback');
    assert.equal(evil.status, 400);
    assert.equal(evil.body.error, 'invalid_redirect_uri');
  });

  it('授權頁顯示客戶端名稱；學生不能授權', async () => {
    const clientId = (await register()).body.client_id;
    const session = await loginAs(server.baseUrl, ...TEACHER);
    const query = new URLSearchParams(authorizeParams(clientId)).toString();
    assert.deepEqual((await request(`/oauth/authorize?${query}`, { token: session })).body.data, { clientName: 'Claude', redirectHost: 'claude.ai' });
    const student = await loginAs(server.baseUrl, 'student@focusflow.local', 'Student123!', 'student');
    assert.equal((await request(`/oauth/authorize?${query}`, { token: student })).status, 403);
  });

  it('偽造的 client_id、缺 PKCE 或導回網址不符都拒絕', async () => {
    const session = await loginAs(server.baseUrl, ...TEACHER);
    const clientId = (await register()).body.client_id;
    for (const params of [authorizeParams(`${clientId.slice(0, -2)}${clientId.endsWith('xx') ? 'yy' : 'xx'}`), authorizeParams(clientId, { code_challenge_method: 'plain' }),
      authorizeParams(clientId, { redirect_uri: 'https://claude.ai/other' })]) {
      assert.equal((await request('/oauth/authorize', { method: 'POST', token: session, body: { params, approve: true } })).status, 400);
    }
  });

  it('教師同意後換到 token，可呼叫 MCP 工具', async () => {
    const { tokens } = await connect();
    assert.equal(tokens.token_type, 'Bearer');
    assert.ok(tokens.refresh_token.startsWith('ffmcpr_'));
    assert.equal((await rpc(tokens.access_token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'claude-ai' } } })).status, 200);
    const list = await rpc(tokens.access_token, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.ok(list.body.result.tools.some((tool) => tool.name === 'get_recut_preview'));
  });

  it('拒絕時導回 access_denied 並保留 state', async () => {
    const { redirect } = await authorize(false);
    assert.equal(redirect.searchParams.get('error'), 'access_denied');
    assert.equal(redirect.searchParams.get('state'), 'xyz');
    assert.equal(redirect.searchParams.get('code'), null);
  });

  it('授權碼只能用一次，PKCE 錯誤時拒絕', async () => {
    const { clientId, redirect } = await authorize();
    const code = redirect.searchParams.get('code');
    assert.equal((await form('/oauth/token', { grant_type: 'authorization_code', code, code_verifier: 'x'.repeat(43), client_id: clientId, redirect_uri: REDIRECT })).body.error, 'invalid_grant');
    assert.equal((await form('/oauth/token', { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT })).body.error, 'invalid_grant');
  });

  it('refresh token 會輪替，舊的立即失效', async () => {
    const { clientId, tokens } = await connect();
    const next = await form('/oauth/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId });
    assert.equal(next.status, 200);
    assert.notEqual(next.body.refresh_token, tokens.refresh_token);
    assert.equal((await form('/oauth/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId })).body.error, 'invalid_grant');
  });

  it('授權列在權杖清單，撤銷後 access token 立即失效', async () => {
    const { session, tokens } = await connect();
    const grant = (await request('/mcp-tokens', { token: session })).body.data.find((item) => item.kind === 'oauth');
    assert.equal(grant.label, 'Claude');
    assert.equal((await request(`/mcp-tokens/${grant.id}`, { method: 'DELETE', token: session })).status, 204);
    assert.equal((await rpc(tokens.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
  });

  it('refresh token 改成手動權杖格式也不能用', async () => {
    const { tokens } = await connect();
    assert.equal((await rpc(tokens.refresh_token.replace(/^ffmcpr_/, 'ffmcp_'), { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
  });
});
