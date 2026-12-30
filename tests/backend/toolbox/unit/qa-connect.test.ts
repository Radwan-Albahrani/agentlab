// image/qa-connect.ts: which way `check` and `shots` reach their Chrome.
import { describe, expect, test } from 'bun:test';
import type { Browser, chromium } from 'playwright';
import { connect } from '#image/qa-connect.ts';

const playwright = (refuses = '') => {
  const by = (way: string) => (at: string) => Promise.resolve({ way, at } as unknown as Browser);
  const server = (at: string) => (refuses ? Promise.reject(new Error(refuses)) : by('server')(at));
  return { chromium: { connect: server, connectOverCDP: by('port') } as unknown as typeof chromium };
};

describe('the way to the shared browser', () => {
  test('through its server when there is one, else the debugging port', async () => {
    expect(await connect(playwright(), 'http://cdp', 'ws://server')).toMatchObject({
      browser: { way: 'server', at: 'ws://server' },
      told: '',
    });
    expect(await connect(playwright(), 'http://cdp')).toMatchObject({ browser: { way: 'port' }, told: '' });
  });

  test("falls back to the port, in one line, when the versions differ or the server doesn't answer", async () => {
    const differ = await connect(
      playwright('WebSocket error\n║ Playwright version mismatch: ║'),
      'http://cdp',
      'ws://s',
    );
    expect(differ.browser).toMatchObject({ way: 'port' });
    expect(differ.told).toBe(
      "qa-browser: this Playwright's version differs from the browser server's, so this run uses the debugging port",
    );
    const gone = await connect(playwright('connect ECONNREFUSED\nCall log: ...'), 'http://cdp', 'ws://s');
    expect(gone.told).toBe(
      'qa-browser: the browser server did not answer (connect ECONNREFUSED), so this run uses the debugging port',
    );
  });
});
