'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
const { describe, it, before, after, beforeEach } = require('node:test');
const { env, ids, store, resetStore, startServer, stopServer, jsonRequest, loginAs, newObjectId } = require('./helpers/backendTestHarness');
const { TOKEN_PATTERN } = require('../src/services/mcpToken.service');
const { recutQueue } = require('../src/services/recutQueue.service');
const { seedScript } = require('./helpers/recutFixtures');
const { fixture } = require('./helpers/recutPipelineFixtures');
const { createRecutSource } = require('../src/services/recutState.service');
const { configureRecutApplication } = require('../src/services/recutApplication.service');

const TEACHER = ['teacher@focusflow.local', 'Teacher123!', 'teacher'];
const STUDENT = ['student@focusflow.local', 'Student123!', 'student'];

describe('MCP 端點與權杖（UX-31）', () => {
  let server; let previous;
  const request = (p, options) => jsonRequest(server.baseUrl, `/api/v1${p}`, options);
  const rpc = (token, message, headers = {}) => request('/mcp', { method: 'POST', token, body: message, headers });
  async function createMcpToken(label = 'Claude Code') {
    const session = await loginAs(server.baseUrl, ...TEACHER);
    const result = await request('/mcp-tokens', { method: 'POST', token: session, body: { label } });
    assert.equal(result.status, 201);
    return { session, created: result.body.data };
  }
  function sourceSteps(f) {
    return [{ id: 'fake-source', stage: 'sourceCheck', run: async ({ task }) => ({ sourceId: String((await createRecutSource({ ...f.source, _id: undefined,
      scriptId: task.scriptId, videoId: ids.teacherVideo, frozenAt: new Date(), hitChunkIds: ['chunk1'] }))._id) }) }];
  }

  before(async () => {
    previous = { mcpEnabled: env.mcpEnabled, shortScriptAutomationEnabled: env.shortScriptAutomationEnabled };
    server = await startServer();
  });
  after(async () => { Object.assign(env, previous); await stopServer(server.server); });
  beforeEach(() => { resetStore(); env.mcpEnabled = true; env.shortScriptAutomationEnabled = true; });

  it('開關關閉時 /mcp 與 /mcp-tokens 回 404', async () => {
    env.mcpEnabled = false;
    const session = await loginAs(server.baseUrl, ...TEACHER);
    assert.equal((await request('/mcp-tokens', { token: session })).status, 404);
    assert.equal((await rpc('ffmcp_x', { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 404);
    env.mcpEnabled = true; env.shortScriptAutomationEnabled = false;
    assert.equal((await rpc('ffmcp_x', { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 404);
  });

  it('教師建立權杖後只拿到一次明文，列表不含雜湊', async () => {
    const { session, created } = await createMcpToken();
    assert.match(created.token, TOKEN_PATTERN);
    const list = await request('/mcp-tokens', { token: session });
    assert.deepEqual(Object.keys(list.body.data[0]).sort(), ['clientName', 'createdAt', 'expiresAt', 'id', 'kind', 'label', 'lastUsedAt']);
    const stored = store.users.find((user) => String(user._id) === ids.teacher).mcpTokens[0];
    assert.ok(!created.token.includes(stored.hash));
  });

  it('學生不能建立 MCP 權杖，未登入回 401', async () => {
    const session = await loginAs(server.baseUrl, ...STUDENT);
    assert.equal((await request('/mcp-tokens', { method: 'POST', token: session, body: { label: 'x' } })).status, 403);
    assert.equal((await request('/mcp-tokens', { method: 'POST', body: { label: 'x' } })).status, 401);
  });

  it('最多保留 5 把權杖', async () => {
    const session = await loginAs(server.baseUrl, ...TEACHER);
    for (let i = 0; i < 5; i += 1) assert.equal((await request('/mcp-tokens', { method: 'POST', token: session, body: { label: `t${i}` } })).status, 201);
    const sixth = await request('/mcp-tokens', { method: 'POST', token: session, body: { label: 't5' } });
    assert.equal(sixth.status, 409);
    assert.equal(sixth.body.error.code, 'MCP_TOKEN_LIMIT_EXCEEDED');
  });

  it('沒有權杖、權杖錯誤或一般 session 都不能呼叫 /mcp', async () => {
    const missing = await rpc(undefined, { jsonrpc: '2.0', id: 1, method: 'ping' });
    assert.equal(missing.status, 401);
    assert.match(missing.response.headers.get('www-authenticate'), /^Bearer resource_metadata=/);
    const { session, created } = await createMcpToken();
    const tampered = `${created.token.slice(0, -1)}${created.token.endsWith('A') ? 'B' : 'A'}`;
    assert.equal((await rpc(tampered, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
    assert.equal((await rpc(session, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
  });

  it('瀏覽器帶 Origin 的請求回 403，Claude 的來源可以', async () => {
    const { created } = await createMcpToken();
    assert.equal((await rpc(created.token, { jsonrpc: '2.0', id: 1, method: 'ping' }, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await rpc(created.token, { jsonrpc: '2.0', id: 1, method: 'ping' }, { Origin: 'https://claude.ai' })).status, 200);
  });

  it('initialize 回應伺服器資訊，通知回 202', async () => {
    const { created } = await createMcpToken();
    const init = await rpc(created.token, { jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
    assert.equal(init.body.result.protocolVersion, '2025-06-18');
    assert.equal(init.body.result.serverInfo.name, 'focusflow');
    assert.equal((await rpc(created.token, { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  });

  it('記下連上的 agent，短影片頁據此決定要開哪個 AI', async () => {
    const { session, created } = await createMcpToken();
    await rpc(created.token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'claude-code' } } });
    const list = await request('/mcp-tokens', { token: session });
    assert.equal(list.body.data[0].clientName, 'claude-code');
    assert.ok(list.body.data[0].lastUsedAt);
  });

  it('tools/list 不含成品審核、上架、刪除或會呼叫伺服器模型的工具', async () => {
    const { created } = await createMcpToken();
    const names = (await rpc(created.token, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).body.result.tools.map((tool) => tool.name);
    assert.ok(names.includes('submit_recut_plan'));
    assert.ok(!names.some((name) => /publish|delete|approve_asset|consent|start_recut_generation|edit_recut_selection/.test(name)));
  });

  it('list_courses 只列出教師自己授課的課', async () => {
    const { created } = await createMcpToken();
    const result = await rpc(created.token, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_courses', arguments: {} } });
    const courseIds = result.body.result.structuredContent.courses.map((course) => course.id);
    const own = store.courses.filter((course) => String(course.teacherId) === ids.teacher).map((course) => String(course._id));
    assert.ok(own.length > 0);
    assert.deepEqual(courseIds.sort(), own.sort());
  });

  it('別人的課回傳工具錯誤，不是 HTTP 錯誤', async () => {
    const { created } = await createMcpToken();
    const result = await rpc(created.token, { jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'list_short_scripts', arguments: { courseId: ids.foreignDraftCourse } } });
    assert.equal(result.status, 200);
    assert.equal(result.body.result.isError, true);
    assert.match(result.body.result.content[0].text, /^COURSE_/);
  });

  it('撤銷或 tokenVersion 遞增後權杖立即失效', async () => {
    const first = await createMcpToken();
    assert.equal((await request(`/mcp-tokens/${first.created.id}`, { method: 'DELETE', token: first.session })).status, 204);
    assert.equal((await rpc(first.created.token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
    const second = await createMcpToken();
    const teacher = store.users.find((user) => String(user._id) === ids.teacher);
    teacher.tokenVersion = (teacher.tokenVersion || 0) + 1;
    assert.equal((await rpc(second.created.token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
  });

  it('agent 準備來源、檢查並送出自己的剪輯計畫，最後送出渲染，全程不呼叫模型', async () => {
    const f = fixture(); const script = seedScript(); let modelCalls = 0;
    const app = configureRecutApplication({ runtimeAdapters: { renderer: require('../../short_render/src/plan'),
      decide: async () => { modelCalls += 1; throw new Error('不應呼叫模型'); }, getSetting: () => 3, sourceSteps: sourceSteps(f) } });
    try {
      const { created } = await createMcpToken();
      const tool = async (name, args) => {
        const result = await rpc(created.token, { jsonrpc: '2.0', id: name, method: 'tools/call', params: { name, arguments: args } });
        assert.equal(result.body.result.isError, false, `${name}: ${result.body.result.content[0].text}`);
        return result.body.result.structuredContent;
      };
      const scriptId = String(script._id);
      await tool('prepare_recut_source', { scriptId });
      await recutQueue.idle();
      assert.equal((await tool('get_recut_status', { scriptId })).state, 'idle');
      const { source } = await tool('get_recut_source', { scriptId });
      assert.equal(source.sentences.length, 6);
      assert.ok((await tool('get_recut_guide', {})).cards.catalog.length > 0);
      const timing = await tool('check_recut_plan', { scriptId, sourceId: source.sourceId, selection: f.selection });
      assert.ok(timing.playbackSeconds.s1 > 0);
      const bad = structuredClone(f.cards); bad.subtitles[0].runs[0].t = 'OpenCV 是工具999';
      assert.equal((await tool('check_recut_plan', { scriptId, sourceId: source.sourceId, selection: f.selection, cards: bad })).valid, false);
      assert.equal((await tool('check_recut_plan', { scriptId, sourceId: source.sourceId, selection: f.selection, cards: f.cards })).valid, true);
      await tool('submit_recut_plan', { scriptId, sourceId: source.sourceId, selection: f.selection, cards: f.cards });
      await recutQueue.idle();
      const review = await tool('get_recut_review', { scriptId });
      assert.equal(review.state, 'script_review');
      assert.equal(store.recutVersions.at(-1).modelId, 'teacher-agent');
      assert.equal((await tool('approve_and_render', { scriptId, versionId: review.versionId, expectedRevision: review.revision })).state, 'render_queued');
      assert.equal(modelCalls, 0);
    } finally { await app.dispose(); }
  });

  it('送出未通過檢查的計畫時回工具錯誤，不排工作', async () => {
    const f = fixture(); const script = seedScript();
    const app = configureRecutApplication({ runtimeAdapters: { renderer: require('../../short_render/src/plan'), decide: async () => ({}),
      getSetting: () => 3, sourceSteps: sourceSteps(f) } });
    try {
      const { created } = await createMcpToken();
      const call = (name, args) => rpc(created.token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
      await call('prepare_recut_source', { scriptId: String(script._id) });
      await recutQueue.idle();
      const sourceId = (await call('get_recut_source', { scriptId: String(script._id) })).body.result.structuredContent.source.sourceId;
      const before = store.recutTasks.length;
      const result = await call('submit_recut_plan', { scriptId: String(script._id), sourceId, selection: { ...f.selection, ranges: [] }, cards: f.cards });
      assert.equal(result.body.result.isError, true);
      assert.match(result.body.result.content[0].text, /^RECUT_VALIDATION_FAILED/);
      assert.equal(store.recutTasks.length, before);
    } finally { await app.dispose(); }
  });

  async function seedRenderedShort() {
    const script = seedScript({ recut: { state: 'asset_review', revision: 3, currentAssetId: newObjectId(), currentAssetGenerationVersion: 1 } });
    const filePath = path.join(env.uploadDir, `test-upload-preview-${script._id}.mp4`);
    fs.writeFileSync(filePath, Buffer.alloc(4096, 7));
    store.shortAssets.push({ _id: script.recut.currentAssetId, sourceScriptId: script._id, courseId: script.courseId, filePath, generationVersion: 1 });
    return { script, filePath };
  }
  async function previewLink(token, scriptId) {
    const result = await rpc(token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_recut_preview', arguments: { scriptId } } });
    assert.equal(result.body.result.isError, false, result.body.result.content[0].text);
    return result.body.result.structuredContent;
  }

  it('初版播放連結用網站網址，30 分鐘內可播放並支援拖曳', async () => {
    const { script, filePath } = await seedRenderedShort();
    try {
      const { created } = await createMcpToken();
      const link = await previewLink(created.token, String(script._id));
      assert.ok(link.url.startsWith(`${env.csrfTrustedOrigins[0]}/api/v1/mcp-previews/`));
      assert.ok(new Date(link.expiresAt) - Date.now() <= 30 * 60 * 1000 + 1000);
      const pathname = new URL(link.url).pathname;
      const full = await fetch(`${server.baseUrl}${pathname}`);
      assert.equal(full.status, 200);
      assert.equal(full.headers.get('content-type'), 'video/mp4');
      assert.equal(full.headers.get('cache-control'), 'private, no-store');
      assert.equal((await full.arrayBuffer()).byteLength, 4096);
      const range = await fetch(`${server.baseUrl}${pathname}`, { headers: { Range: 'bytes=0-99' } });
      assert.equal(range.status, 206);
      assert.equal((await range.arrayBuffer()).byteLength, 100);
    } finally { fs.rmSync(filePath, { force: true }); }
  });

  it('播放連結被竄改、成品換新或拿來當登入憑證都無效', async () => {
    const { script, filePath } = await seedRenderedShort();
    try {
      const { created } = await createMcpToken();
      const pathname = new URL((await previewLink(created.token, String(script._id))).url).pathname;
      const token = pathname.split('/').at(-1);
      assert.equal((await fetch(`${server.baseUrl}${pathname.slice(0, -2)}${pathname.endsWith('xx') ? 'yy' : 'xx'}`)).status, 404);
      assert.equal((await request('/auth/me', { token })).status, 401);
      script.recut.currentAssetId = newObjectId();
      assert.equal((await fetch(`${server.baseUrl}${pathname}`)).status, 404);
    } finally { fs.rmSync(filePath, { force: true }); }
  });

  it('還沒有成品時回工具錯誤', async () => {
    const script = seedScript();
    const { created } = await createMcpToken();
    const result = await rpc(created.token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_recut_preview', arguments: { scriptId: String(script._id) } } });
    assert.equal(result.body.result.isError, true);
    assert.match(result.body.result.content[0].text, /^RECUT_RENDER_UNAVAILABLE/);
  });

  it('GET /mcp 回 405，不提供 SSE', async () => {
    const result = await request('/mcp');
    assert.equal(result.status, 405);
    assert.equal(result.response.headers.get('allow'), 'POST');
  });
});
