import test from 'node:test';
import assert from 'node:assert/strict';

import { AGENTS, agentFromClient, agentPrompt, connectedAgent, connectionSnippets, createMcpToken, fetchMcpTokens, mcpEndpoint, revokeMcpToken } from '../src/services/mcpTokens.js';

const TOKEN = `ffmcp_${'a'.repeat(24)}_${'b'.repeat(16)}_${'c'.repeat(43)}`;

test('功能關閉（404）時回 null，讓按鈕不顯示；其他錯誤照常拋出', async () => {
  assert.equal(await fetchMcpTokens(async () => { throw Object.assign(new Error('Not found.'), { code: 'NOT_FOUND' }); }), null);
  await assert.rejects(fetchMcpTokens(async () => { throw Object.assign(new Error('x'), { code: 'FORBIDDEN' }); }), /x/);
});

test('建立只送 label，撤銷用 DELETE', async () => {
  const calls = [];
  const fetcher = async (path, options = {}) => { calls.push({ path, options }); return { data: { token: TOKEN } }; };
  assert.equal((await createMcpToken('筆電', fetcher)).token, TOKEN);
  await revokeMcpToken('0123456789abcdef', fetcher);
  assert.deepEqual(JSON.parse(calls[0].options.body), { label: '筆電' });
  assert.equal(calls[1].path, '/mcp-tokens/0123456789abcdef');
  assert.equal(calls[1].options.method, 'DELETE');
});

test('連線指令以使用者層級登錄並帶入正式站網址與權杖', () => {
  const url = mcpEndpoint('https://focusflow.ntub.edu.tw');
  assert.equal(url, 'https://focusflow.ntub.edu.tw/api/v1/mcp');
  const snippets = connectionSnippets(url, TOKEN);
  assert.match(snippets.claude, /^claude mcp add --scope user --transport http focusflow https:\/\/focusflow\.ntub\.edu\.tw\/api\/v1\/mcp /);
  assert.ok(snippets.claude.includes(`Bearer ${TOKEN}`));
  assert.ok(snippets.codex.includes('[mcp_servers.focusflow]'));
});

test('依連線紀錄判斷要開哪個 agent，取最近使用的', () => {
  assert.equal(agentFromClient('claude-code'), 'claude');
  assert.equal(agentFromClient('claude-ai'), 'claudeApp');
  assert.equal(agentFromClient('codex-mcp-client'), 'codex');
  assert.equal(agentFromClient('cursor'), null);
  assert.equal(connectedAgent([{ clientName: null }]), null);
  assert.deepEqual(connectedAgent([
    { clientName: 'codex-mcp-client', lastUsedAt: '2026-11-20T00:00:00Z' },
    { clientName: 'claude-code', lastUsedAt: '2026-11-23T00:00:00Z' },
  ]), { key: 'claude', clientName: 'claude-code' });
});

test('開啟連結只帶編碼後的提示文字', () => {
  const prompt = agentPrompt('NLP入門基礎');
  assert.ok(prompt.includes('「NLP入門基礎」'));
  assert.equal(AGENTS.claudeApp.link(prompt), `claude://claude.ai/new?q=${encodeURIComponent(prompt)}`);
  assert.equal(AGENTS.claude.link(prompt), `claude-cli://open?q=${encodeURIComponent(prompt)}`);
  assert.ok(AGENTS.codex.link(prompt).startsWith('codex://threads/new?prompt='));
  assert.ok(!AGENTS.claude.link(prompt).includes('ffmcp_'));
});
