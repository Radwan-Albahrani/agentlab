import { describe, expect, test } from 'bun:test';
import { ConnectorLinkSchema } from '../../../../packages/core/src/local.ts';
import {
  connectorLink,
  connectorName,
  hubArgument,
  hubPage,
  installCommand,
  readConnectorLink,
} from '../../../../packages/core/src/local-rules.ts';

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

  test('the install command carries the hub as one short argument no shell expands', () => {
    const arg = hubArgument('https://hub.example.com', 'sara');
    expect(arg).toBe('hub.example.com/agents/sara');
    expect(installCommand('linux', arg)).toBe(
      'curl -fsSL https://raw.githubusercontent.com/Radwan-Albahrani/agentlab/main/apps/local/install.sh | sh -s hub.example.com/agents/sara',
    );
    expect(installCommand('windows', arg)).toBe(
      '& ([scriptblock]::Create((irm https://raw.githubusercontent.com/Radwan-Albahrani/agentlab/main/apps/local/install.ps1))) hub.example.com/agents/sara',
    );
    expect(installCommand('mac', "x.example.com/agents/a'; rm -rf ~")).toEndWith('| sh -s x.example.com/agents/arm-rf');
    expect(installCommand('mac')).toEndWith('install.sh | sh');
    expect(hubArgument('http://localhost:5173', 'a b')).toBe('http://localhost:5173/agents/a%20b');
  });

  test('the argument names the agent’s sign-ins page, and nothing else does', () => {
    expect(hubPage('hub.example.com/agents/sara')).toBe(HUB);
    expect(hubPage(`${HUB}/`)).toBe(HUB);
    expect(hubPage('http://localhost:5173/agents/a%20b')).toBe('http://localhost:5173/agents/a%20b/accounts');
    expect(hubPage('')).toBe('');
    expect(hubPage('hub.example.com')).toBe('');
    expect(hubPage('hub.example.com/somewhere/else')).toBe('');
  });

  test('a connector name is suggested from the computer’s name', () => {
    expect(connectorName('Saras-MacBook-Pro.local')).toBe('saras-macbook-pro');
    expect(connectorName('DESKTOP_8F2K')).toBe('desktop-8f2k');
    expect(connectorName('1234')).toBe('my-computer');
    expect(connectorName('x')).toBe('my-computer');
  });
});
