import test from 'node:test';
import assert from 'node:assert/strict';

const memory = new Map();
globalThis.sessionStorage = { getItem: (k) => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, String(v)), removeItem: (k) => memory.delete(k) };
const { consumeAuthorizeReturn, rememberAuthorizeReturn, decideAuthorization, authorizeParams } = await import('../src/utils/mcpAuthorize.js');
const origin = 'https://focusflow.ntub.edu.tw';

test('登入後只回到同網站的授權頁，且只用一次', () => {
  rememberAuthorizeReturn(`${origin}/oauth/authorize?client_id=ffc_x&state=1`);
  assert.equal(consumeAuthorizeReturn(origin), `${origin}/oauth/authorize?client_id=ffc_x&state=1`);
  assert.equal(consumeAuthorizeReturn(origin), null);
});

test('外站或其他頁面的返回網址一律忽略', () => {
  rememberAuthorizeReturn('https://evil.example/oauth/authorize');
  assert.equal(consumeAuthorizeReturn(origin), null);
  rememberAuthorizeReturn(`${origin}/app/home`);
  assert.equal(consumeAuthorizeReturn(origin), null);
});

test('同意送出原本的授權參數與決定', async () => {
  let call;
  const fetcher = async (path, options) => { call = { path, body: JSON.parse(options.body) }; return { data: { redirectUrl: 'https://claude.ai/cb?code=1' } }; };
  assert.equal(await decideAuthorization(authorizeParams('?client_id=ffc_x&state=abc'), true, fetcher), 'https://claude.ai/cb?code=1');
  assert.deepEqual(call.body, { params: { client_id: 'ffc_x', state: 'abc' }, approve: true });
});
