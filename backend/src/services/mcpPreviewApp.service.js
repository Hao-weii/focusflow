'use strict';
const env = require('../config/env');

// 對話內的初版播放器（MCP Apps，短影片決策 UX-31）。支援的 agent（Claude 網頁／桌面版）會把
// get_recut_preview 的結果交給這個 ui:// 頁面，在對話裡直接播放；不支援的 agent 照常看到文字連結。
// 規格：modelcontextprotocol/ext-apps 2026-01-26（ui/initialize 帶 appInfo、appCapabilities、protocolVersion）。
const PREVIEW_APP_URI = 'ui://focusflow/recut-preview';
const MIME_TYPE = 'text/html;profile=mcp-app';
const APP_PROTOCOL_VERSION = '2026-01-26';

const HTML = `<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>初版預覽</title>
<style>
  :root { color-scheme: light dark; --bg: var(--color-background-primary, Canvas); --fg: var(--color-text-primary, CanvasText);
    --muted: var(--color-text-secondary, GrayText); font-family: var(--font-sans, system-ui, sans-serif); }
  html, body { margin: 0; background: var(--bg); color: var(--fg); }
  main { display: grid; gap: 10px; justify-items: center; padding: 12px; }
  video { width: min(100%, 360px); aspect-ratio: 9 / 16; background: #000; border-radius: 10px; }
  p { margin: 0; font-size: 13px; color: var(--muted); text-align: center; }
  button { font: inherit; font-size: 13px; padding: 6px 14px; border-radius: 999px; border: 1px solid currentColor; background: none; color: var(--fg); cursor: pointer; }
  [hidden] { display: none !important; }
</style>
</head>
<body>
<main>
  <video id="player" controls playsinline preload="metadata" hidden></video>
  <p id="status">等待初版連結…</p>
  <button id="open" type="button" hidden>在瀏覽器開啟</button>
</main>
<script>
(() => {
  let nextId = 1; const pending = new Map(); let url = '';
  const player = document.getElementById('player'); const status = document.getElementById('status'); const open = document.getElementById('open');
  const send = (message) => window.parent.postMessage({ jsonrpc: '2.0', ...message }, '*');
  const request = (method, params) => new Promise((resolve, reject) => { const id = nextId++; pending.set(id, { resolve, reject }); send({ id, method, params }); });
  const reportSize = () => send({ method: 'ui/notifications/size-changed', params: { width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight } });
  function show(result) {
    const data = result && result.structuredContent;
    if (!data || typeof data.url !== 'string' || !/^https?:\\/\\//.test(data.url)) { status.textContent = (result && result.isError) ? '還沒有可播放的初版。' : '沒有收到播放連結。'; reportSize(); return; }
    url = data.url; player.src = url; player.hidden = false; open.hidden = false;
    const expires = data.expiresAt ? new Date(data.expiresAt) : null;
    status.textContent = '這是初版，確定沒問題再到 FocusFlow 網站上架。' + (expires ? '連結 ' + expires.toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false }) + ' 前有效。' : '');
    reportSize();
  }
  player.addEventListener('loadedmetadata', reportSize);
  player.addEventListener('error', () => { status.textContent = '影片無法播放，連結可能已過期；請 agent 重新產生。'; reportSize(); });
  open.addEventListener('click', () => { if (url) request('ui/open-link', { url }).catch(() => {}); });
  window.addEventListener('message', (event) => {
    const message = event.data;
    if (!message || message.jsonrpc !== '2.0') return;
    if (message.id !== undefined && pending.has(message.id) && !message.method) {
      const { resolve, reject } = pending.get(message.id); pending.delete(message.id);
      if (message.error) reject(message.error); else resolve(message.result);
      return;
    }
    if (message.method === 'ui/notifications/tool-result') show(message.params);
  });
  request('ui/initialize', { appInfo: { name: 'focusflow-recut-preview', version: '1.0.0' }, appCapabilities: {}, protocolVersion: '${APP_PROTOCOL_VERSION}' })
    .then(() => { send({ method: 'ui/notifications/initialized', params: {} }); reportSize(); })
    .catch(() => { status.textContent = '這個 agent 無法顯示播放器，請改用文字中的連結。'; });
})();
</script>
</body>
</html>`;

function previewAppResource() {
  return { uri: PREVIEW_APP_URI, name: 'recut_preview_player', title: '初版預覽', description: '在對話中播放原片剪輯短片的初版', mimeType: MIME_TYPE };
}
// 影片來自 FocusFlow 網站，只開放這個來源的媒體；不允許其他連線或內嵌頁面。
function readPreviewApp(origin) {
  const site = env.csrfTrustedOrigins[0] || origin;
  return { contents: [{ uri: PREVIEW_APP_URI, mimeType: MIME_TYPE, text: HTML,
    _meta: { ui: { csp: { resourceDomains: [site] }, prefersBorder: false } } }] };
}

module.exports = { PREVIEW_APP_URI, MIME_TYPE, previewAppResource, readPreviewApp };
