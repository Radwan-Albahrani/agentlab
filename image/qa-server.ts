// The small program that keeps one of qa-browser's Chromes, as a Playwright server: scripts that reach Chrome through it
// run much faster than through its debugging port, which stays open beside it. It ends when its Chrome does.
//   node qa-server.ts <folder for Chrome's files> <chrome> <flags...>    writes the server's address to <folder>.server
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, setPriority } from 'node:os';
import { join } from 'node:path';
import type { chromium } from 'playwright';

const [folder = '', executablePath = '', ...args] = process.argv.slice(2);
const require = createRequire(join(homedir(), '.bun/install/global/node_modules/'));
const playwright = require('playwright') as { chromium: typeof chromium };
try {
  setPriority(Number(process.env['AGENT_JOB_NICE'] ?? 19)); // it carries every message of the scripts: a job, as Chrome is
} catch {
  // nicer than that already
}
const server = await playwright.chromium.launchServer({
  executablePath,
  // our flags only: Playwright's own would change what pages see (a mouse that can hover, for one)
  ignoreDefaultArgs: true,
  args: [...args, '--remote-debugging-pipe', `--user-data-dir=${join(folder, 'profile')}`, 'about:blank'],
  host: '127.0.0.1',
  timeout: 15_000,
});
const address = `${folder}.server`;
server.on('close', () => {
  rmSync(address, { force: true });
  rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  process.exit(0);
});
writeFileSync(`${address}.new`, server.wsEndpoint(), { mode: 0o600 });
renameSync(`${address}.new`, address); // whole, or not there
