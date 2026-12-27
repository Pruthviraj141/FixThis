export const agents = ['Codex', 'Claude Code', 'Cursor', 'OpenCode', 'OpenCode v1'] as const;
export type Agent = typeof agents[number];

export function configuration(agent: Agent, url: string, token: string, environment: boolean) {
  const codex = `[mcp_servers.fixthis]\nurl = ${JSON.stringify(url)}\n`;
  switch (agent) {
    case 'Codex': return codex + (environment ? 'bearer_token_env_var = "FIXTHIS_MCP_TOKEN"'
      : `http_headers = { Authorization = "Bearer ${token}" }`);
    case 'Claude Code': return `claude mcp add --transport http --scope user fixthis ${url} --header "Authorization: Bearer $FIXTHIS_MCP_TOKEN"`;
    case 'Cursor': return JSON.stringify({ mcpServers: { fixthis: { url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2);
    default: {
      const fixthis = { type: 'remote', url, oauth: false, headers: { Authorization: 'Bearer {env:FIXTHIS_MCP_TOKEN}' } };
      return JSON.stringify({ mcp: agent === 'OpenCode' ? { servers: { fixthis } } : { fixthis } }, null, 2);
    }
  }
}
