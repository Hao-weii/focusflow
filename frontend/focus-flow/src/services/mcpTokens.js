import { API_BASE, apiFetch } from '../api.js';

// MCP 連線（短影片決策 UX-31）。手動權杖明文只在建立當下放在元件 state，不寫入瀏覽器儲存或網址。
export async function fetchMcpTokens(fetcher = apiFetch) {
  try {
    const response = await fetcher('/mcp-tokens');
    return { tokens: response.data || [], limit: response.meta?.limit ?? 5 };
  } catch (error) {
    if (error.code === 'NOT_FOUND') return null; // 功能未開啟
    throw error;
  }
}

export async function createMcpToken(label, fetcher = apiFetch) {
  return (await fetcher('/mcp-tokens', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ label }),
  })).data;
}

export async function revokeMcpToken(tokenId, fetcher = apiFetch) {
  await fetcher(`/mcp-tokens/${encodeURIComponent(tokenId)}`, { method: 'DELETE' });
}

export function mcpEndpoint(origin) {
  return `${origin}${API_BASE}/mcp`;
}

// --scope user：在任何資料夾開 Claude Code 都能用（預設的 local 只對執行指令的資料夾有效）。
export function connectionSnippets(url, token) {
  return {
    claude: `claude mcp add --scope user --transport http focusflow ${url} --header "Authorization: Bearer ${token}"`,
    codex: `# ~/.codex/config.toml\n[mcp_servers.focusflow]\nurl = "${url}"\nbearer_token_env_var = "FOCUSFLOW_MCP_TOKEN"\n\n# 終端機\nexport FOCUSFLOW_MCP_TOKEN="${token}"`,
  };
}

// 連上的 agent 依 MCP initialize 的 clientInfo.name 判斷；開啟連結只帶提示文字，不帶權杖或個資。
// claudeApp：桌面版 Claude 的一般對話，以自訂連接器 OAuth 登入，不用權杖。
export const AGENTS = {
  claudeApp: { label: 'Claude 桌面版', link: (prompt) => `claude://claude.ai/new?q=${encodeURIComponent(prompt)}`, oauth: true },
  claude: { label: 'Claude Code', link: (prompt) => `claude-cli://open?q=${encodeURIComponent(prompt)}` },
  codex: { label: 'Codex', link: (prompt) => `codex://threads/new?prompt=${encodeURIComponent(prompt)}` },
};

export function agentFromClient(clientName) {
  const name = String(clientName || '').toLowerCase();
  if (name.includes('claude-code')) return 'claude';
  if (name.includes('claude')) return 'claudeApp';
  if (name.includes('codex')) return 'codex';
  return null;
}

export function connectedAgent(tokens = []) {
  const used = tokens.filter((token) => token.clientName)
    .sort((a, b) => new Date(b.lastUsedAt || 0) - new Date(a.lastUsedAt || 0));
  if (!used.length) return null;
  return { key: agentFromClient(used[0].clientName), clientName: used[0].clientName };
}

export function agentPrompt(courseTitle) {
  const course = courseTitle ? `「${courseTitle}」` : '我的課';
  return `用 focusflow 的 MCP 工具，幫我把${course}學生最常問的題目剪成短片。先列出題目讓我挑。`;
}
