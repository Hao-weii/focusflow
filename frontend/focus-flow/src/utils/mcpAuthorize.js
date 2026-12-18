import { apiFetch } from '../api.js';

// 桌面版 Claude 連接器的授權頁（短影片決策 UX-31）。未登入時先記下授權網址，登入後回到這一頁。
export const MCP_AUTHORIZE_PATH = '/oauth/authorize';
const RETURN_KEY = 'ff_mcp_authorize_return';

const storage = () => { try { return globalThis.sessionStorage; } catch { return null; } };

export function rememberAuthorizeReturn(href) { storage()?.setItem(RETURN_KEY, href); }

// 只接受同網站的授權頁網址，避免被拿來導到外站。
export function consumeAuthorizeReturn(origin = globalThis.location?.origin) {
  const value = storage()?.getItem(RETURN_KEY);
  storage()?.removeItem(RETURN_KEY);
  if (!value) return null;
  try {
    const url = new URL(value, origin);
    return url.origin === origin && url.pathname === MCP_AUTHORIZE_PATH ? url.toString() : null;
  } catch { return null; }
}

export function authorizeParams(search) {
  return Object.fromEntries(new URLSearchParams(search));
}

export async function describeAuthorization(search, fetcher = apiFetch) {
  return (await fetcher(`/oauth/authorize?${new URLSearchParams(search).toString()}`)).data;
}

export async function decideAuthorization(params, approve, fetcher = apiFetch) {
  return (await fetcher('/oauth/authorize', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ params, approve }),
  })).data.redirectUrl;
}
