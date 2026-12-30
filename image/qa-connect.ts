// How `check` and `shots` reach their Chrome: through the server that keeps it (qa-server.ts), else its debugging port.
import type { Browser, chromium } from 'playwright';

export async function connect(
  playwright: { chromium: typeof chromium },
  port: string,
  server = '',
): Promise<{ browser: Browser; told: string }> {
  let told = '';
  if (server)
    try {
      return { browser: await playwright.chromium.connect(server, { timeout: 10_000 }), told };
    } catch (e) {
      const said = e instanceof Error ? e.message : String(e);
      const why = said.includes('version mismatch')
        ? "this Playwright's version differs from the browser server's"
        : `the browser server did not answer (${said.split('\n')[0]})`;
      told = `qa-browser: ${why}, so this run uses the debugging port`;
    }
  return { browser: await playwright.chromium.connectOverCDP(port), told };
}
