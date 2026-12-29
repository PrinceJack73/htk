import { bridgeStorage } from './stores';

/** Read by `htk mcp` before every call (`core/crates/htk-cli/src/mcp`). */
const FILE = 'mcp.json';

export interface McpSettings {
  enabled: boolean;
  /** `host` or `host:port` an AI tool may reach, besides this computer. */
  allowedHosts: string[];
  /** Separate permission: captures can hold anything the user browsed. */
  shareTraffic: boolean;
  /** Hosts whose captured traffic may be read, besides this computer. */
  trafficHosts: string[];
}

const textList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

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
    allowedHosts: textList(raw.allowed_hosts),
    shareTraffic: raw.traffic === true,
    trafficHosts: textList(raw.traffic_hosts),
  };
}

export async function saveMcpSettings(settings: McpSettings): Promise<void> {
  const text = JSON.stringify(
    {
      enabled: settings.enabled,
      allowed_hosts: settings.allowedHosts,
      traffic: settings.shareTraffic,
      traffic_hosts: settings.trafficHosts,
    },
    null,
    2,
  );
  await bridgeStorage().write(FILE, `${text}\n`);
}

/**
 * One host per line; a pasted URL is reduced to its host. Captured traffic is
 * matched by name only, so `keepPort` is off there.
 */
export function parseAllowedHosts(
  text: string,
  keepPort = true,
): { hosts: string[]; problem: string | null } {
  const hosts = new Set<string>();
  for (const line of text.split(/[\n,]/)) {
    const entry = line.trim();
    if (!entry) continue;
    let host = '';
    try {
      host = new URL(entry.includes('://') ? entry : `http://${entry}`)[
        keepPort ? 'host' : 'hostname'
      ];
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
