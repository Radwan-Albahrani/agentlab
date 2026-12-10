// codebase-memory-mcp and the code index in every place a coding agent runs: the agent image, each agent's container and
// the host agent, as agentctl update's line, its next steps and doctor's checks show them.
import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import type { CodeIndexHealth } from '@agentlab/core/accounts';
import * as codeindex from '#agentctl/src/features/code-index/utils/codeindex.ts';
import type { Cluster } from '#agentctl/src/utils/config.ts';
import * as deploy from '#agentctl/src/features/stacks/utils/deploy.ts';
import { Checks } from '#agentctl/src/features/stacks/utils/health.ts';
import * as hostagent from '#agentctl/src/features/host-agent/utils/hostagent.ts';
import * as images from '#agentctl/src/features/stacks/utils/images.ts';
import * as pins from '#agentctl/src/features/stacks/utils/pins.ts';
import { Steps } from '#agentctl/src/utils/steps.ts';
import * as update from '#agentctl/src/features/updates/command.ts';
import * as util from '#agentctl/src/utils/util.ts';
import { ONE, quiet, resolve } from '#tests/agentctl/support/helpers.ts';

afterEach(() => {
  mock.restore();
  quiet();
});

const HUB = 'https://hub.example.com';
const PIN = '0.12.1';

function health(over: Partial<CodeIndexHealth> = {}): CodeIndexHealth {
  return {
    on: true,
    version: PIN,
    projects: 3,
    indexed: 3,
    building: 0,
    queued: 0,
    notIndexed: 0,
    paused: null,
    attention: null,
    ...over,
  };
}

function seen(over: Partial<codeindex.Seen> = {}): codeindex.Seen {
  return {
    id: 'code-index-sara',
    name: 'sara',
    version: `codebase-memory-mcp ${PIN}`,
    projects: true,
    index: health(),
    fixBinary: 'agentctl update --resume',
    ...over,
  };
}

describe('The version a place runs', () => {
  test('its --version output names the pin exactly', () => {
    expect(pins.names('codebase-memory-mcp 0.12.1', '0.12.1')).toBe(true);
    expect(pins.names('v0.12.1\n', '0.12.1')).toBe(true);
    expect(pins.names('codebase-memory-mcp 0.12.1.', '0.12.1')).toBe(true);
    expect(pins.names('codebase-memory-mcp 0.12.11', '0.12.1')).toBe(false);
    expect(pins.names('codebase-memory-mcp 10.12.1', '0.12.1')).toBe(false);
    expect(pins.names('codebase-memory-mcp 0.12.1.1', '0.12.1')).toBe(false);
    expect(pins.names('codebase-memory-mcp 0.1210', '0.12.1')).toBe(false);
    expect(pins.names(null, '0.12.1')).toBe(false);
  });

  test("the pin is its version without the archive's checksum", () => {
    expect(pins.codeIndexVersion(pins.versions().builds)).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe('Judging a place', () => {
  test('indexed, or still building right after a deploy, is fine; turned off is off', () => {
    expect(codeindex.judge(seen(), PIN, HUB).verdict).toBe('ok');
    expect(codeindex.judge(seen({ index: health({ indexed: 1, building: 1, queued: 1 }) }), PIN, HUB).verdict).toBe(
      'ok',
    );
    expect(codeindex.judge(seen({ index: health({ on: false }) }), PIN, HUB).verdict).toBe('off');
  });

  test('a missing or wrong program, or a paused index, fails with its fix', () => {
    const missing = codeindex.judge(seen({ version: null, lag: 'it runs an older agent image' }), PIN, HUB);
    expect([missing.verdict, missing.problem, missing.fix]).toEqual([
      'bad',
      `no working codebase-memory-mcp ${PIN} (it runs an older agent image)`,
      'agentctl update --resume',
    ]);
    const wrong = codeindex.judge(seen({ version: 'codebase-memory-mcp 0.11.0' }), PIN, HUB);
    expect([wrong.verdict, wrong.problem]).toEqual([
      'bad',
      `runs codebase-memory-mcp 0.11.0, not codebase-memory-mcp ${PIN}`,
    ]);
    const paused = codeindex.judge(seen({ index: health({ paused: 'agent-throttle-run is missing' }) }), PIN, HUB);
    expect([paused.verdict, paused.problem]).toEqual([
      'bad',
      'its code index is paused: agent-throttle-run is missing',
    ]);
  });

  test('projects not indexed, or an Accounts app that did not say, are warnings', () => {
    const failed = codeindex.judge(seen({ index: health({ indexed: 2, notIndexed: 1 }) }), PIN, HUB);
    expect([failed.verdict, failed.problem, failed.fix]).toEqual([
      'warn',
      '1 project not indexed (its build failed or ran out of memory)',
      HUB,
    ]);
    const two = health({ notIndexed: 2, attention: { title: '2 projects not indexed', detail: '' } });
    expect(codeindex.judge(seen({ index: two }), PIN, HUB).problem).toBe(
      '2 projects not indexed (its build failed or ran out of memory)',
    );
    expect(codeindex.judge(seen({ index: undefined }), PIN, HUB).verdict).toBe('warn');
    expect(codeindex.judge(seen({ index: null }), PIN, HUB).problem).toContain('does not report');
    expect(codeindex.judge(seen({ version: null, down: 'its container is not running' }), PIN, HUB).verdict).toBe(
      'warn',
    );
  });

  test('the image has no projects: its program is all there is to it', () => {
    const image = {
      id: 'code-index-image',
      name: 'agent image',
      projects: false,
      fixBinary: 'agentctl images build agent',
    };
    expect(codeindex.judge({ ...image, version: PIN }, PIN, HUB).verdict).toBe('ok');
    expect(codeindex.judge({ ...image, version: null }, PIN, HUB).fix).toBe('agentctl images build agent');
  });

  test('a summary without the report is an Accounts app from before it; no summary is no answer', () => {
    expect(codeindex.indexOf({ agent: 'sara', codeIndex: health() })).toEqual(health());
    expect(codeindex.indexOf({ agent: 'sara' })).toBeNull();
    expect(codeindex.indexOf(null)).toBeUndefined();
  });
});

describe('The update line', () => {
  test('every place fine: how many run the pin, and the projects', () => {
    const r = codeindex.report([
      codeindex.judge({ id: 'i', name: 'agent image', projects: false, version: PIN, fixBinary: '' }, PIN, HUB),
      codeindex.judge(seen({ index: health({ projects: 4, indexed: 4 }) }), PIN, HUB),
      codeindex.judge(seen({ name: 'host agent', index: health({ projects: 4, indexed: 3, queued: 1 }) }), PIN, HUB),
    ]);
    expect(r).toEqual({ tone: 'ok', result: '3/3 environments · 7 projects indexed, 1 building', notes: [], next: [] });
  });

  test('a warning or a failure names the place, and what fixes it goes to the next steps', () => {
    const r = codeindex.report([
      codeindex.judge(seen({ version: 'codebase-memory-mcp 0.11.0', lag: 'it runs an older agent image' }), PIN, HUB),
      codeindex.judge(seen({ name: 'host agent', index: health({ indexed: 2, notIndexed: 1 }) }), PIN, HUB),
      codeindex.judge(seen({ name: 'omar', index: health({ on: false }) }), PIN, HUB),
    ]);
    expect(r.tone).toBe('bad');
    expect(r.result).toBe('2/3 environments · 5 projects indexed, 1 not indexed, 1 off');
    expect(r.notes).toEqual([
      `sara: runs codebase-memory-mcp 0.11.0, not codebase-memory-mcp ${PIN} (it runs an older agent image)`,
      'host agent: 1 project not indexed (its build failed or ran out of memory)',
    ]);
    expect(r.next.map((n) => n.run)).toEqual(['agentctl update --resume', HUB]);
  });

  test('update prints it as one step line: failed in red, a warning in amber', async () => {
    const cfg = resolve(ONE);
    const out: string[] = [];
    util.OUT.json = false;
    const steps = new Steps(true, { tty: false, write: (t) => out.push(t) });
    const places = [codeindex.judge(seen({ version: null }), PIN, HUB)];
    spyOn(codeindex, 'survey').mockResolvedValue(places);
    const r = await update.codeIndex(cfg, steps);
    steps.done('');
    // the step's time ends its line
    expect(out.join('')).toMatch(
      /✗ code index {11}0\/1 environments · 3 projects indexed · \d+(\.\d+)?m?s\n {2}! sara: no working/,
    );
    expect(update.nextSteps(cfg, { result: 'ok', ...(r ? { code_index: r } : {}) })).toContainEqual({
      what: `code index, sara: no working codebase-memory-mcp ${PIN}`,
      run: 'agentctl update --resume',
    });
    out.length = 0;
    const steps2 = new Steps(true, { tty: false, write: (t) => out.push(t) });
    spyOn(codeindex, 'survey').mockResolvedValue([
      codeindex.judge(seen({ index: health({ indexed: 2, notIndexed: 1 }) }), PIN, HUB),
    ]);
    await update.codeIndex(cfg, steps2);
    steps2.done('');
    expect(out[0]).toStartWith('! code index           1/1 environments · 2 projects indexed, 1 not indexed');
  });
});

describe('Finding each place', () => {
  // the host agent on, two agents (sara on our image, omar on one of its own), Docker and the Accounts apps faked
  function faked(): { cfg: Cluster; asked: string[] } {
    const base = resolve(ONE, { host_agent__enabled: true, host_agent__port: 7181 });
    const cfg: Cluster = {
      ...base,
      agents: base.agents.map((a) => (a.id === 'omar' ? { ...a, image: 'example/agent:1' } : a)),
    };
    const asked: string[] = [];
    const pin = pins.codeIndexVersion(pins.builds(cfg));
    spyOn(deploy, 'containers').mockImplementation((_c, stack) => [`${stack}-c1`]);
    spyOn(deploy, 'imageLag').mockReturnValue('runs an older agentlab/agent:latest');
    spyOn(codeindex.probe, 'image').mockResolvedValue(`codebase-memory-mcp ${pin}`);
    spyOn(codeindex.probe, 'container').mockImplementation((id) =>
      Promise.resolve(id.includes('sara') ? 'codebase-memory-mcp 0.1.0' : null),
    );
    spyOn(codeindex.probe, 'host').mockReturnValue(`codebase-memory-mcp ${pin}`);
    spyOn(codeindex.probe, 'hostCache').mockReturnValue('');
    spyOn(codeindex.probe, 'key').mockImplementation((_c, id) => `key-${id}`);
    spyOn(codeindex.probe, 'containerSummary').mockImplementation((id, key) => {
      asked.push(`${id} ${key}`);
      return Promise.resolve({ codeIndex: health() });
    });
    spyOn(codeindex.probe, 'hostSummary').mockImplementation((_cfg, key) => {
      asked.push(`host ${key}`);
      return Promise.resolve(
        asked.filter((a) => a.startsWith('host')).length < 2 ? null : { codeIndex: health({ building: 1 }) },
      );
    });
    return { cfg, asked };
  }

  test('the image, every agent and the host agent, each with its own key, asked again while one does not answer', async () => {
    const { cfg, asked } = faked();
    const slept: number[] = [];
    const places = await codeindex.survey(cfg, {
      tries: 3,
      sleep: (s) => {
        slept.push(s);
        return Promise.resolve();
      },
    });
    expect(places.map((p) => [p.id, p.verdict])).toEqual([
      ['code-index-image', 'ok'],
      ['code-index-sara', 'bad'],
      ['code-index-omar', 'bad'],
      ['host-agent-code-index', 'ok'],
    ]);
    const pin = pins.codeIndexVersion(pins.builds(cfg));
    expect(places[1]?.problem).toBe(
      `runs codebase-memory-mcp 0.1.0, not codebase-memory-mcp ${pin} (it runs an older agent image)`,
    );
    expect(places[1]?.fix).toBe('agentctl update --resume'); // apply recreates it on the current image, even mid-turn
    expect(places[2]?.fix).toBe(`put codebase-memory-mcp ${pin} in its image example/agent:1`);
    // asked side by side, so in no fixed order
    expect(asked.toSorted()).toEqual([
      'agentlab-agent-omar-c1 key-omar',
      'agentlab-agent-sara-c1 key-sara',
      'host key-host',
      'host key-host',
    ]);
    expect(slept).toEqual([codeindex.RETRY_S]);
  });

  test('the image and every agent are asked at once, not one after the other', async () => {
    const { cfg } = faked();
    const pin = pins.codeIndexVersion(pins.builds(cfg));
    // each answers only once all three have been asked: one at a time, none would
    let asked = 0;
    const all = Promise.withResolvers<undefined>();
    const answer = async (version: string): Promise<string> => {
      if (++asked === 3) all.resolve(undefined);
      await all.promise;
      return version;
    };
    spyOn(codeindex.probe, 'image').mockImplementation(() => answer(`codebase-memory-mcp ${pin}`));
    spyOn(codeindex.probe, 'container').mockImplementation(() => answer(`codebase-memory-mcp ${pin}`));
    const sleep = (): Promise<void> => Promise.resolve();
    const got = await Promise.race([codeindex.survey(cfg, { tries: 3, sleep }), Bun.sleep(3000).then(() => 'serial')]);
    expect(got).not.toBe('serial');
    expect((got as codeindex.Place[]).map((p) => p.id)).toEqual([
      'code-index-image',
      'code-index-sara',
      'code-index-omar',
      'host-agent-code-index',
    ]);
  });

  test("doctor says why the host agent's code index fails when codebase-memory-mcp refuses its cache", async () => {
    const { cfg } = faked();
    spyOn(util, 'isRoot').mockReturnValue(true);
    const why =
      'codebase-memory-mcp refuses its cache /srv/x/.cache/codebase-memory-mcp (could not load saved runtime settings): ' +
      '/srv/x is owned by uid 1000, and it takes only folders root owns';
    const asked: string[] = [];
    spyOn(codeindex.probe, 'hostCache').mockImplementation((_cfg, bin) => {
      asked.push(bin);
      return why;
    });
    const c = new Checks();
    await codeindex.checks(cfg, c, false);
    expect(asked).toEqual([hostagent.codeIndexLink(cfg)]);
    expect(c.items.find((x) => x.id === 'host-agent-code-index')).toMatchObject({
      ok: false,
      severity: 'error',
      message: `code index: host agent: ${why}`,
      fix: 'agentctl host-agent setup',
    });
  });

  test('the host agent asks codebase-memory-mcp for a setting in its own cache, with the HOME its indexer has', () => {
    const cfg = resolve(ONE, { host_agent__enabled: true, host_agent__port: 7181 });
    const cache = '/var/cache/agentlab/host-agent/codebase-memory-mcp';
    expect(hostagent.host.codeIndexCache).toBe(cache);
    const calls: [string[], string | undefined, string | undefined][] = [];
    spyOn(util, 'exists').mockReturnValue(true);
    spyOn(util, 'run').mockImplementation((cmd, opts) => {
      calls.push([cmd, opts?.env?.['CBM_CACHE_DIR'], opts?.env?.['HOME']]);
      return [1, 'codebase-memory-mcp: could not load saved runtime settings\n'];
    });
    const saved = process.env['HOME'];
    delete process.env['HOME']; // as under agentctl's own service, which has none
    try {
      expect(codeindex.probe.hostCache(cfg, '/srv/agentlab/hostagent/bin/codebase-memory-mcp')).toStartWith(
        `codebase-memory-mcp refuses its cache ${cache} (codebase-memory-mcp: could not load saved runtime settings)`,
      );
    } finally {
      if (saved !== undefined) process.env['HOME'] = saved;
    }
    expect(calls).toEqual([
      [['/srv/agentlab/hostagent/bin/codebase-memory-mcp', 'config', 'get', 'auto_index'], cache, cfg.host_agent.home],
    ]);
    expect(hostagent.environment(cfg)['HOME']).toBe(cfg.host_agent.home); // what its Accounts app runs it with
  });

  test('without Docker only the host agent is checked', async () => {
    const { cfg } = faked();
    const places = await codeindex.survey(cfg, { docker: false, tries: 2, sleep: () => Promise.resolve() });
    expect(places.map((p) => p.name)).toEqual(['host agent']);
  });

  test('doctor: a check per place, each with its fix; without root it says so', async () => {
    const { cfg } = faked();
    spyOn(util, 'isRoot').mockReturnValue(true);
    const c = new Checks();
    await codeindex.checks(cfg, c, true);
    const by = new Map(c.items.map((x) => [x.id, x]));
    const pin = pins.codeIndexVersion(pins.builds(cfg));
    expect(by.get('code-index-image')).toMatchObject({
      ok: true,
      message: `code index: agent image runs codebase-memory-mcp ${pin}`,
    });
    expect(by.get('code-index-sara')).toMatchObject({ ok: false, severity: 'error', fix: 'agentctl update --resume' });
    expect(by.get('host-agent-code-index')?.message).toBe(
      `code index: host agent: its Accounts app did not answer about its code index`,
    );
    spyOn(util, 'isRoot').mockReturnValue(false);
    const plain = new Checks();
    await codeindex.checks(cfg, plain, true);
    expect(plain.items.map((x) => [x.id, x.severity])).toEqual([['code-index', 'warning']]);
  });

  test('the Accounts key goes in on stdin, never on a command line; the host agent is asked from the hub', async () => {
    const cfg = resolve(ONE);
    const calls: [string[], string | undefined][] = [];
    spyOn(util, 'run').mockImplementation((cmd) => (cmd[1] === 'ps' ? [0, 'hub1\n'] : [1, '']));
    spyOn(util, 'runAsync').mockImplementation((cmd, opts) => {
      calls.push([cmd, opts?.input]);
      return Promise.resolve([0, JSON.stringify({ codeIndex: health() })]);
    });
    expect(codeindex.indexOf(await codeindex.probe.containerSummary('c1', 'secret'))).toEqual(health());
    expect(codeindex.indexOf(await codeindex.probe.hostSummary(cfg, 'secret'))).toEqual(health());
    for (const [cmd] of calls) expect(cmd.join(' ')).not.toContain('secret');
    expect(calls.map(([, input]) => input)).toEqual(['x-accounts-key: secret\n', 'secret']);
    expect(calls[0]?.[0].slice(0, 7)).toEqual(['docker', 'exec', '-i', '-u', 'agent', 'c1', 'curl']);
    // its firewall lets in the edge network only, so the hub's container asks it
    expect(calls[1]?.[0].slice(0, 5)).toEqual(['docker', 'exec', '-i', 'hub1', 'bun']);
    expect(calls[1]?.[0].join(' ')).toContain('http://10.207.0.1:8790/api/summary');
    expect(await codeindex.probe.hostSummary(cfg, '')).toBeNull(); // no key yet: nothing asked
    expect(images.CODE_INDEX_IN_IMAGE).toBe('/usr/local/bin/codebase-memory-mcp');
  });
});
