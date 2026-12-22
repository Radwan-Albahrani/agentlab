// image/qa-browser (scripts share one Chrome, a few at a time) and image/chrome-gpu's limit on Chromes of their own.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

const IMAGE = join(import.meta.dir, '..', '..', '..', '..', 'image');

describe('the shared test browser', () => {
  const lines = (p: { stdout: Uint8Array }) => new TextDecoder().decode(p.stdout).trim().split('\n');
  // a port no other run uses, and a curl that finds Chrome up
  const browser = (home: string) => {
    writeFileSync(join(home, 'curl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    return {
      ...process.env,
      PATH: `${home}:${process.env['PATH'] ?? ''}`,
      HOME: home,
      QA_BROWSER_PORT: `test-${basename(home)}`,
      OWN_CHROME_SLOT: join(home, 'own'),
      QA_BROWSER_SLOT: join(home, 'slot'),
    };
  };
  let home = '';
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'qa-browser-'));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    for (const name of readdirSync('/tmp')) if (name.includes(`test-${basename(home)}`)) rmSync(join('/tmp', name));
  });

  test('it is started without what T3 finds the programs of an ended chat by', () => {
    expect(readFileSync(join(IMAGE, 'qa-browser'), 'utf8')).toContain(
      'env -u T3CODE_THREAD_ID -u T3CODE_CLAUDE_CLI setsid /opt/google/chrome/chrome',
    );
  });

  test('scripts take turns on its slots, with its address', () => {
    const script = `for i in 1 2 3; do ${join(IMAGE, 'qa-browser')} run sh -c 'echo "start $QA_BROWSER"; sleep 0.4; echo end' & done; wait`;
    const env = { ...browser(home), QA_BROWSER_SLOTS: '2' };
    const said = lines(Bun.spawnSync(['bash', '-c', script], { env, timeout: 20_000 }));
    const url = `start http://127.0.0.1:${env.QA_BROWSER_PORT}`;
    expect(said).toHaveLength(6);
    expect(said.slice(0, 3)).toEqual([url, url, 'end']); // the third starts once one ended
    expect(said.filter((l) => l === url)).toHaveLength(3);
  });

  test('a second Chrome on another port shares the same slots', () => {
    const env = { ...browser(home), QA_BROWSER_SLOTS: '2' };
    const run = (port: string) =>
      `QA_BROWSER_PORT=${env.QA_BROWSER_PORT}${port} ${join(IMAGE, 'qa-browser')} run sh -c 'echo start; sleep 0.6; echo end'`;
    const p = Bun.spawnSync(['bash', '-c', `${run('')} & ${run('-b')} & ${run('-c')} & wait`], {
      env,
      timeout: 20_000,
    });
    expect(lines(p).slice(0, 3)).toEqual(['start', 'start', 'end']);
    expect(p.stderr.toString()).toContain('all 2 slots are busy');
  });

  test('a script that takes too long is ended, and told about the pictures in one go', () => {
    const env = { ...browser(home), QA_BROWSER_LIMIT: '1' };
    const p = Bun.spawnSync([join(IMAGE, 'qa-browser'), 'run', 'sh', '-c', 'echo first; exec sleep 9'], {
      env,
      timeout: 20_000,
    });
    expect([p.exitCode, lines(p)]).toEqual([124, ['first']]);
    expect(p.stderr.toString()).toContain('qa-browser shots');
    const own = Bun.spawnSync([join(IMAGE, 'qa-browser'), 'run', 'sh', '-c', 'exit 3'], { env, timeout: 20_000 });
    expect(own.exitCode).toBe(3);
  });

  test('a script gets a Chrome of its own until too many run, and is told how to share', () => {
    const wrapper = join(home, 'chrome');
    const real = join(home, 'chrome-bin');
    writeFileSync(real, '#!/bin/sh\necho started\nexec sleep "${HOLD:-0}"\n', { mode: 0o755 });
    const text = readFileSync(join(IMAGE, 'chrome-gpu'), 'utf8');
    writeFileSync(wrapper, text.replace('/opt/google/chrome/chrome-bin', real).replace('{1..20}', '1'), {
      mode: 0o755,
    });
    const env = { ...browser(home), DISPLAY: '', OWN_CHROMES: '1' };
    const own = `${wrapper} --headless --remote-debugging-pipe`;
    const at = (command: string, more = {}) =>
      Bun.spawnSync(['bash', '-c', `HOLD=5 ${own} >/dev/null & sleep 0.3; ${command}; kill %1`], {
        env: { ...env, ...more },
        timeout: 20_000,
      });
    const refused = at(`${own} || echo refused`);
    expect(lines(refused)).toEqual(['refused']);
    expect(refused.stderr.toString()).toContain('qa-browser run node');
    expect(lines(at(`${wrapper} --headless=new --remote-debugging-port=9`))).toEqual(['started']); // the shared one
    expect(lines(at(own, { TEST_WORKER_INDEX: '0' }))).toEqual(['started']); // Playwright's test runner
  });

  test('a headless Chrome has a memory cap and goes first when memory runs out, the one people see does not', () => {
    const wrapper = join(home, 'chrome');
    const real = join(home, 'chrome-bin');
    writeFileSync(real, '#!/bin/bash\necho "$(ulimit -d) $(cat /proc/self/oom_score_adj)"\n', { mode: 0o755 });
    const text = readFileSync(join(IMAGE, 'chrome-gpu'), 'utf8');
    writeFileSync(wrapper, text.replace('/opt/google/chrome/chrome-bin', real), { mode: 0o755 });
    const env = { ...browser(home), DISPLAY: '' };
    const limits = (...args: string[]) => lines(Bun.spawnSync([wrapper, ...args], { env, timeout: 20_000 }))[0];
    const plain = lines(Bun.spawnSync([real], { env, timeout: 20_000 }))[0];
    expect(limits('--headless=new')).toBe('3145728 800');
    expect(limits('--headless', '--remote-debugging-pipe')).toBe('3145728 800');
    expect(limits('about:blank')).toBe(plain);
  });
});
