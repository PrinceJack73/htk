import { bridgeStorage } from './stores';

/** Read by `htk mcp` before every call (`core/crates/htk-cli/src/mcp`). */
const FILE = 'mcp.json';

export interface McpSettings {
  enabled: boolean;
  /** `host` or `host:port` an AI tool may reach, besides this computer. */
  allowedHosts: string[];
}

/** A missing or unreadable file means off, as it does for the service. */
export async function loadMcpSettings(): Promise<McpSettings> {
  let raw: Record<string, unknown> = {};
  try {
    raw = (JSON.parse((await bridgeStorage().read(FILE)) || '{}') as typeof raw) ?? {};
  } catch {
    // Treated as off.
  }
  return {
    enabled: raw.enabled === true,
    allowedHosts: Array.isArray(raw.allowed_hosts)
      ? raw.allowed_hosts.filter((host): host is string => typeof host === 'string')
      : [],
  };
}

export async function saveMcpSettings(settings: McpSettings): Promise<void> {
  const text = JSON.stringify(
    { enabled: settings.enabled, allowed_hosts: settings.allowedHosts },
    null,
    2,
  );
  await bridgeStorage().write(FILE, `${text}\n`);
}

/** One host per line; a pasted URL is reduced to its host. */
export function parseAllowedHosts(text: string): { hosts: string[]; problem: string | null } {
  const hosts = new Set<string>();
  for (const line of text.split(/[\n,]/)) {
    const entry = line.trim();
    if (!entry) continue;
    let host = '';
    try {
      host = new URL(entry.includes('://') ? entry : `http://${entry}`).host;
    } catch {
      // Reported below.
    }
    if (!host || host.includes('*') || /[{}\s]/.test(decodeURIComponent(host))) {
      return { hosts: [], problem: `"${entry}" is not a host name such as staging.example.com.` };
    }
    hosts.add(host.toLowerCase());
  }
  return { hosts: [...hosts], problem: null };
}

export function claudeCodeCommand(htkPath: string): string {
  return `claude mcp add --scope user htk -- "${htkPath}" mcp`;
}

/** The format used by Cursor, Claude Desktop and most other tools. */
export function mcpServersConfig(htkPath: string): string {
  return JSON.stringify({ mcpServers: { htk: { command: htkPath, args: ['mcp'] } } }, null, 2);
}
