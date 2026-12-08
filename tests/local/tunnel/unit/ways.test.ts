import { describe, expect, test } from 'bun:test';
import type { NetworkInterfaceInfo } from 'node:os';
import { lanAddress, ngrokLine, TAILSCALE_LOGIN } from '../../../../apps/local/src/features/tunnel/ways.ts';

const v4 = (address: string, internal = false) => ({ family: 'IPv4', address, internal }) as NetworkInterfaceInfo;

describe('the ways to be reached', () => {
  test('ngrok: the address comes from its started-tunnel line, and a refused authtoken says so', () => {
    expect(ngrokLine('{"lvl":"info","msg":"started tunnel","url":"https://sara.ngrok-free.dev"}')).toEqual({
      address: 'https://sara.ngrok-free.dev/mcp',
    });
    expect(ngrokLine('{"lvl":"eror","msg":"session closing","err":"authentication failed: bad authtoken"}')).toEqual({
      error: 'ngrok turned the authtoken down',
    });
    expect(ngrokLine('{"lvl":"info","msg":"open config file","err":"<nil>"}')).toEqual({});
    expect(ngrokLine('not json')).toEqual({});
  });

  test('the private network address skips loopback, public and container networks', () => {
    expect(
      lanAddress({
        lo: [v4('127.0.0.1', true)],
        docker0: [v4('172.17.0.1')],
        eth0: [v4('203.0.113.5'), v4('192.168.1.20')],
      }),
    ).toBe('192.168.1.20');
    expect(lanAddress({ docker0: [v4('172.17.0.1')] })).toBe('172.17.0.1');
    expect(lanAddress({ eth0: [v4('203.0.113.5')] })).toBeUndefined();
  });

  test('Tailscale’s sign-in and Funnel approval links are found in its output', () => {
    expect(TAILSCALE_LOGIN.exec('To authenticate, visit:\thttps://login.tailscale.com/a/1a2b3c')?.[0]).toBe(
      'https://login.tailscale.com/a/1a2b3c',
    );
    expect(TAILSCALE_LOGIN.exec('Funnel is not enabled. Visit https://login.tailscale.com/f/funnel?node=n1')?.[0]).toBe(
      'https://login.tailscale.com/f/funnel?node=n1',
    );
  });
});
