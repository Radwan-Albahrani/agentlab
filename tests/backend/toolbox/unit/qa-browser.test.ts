// image/qa-browser (scripts take turns on the Chromes it keeps open) and image/chrome-gpu's limit on Chromes of their own.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
      QA_BROWSER_PORT: String(port),
      OWN_CHROME_SLOT: join(home, 'own'),
      QA_BROWSER_SLOT: join(home, 'slot'),
      QA_BROWSER_MAX: '1', // no slots beyond QA_BROWSER_SLOTS, however idle the machine is
    };
  };
  let home = '';
  let port = 0;
  // shell that waits for what a test expects to happen; it gives up once the test's folder is gone
  const until = (check: string) => `until ${check} || ! test -d ${home}; do sleep 0.02; done`;
  const starts = (n: number) => until(`[ "$(grep -c start ${home}/said)" -ge ${n} ]`);
  // two scripts keep both slots until a third one has said that it waits for one
  const takeTurns = (runs: [string, string, string], env: Record<string, string | undefined>) => {
    const script = `echo "start $QA_BROWSER"; ${until(`test -e ${home}/go`)}; echo end`;
    const [first, second, third] = runs.map((run) => `${run} run sh -c '${script}' >>${home}/said`);
    const waits = until(`grep -qs "all 2 slots are busy" ${home}/third`);
    const all = `${first} 2>>${home}/errors & ${second} 2>>${home}/errors & ${starts(2)}
      ${third} 2>${home}/third & ${waits}; touch ${home}/go; wait`;
    Bun.spawnSync(['bash', '-c', all], { env, timeout: 20_000 });
    return {
      said: readFileSync(join(home, 'said'), 'utf8').trim().split('\n'),
      told: readFileSync(join(home, 'third'), 'utf8'),
    };
  };
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'qa-browser-'));
    port = 70_000 + Math.floor(Math.random() * 1e6) * 100; // no real port: curl is a stand-in, only the lock files carry it
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    for (const name of readdirSync('/tmp'))
      if (name.startsWith(`qa-browser-${port / 100}`)) rmSync(join('/tmp', name), { recursive: true });
  });

  test("a review's scripts get Chromes of their own", () => {
    const env = { ...browser(home), QA_BROWSER_PORT: undefined, PATH: `${home}:${process.env['PATH'] ?? ''}` };
    const address = (review: string) =>
      lines(Bun.spawnSync([join(IMAGE, 'qa-browser')], { env: { ...env, AGENT_REVIEW: review } }))[0];
    expect(address('1')).toBe('http://127.0.0.1:9353');
    expect(address('')).toBe('http://127.0.0.1:9333');
  });

  test('a run of checks inside a timeout is refused at once', () => {
    const file = join(home, 'checks.mjs');
    writeFileSync(file, '');
    const run = Bun.spawnSync(['timeout', '15', join(IMAGE, 'qa-browser'), 'check', file], { env: browser(home) });
    expect(run.exitCode).toBe(2);
    expect(run.stderr.toString()).toContain('Start it again without `timeout`');
  });

  test('it is started without what T3 finds the programs of an ended chat by', () => {
    const text = readFileSync(join(IMAGE, 'qa-browser'), 'utf8');
    expect(text).toContain('apart=(env -u T3CODE_THREAD_ID -u T3CODE_CLAUDE_CLI setsid)');
    expect(text.match(/"\$\{apart\[@\]\}" /g)).toHaveLength(2); // the server, and Chrome by itself
  });

  // Chrome is up once something has made `up`; node is the one that runs the tests
  const served = () => {
    mkdirSync(join(home, 'logs'));
    writeFileSync(join(home, 'node'), `#!/bin/sh\nexec ${process.execPath} "$@"\n`, { mode: 0o755 });
    const env = { ...browser(home), QA_BROWSER_LIB: IMAGE, QA_BROWSER_SERVER: 'ws://inherited' };
    writeFileSync(join(home, 'curl'), `#!/bin/sh\ntest -e ${home}/up\n`, { mode: 0o755 }); // over the one of browser()
    const say = 'echo "${QA_BROWSER_SERVER:-none} $QA_BROWSER"';
    const run = () => Bun.spawnSync([join(IMAGE, 'qa-browser'), 'run', 'sh', '-c', say], { env, timeout: 20_000 });
    return { env, run };
  };

  test('Chrome is kept by a server, whose address a script gets beside the debugging port', () => {
    const playwright = join(home, '.bun/install/global/node_modules/playwright');
    mkdirSync(playwright, { recursive: true });
    // a server that says how it was asked to start, and stays until the test's folder is gone
    writeFileSync(
      join(playwright, 'index.js'),
      `const fs = require('fs'); exports.chromium = { launchServer: async (o) => {
        fs.appendFileSync('${home}/launches', JSON.stringify(o) + '\\n'); fs.writeFileSync('${home}/up', '');
        const stay = setInterval(() => fs.existsSync('${home}') || process.exit(0), 50);
        return { wsEndpoint: () => 'ws://127.0.0.1:1/random', on: () => {} };
      } };`,
    );
    const { run } = served();
    const address = `ws://127.0.0.1:1/random http://127.0.0.1:${port}\n`;
    expect([run().stdout.toString(), run().stdout.toString()]).toEqual([address, address]);
    const launches = readFileSync(join(home, 'launches'), 'utf8').trim().split('\n');
    expect(launches).toHaveLength(1); // the next script uses the same one
    const asked = JSON.parse(launches[0] ?? '') as { executablePath: string; host: string; args: string[] };
    expect(asked).toMatchObject({ executablePath: '/opt/google/chrome/chrome', host: '127.0.0.1' });
    expect(asked.args).toContain(`--remote-debugging-port=${port}`);
    // none of Playwright's own flags: pages would see another browser than the one started by itself
    expect(asked).toMatchObject({ ignoreDefaultArgs: true });
    expect(asked.args.slice(-3)).toEqual(['--remote-debugging-pipe', expect.any(String), 'about:blank']);
  });

  test('where the server does not start, Chrome is started by itself and one line says so', () => {
    const { env } = served();
    const playwright = join(home, '.bun/install/global/node_modules/playwright');
    mkdirSync(playwright, { recursive: true });
    writeFileSync(
      join(playwright, 'index.js'),
      `exports.chromium = { launchServer: async () => { throw new Error() } };`,
    );
    const script = join(home, 'qa-browser');
    const chrome = join(home, 'chrome');
    writeFileSync(chrome, `#!/bin/sh\ntouch ${home}/up\n`, { mode: 0o755 });
    const text = readFileSync(join(IMAGE, 'qa-browser'), 'utf8');
    writeFileSync(script, text.replace('/opt/google/chrome/chrome', chrome), { mode: 0o755 });
    const p = Bun.spawnSync([script, 'run', 'sh', '-c', 'echo "${QA_BROWSER_SERVER:-none}"'], { env, timeout: 20_000 });
    expect(p.stdout.toString()).toBe('none\n');
    const said = p.stderr.toString().trim();
    expect(said).toStartWith('qa-browser: no browser server (see ~/logs/qa-browser-');
    expect(said).not.toContain('\n');
  });

  test('scripts take turns on its slots, each with the address of its slot’s own Chrome', () => {
    const run = join(IMAGE, 'qa-browser');
    const { said } = takeTurns([run, run, run], { ...browser(home), QA_BROWSER_SLOTS: '2' });
    const urls = [0, 1].map((n) => `start http://127.0.0.1:${port + n}`);
    expect(said).toHaveLength(6);
    expect(said.slice(0, 2).toSorted()).toEqual(urls);
    expect(said[2]).toBe('end'); // the third starts once one ended
    expect(urls).toContain(said.filter((l) => l !== 'end')[2] ?? '');
  });

  test('a slot’s Chrome stays open for the next script and does not keep the slot', () => {
    const env = { ...browser(home), QA_BROWSER_SLOTS: '2' };
    mkdirSync(join(home, 'logs'));
    // a Chrome that is up once it was started, and stays
    writeFileSync(join(home, 'curl'), `#!/bin/sh\ntest -e ${home}/up\n`, { mode: 0o755 });
    const stays = `while test -d ${home}; do sleep 0.05; done`; // past the three scripts, until the test is over
    writeFileSync(join(home, 'chrome'), `#!/bin/sh\necho x >>${home}/up\n${stays}\n`, { mode: 0o755 });
    const script = join(home, 'qa-browser');
    const text = readFileSync(join(IMAGE, 'qa-browser'), 'utf8');
    writeFileSync(script, text.replace('/opt/google/chrome/chrome', join(home, 'chrome')), { mode: 0o755 });
    const three = `for i in 1 2 3; do ${script} run sh -c 'echo $QA_BROWSER'; done`;
    const said = lines(Bun.spawnSync(['bash', '-c', three], { env, timeout: 7000 }));
    expect(said.slice(0, 3)).toEqual([1, 2, 3].map(() => `http://127.0.0.1:${port}`)); // the first slot is free each time
    expect(readFileSync(join(home, 'up'), 'utf8')).toBe('x\n');
  });

  test('where /proc/stat is hidden a script still gets a slot, with nothing said about it', () => {
    const env = { ...browser(home), QA_BROWSER_STAT: join(home, 'no-stat') };
    const p = Bun.spawnSync([join(IMAGE, 'qa-browser'), 'run', 'echo', 'ran'], { env, timeout: 20_000 });
    expect([p.exitCode, p.stdout.toString(), p.stderr.toString()]).toEqual([0, 'ran\n', '']);
  });

  test('a second Chrome on another port shares the same slots', () => {
    const env = { ...browser(home), QA_BROWSER_SLOTS: '2' };
    const run = (port: string) => `QA_BROWSER_PORT=${env.QA_BROWSER_PORT}${port} ${join(IMAGE, 'qa-browser')}`;
    const { said, told } = takeTurns([run(''), run('-b'), run('-c')], env);
    expect(said.slice(0, 3).map((line) => line.split(' ')[0])).toEqual(['start', 'start', 'end']);
    expect(told).toContain('all 2 slots are busy');
  });

  test('scripts get a slot in the order they came, and one stopped while it waits holds nobody up', () => {
    // each one says its number once it has a slot, and keeps it until it is told to go
    const run = (n: number, to = '') =>
      `${join(IMAGE, 'qa-browser')} run sh -c 'echo ${n}; ${until(`test -e ${home}/go-${n}`)}' >>${home}/said ${to} & p${n}=$!`;
    const said = (n: number) => until(`[ "$(cat ${home}/said 2>/dev/null | wc -l)" -ge ${n} ]`);
    // its flock sleeps in the kernel: it is in line for the queue's lock, which the kernel hands on in that order
    const inLine = (n: number) => until(`grep -qs lock "/proc/$(pgrep -P $p${n} -x flock)/wchan"`);
    const all = `trap 'kill $(jobs -p); exit 1' TERM
      ${run(1)}; ${said(1)}; ${run(2)}; ${said(2)}
      ${run(3, `2>${home}/third`)}; ${until(`grep -qs "waiting for one" ${home}/third`)}
      ${run(4)}; ${inLine(4)}; ${run(5)}; ${inLine(5)}; ${run(6)}; ${inLine(6)}
      kill $p4; wait $p4
      touch ${home}/go-1; ${said(3)}; touch ${home}/go-2; ${said(4)}; touch ${home}/go-3; ${said(5)}
      touch ${home}/go-5 ${home}/go-6; wait`;
    Bun.spawnSync(['bash', '-c', all], { env: { ...browser(home), QA_BROWSER_SLOTS: '2' }, timeout: 20_000 });
    expect(readFileSync(join(home, 'said'), 'utf8')).toBe('1\n2\n3\n5\n6\n');
  });

  test('more scripts run while processors sit idle, and none more while they are busy', async () => {
    // an awk that first writes the idle ticks of this moment, by the clock, and notes that they were read
    const awk = `#!/bin/bash
t=\${EPOCHREALTIME/[.,]/}
echo "cpu 0 0 0 $((t * RATE / 1000000)) 0" >"$QA_BROWSER_STAT"
echo >>"$QA_BROWSER_STAT.reads"
exec /usr/bin/awk "$@"
`;
    writeFileSync(join(home, 'awk'), awk, { mode: 0o755 });
    // what three scripts on two slots say while so many ticks pass idle each second
    const said = async (rate: number, looks: number) => {
      const at = join(home, String(rate));
      mkdirSync(at);
      const script = `echo start; ${until(`test -e ${at}/go`)}; echo end`;
      const run = `${join(IMAGE, 'qa-browser')} run sh -c '${script}' >>${at}/said`;
      const count = `grep -c start ${at}/said`;
      // the third one has started, or has looked at the processors so often without starting
      const decided = `[ "$(${count})" -ge 3 ] || [ "$(cat ${at}/stat.reads 2>/dev/null | wc -l)" -ge ${looks} ]`;
      const all = `${run} & ${run} & ${until(`[ "$(${count})" -ge 2 ]`)}
        rm ${at}/stat.reads; ${run} & ${until(`{ ${decided}; }`)}; touch ${at}/go; wait`;
      const p = Bun.spawn(['bash', '-c', all], {
        env: {
          ...browser(home),
          RATE: String(rate),
          QA_BROWSER_SLOT: join(at, 'slot'),
          QA_BROWSER_SLOTS: '2',
          QA_BROWSER_MAX: '3',
          QA_BROWSER_STAT: join(at, 'stat'),
        },
        stderr: 'ignore',
        timeout: 20_000,
      });
      await p.exited;
      return readFileSync(join(at, 'said'), 'utf8').trim().split('\n').slice(0, 3);
    };
    // two processors and a half idle: it starts within a few looks; a fifth of one: still not after two
    const [idle, busy] = await Promise.all([said(250, 5), said(20, 3)]);
    expect(idle).toEqual(['start', 'start', 'start']);
    expect(busy).toEqual(['start', 'start', 'end']);
  }, 20_000);

  test('a script that takes too long is ended, and told about the pictures in one go', () => {
    const env = { ...browser(home), QA_BROWSER_LIMIT: '600' };
    // the command reads the limit its timeout got, then has it run out now (timeout takes SIGALRM as its time being up)
    const command = 'echo first $(tr "\\0" "\\n" </proc/$PPID/cmdline | sed -n 5p); kill -ALRM $PPID; exec sleep 9';
    const p = Bun.spawnSync([join(IMAGE, 'qa-browser'), 'run', 'sh', '-c', command], { env, timeout: 20_000 });
    expect([p.exitCode, lines(p)]).toEqual([124, ['first 600']]);
    expect(p.stderr.toString()).toContain('qa-browser shots');
    const own = Bun.spawnSync([join(IMAGE, 'qa-browser'), 'run', 'sh', '-c', 'exit 3'], { env, timeout: 20_000 });
    expect(own.exitCode).toBe(3);
  });

  test('a script gets a Chrome of its own until too many run, and is told how to share', () => {
    const wrapper = join(home, 'chrome');
    const real = join(home, 'chrome-bin');
    // with HOLD it says that it runs, which is after it got its slot, and stays until it is stopped
    writeFileSync(real, '#!/bin/sh\necho started\ntest -z "$HOLD" || { touch "$HOLD"; exec sleep 60; }\n', {
      mode: 0o755,
    });
    const text = readFileSync(join(IMAGE, 'chrome-gpu'), 'utf8');
    writeFileSync(wrapper, text.replace('/opt/google/chrome/chrome-bin', real).replace('{1..20}', '1'), {
      mode: 0o755,
    });
    const env = { ...browser(home), DISPLAY: '', OWN_CHROMES: '1' };
    const own = `${wrapper} --headless --remote-debugging-pipe`;
    const held = join(home, 'held');
    const holder = `rm -f ${held}; HOLD=${held} ${own} >/dev/null 2>&1 & ${until(`test -e ${held}`)}`;
    const at = (command: string, more = {}) =>
      // waited for once stopped, so its slot is free again for the next one
      Bun.spawnSync(['bash', '-c', `${holder}; ${command}; kill %1; wait`], {
        env: { ...env, ...more },
        timeout: 20_000,
      });
    const refused = at(`${own} || echo refused`);
    expect(lines(refused)).toEqual(['refused']);
    expect(refused.stderr.toString()).toContain('qa-browser run node');
    expect(lines(at(`${wrapper} --headless=new --remote-debugging-port=9`))).toEqual(['started']); // the shared one
    expect(lines(at(`${own} --remote-debugging-port=9`))).toEqual(['started']); // and kept by a server
    expect(lines(at(own, { TEST_WORKER_INDEX: '0' }))).toEqual(['started']); // Playwright's test runner
  });

  test('Chrome is a job: it runs at nice 19 whoever starts it', () => {
    const wrapper = join(home, 'chrome');
    const real = join(home, 'chrome-bin');
    writeFileSync(real, '#!/bin/sh\nnice\n', { mode: 0o755 });
    const text = readFileSync(join(IMAGE, 'chrome-gpu'), 'utf8');
    writeFileSync(wrapper, text.replace('/opt/google/chrome/chrome-bin', real), { mode: 0o755 });
    const env = { ...browser(home), DISPLAY: '' };
    expect(lines(Bun.spawnSync([wrapper, 'about:blank'], { env, timeout: 20_000 }))).toEqual(['19']);
  });

  test("the slots follow the CPUs the container is capped at, not the host's", () => {
    writeFileSync(join(home, 'nproc'), '#!/bin/sh\necho 16\n', { mode: 0o755 });
    const slots = (cap: string, held: number) => {
      writeFileSync(join(home, 'cpu.max'), `${cap}\n`);
      const env: Record<string, string | undefined> = { ...browser(home), QA_BROWSER_CPU_MAX: join(home, 'cpu.max') };
      delete env['QA_BROWSER_MAX'];
      env['QA_BROWSER_STAT'] = '/dev/null'; // no idle processors to open more slots with
      const hold = Array.from({ length: held }, (_, i) => `exec {fd}>"${env['QA_BROWSER_SLOT']}-${i + 1}"; flock $fd`);
      const p = Bun.spawnSync(['bash', '-c', `${hold.join('; ')}; timeout 1 ${join(IMAGE, 'qa-browser')} run true`], {
        env,
        timeout: 20_000,
      });
      return /all (\d+) slots are busy/.exec(p.stderr.toString())?.[1];
    };
    expect(slots('600000 100000', 3)).toBe('3');
    expect(slots('max 100000', 8)).toBe('8');
    expect(slots('50000 100000', 2)).toBe('2'); // never under two
  });

  test('a headless launch runs on the Headless Shell when it is there, unless it needs an extension', () => {
    const wrapper = join(home, 'chrome');
    const [real, shell] = [join(home, 'chrome-bin'), join(home, 'shell')];
    for (const [file, says] of [
      [real, 'chrome'],
      [shell, 'shell'],
    ] as const)
      writeFileSync(file, `#!/bin/bash\necho ${says}\n`, { mode: 0o755 });
    const text = readFileSync(join(IMAGE, 'chrome-gpu'), 'utf8');
    writeFileSync(wrapper, text.replace('/opt/google/chrome/chrome-bin', real), { mode: 0o755 });
    const ran = (program: string, ...args: string[]) =>
      lines(
        Bun.spawnSync([wrapper, ...args], {
          env: { ...browser(home), DISPLAY: '', CHROME_HEADLESS_SHELL: program },
          timeout: 20_000,
        }),
      )[0];
    expect(ran(shell, '--headless=new')).toBe('shell');
    expect(ran(shell, 'about:blank')).toBe('chrome');
    expect(ran(shell, '--headless=new', '--load-extension=/x')).toBe('chrome');
    expect(ran(join(home, 'none'), '--headless=new')).toBe('chrome');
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
