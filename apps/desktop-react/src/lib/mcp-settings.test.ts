import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  loadMcpSettings,
  mcpServersConfig,
  parseAllowedHosts,
  saveMcpSettings,
} from './mcp-settings';

afterEach(() => vi.unstubAllGlobals());

describe('AI access settings', () => {
  it('are off until saved, and use the names the service reads', async () => {
    const files = new Map<string, string>();
    vi.stubGlobal('window', {
      htk: {
        storage: {
          read: async (name: string) => files.get(name) ?? null,
          write: async (name: string, text: string) => void files.set(name, text),
        },
      },
    });
    expect((await loadMcpSettings()).enabled).toBe(false);
    files.set('mcp.json', 'not json');
    expect((await loadMcpSettings()).enabled).toBe(false);
    const settings = {
      enabled: true,
      allowedHosts: ['staging.test'],
      shareTraffic: true,
      trafficHosts: ['api.test'],
    };
    expect((await loadMcpSettings()).shareTraffic).toBe(false);
    await saveMcpSettings(settings);
    expect(JSON.parse(files.get('mcp.json') ?? '')).toEqual({
      enabled: true,
      allowed_hosts: ['staging.test'],
      traffic: true,
      traffic_hosts: ['api.test'],
    });
    expect(await loadMcpSettings()).toEqual(settings);
  });

  it('accepts hosts and pasted URLs but no wildcards', () => {
    expect(
      parseAllowedHosts('Staging.test:8443\n https://api.test/v1 \n\napi.test').hosts,
    ).toEqual(['staging.test:8443', 'api.test']);
    expect(parseAllowedHosts('http://10.0.0.2:3000/x', false).hosts).toEqual(['10.0.0.2']);
    for (const bad of ['*', '*.test', '{{host}}', 'http://']) {
      expect(parseAllowedHosts(bad).problem, bad).toBeTruthy();
    }
  });

  it('escapes Windows paths in the JSON config', () => {
    const config = mcpServersConfig('C:\\HTK\\htk.exe');
    expect(JSON.parse(config).mcpServers.htk.command).toBe('C:\\HTK\\htk.exe');
  });
});
