import { describe, expect, test } from 'bun:test';
import { ConnectorLinkSchema } from './local.ts';
import { connectorLink, connectorName, installCommand, readConnectorLink } from './local-rules.ts';

const HUB = 'https://hub.example.com/agents/sara/accounts';
const TOKEN = 'ab'.repeat(32);

describe('agentlab-local’s shared words', () => {
  test('the link carries the connector in its fragment only, and reads back the same', () => {
    const c = { name: 'laptop', url: 'https://laptop.example.ts.net/mcp', token: TOKEN };
    const link = connectorLink(`${HUB}#old`, c);
    const url = new URL(link);
    expect(url.search).toBe('');
    expect(`${url.origin}${url.pathname}`).toBe(HUB);
    expect(link).not.toContain('#old');
    expect(readConnectorLink(url.hash)).toEqual(c);
    expect(ConnectorLinkSchema.parse(readConnectorLink(url.hash))).toEqual(c);
  });

  test('a fragment that is not one of its links, or names a non-web address, reads as none', () => {
    expect(readConnectorLink('')).toBeUndefined();
    expect(readConnectorLink('#tab=2')).toBeUndefined();
    expect(readConnectorLink('#connect=1&url=javascript:alert(1)&token=x')).toBeUndefined();
  });

  test('the install command has the hub link in single quotes, so no shell expands it', () => {
    expect(installCommand('linux', HUB)).toBe(
      `curl -fsSL https://raw.githubusercontent.com/Radwan-Albahrani/agentlab/main/apps/local/install.sh | AGENTLAB_HUB='${HUB}' sh`,
    );
    expect(installCommand('windows', HUB)).toBe(
      `$env:AGENTLAB_HUB='${HUB}'; irm https://raw.githubusercontent.com/Radwan-Albahrani/agentlab/main/apps/local/install.ps1 | iex`,
    );
    expect(installCommand('mac', "https://x.example.com/'; rm -rf ~")).toContain(
      "AGENTLAB_HUB='https://x.example.com/; rm -rf ~'",
    );
    expect(installCommand('mac')).not.toContain('AGENTLAB_HUB');
  });

  test('a connector name is suggested from the computer’s name', () => {
    expect(connectorName('Saras-MacBook-Pro.local')).toBe('saras-macbook-pro');
    expect(connectorName('DESKTOP_8F2K')).toBe('desktop-8f2k');
    expect(connectorName('1234')).toBe('my-computer');
    expect(connectorName('x')).toBe('my-computer');
  });
});
