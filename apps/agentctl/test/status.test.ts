// What the TypeScript port adds to status and doctor: the dependency upgrades' line and held packages, the host
// queue's failed jobs, and the Python Docket's leftovers in agents' homes.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { JobView } from '@agentlab/core';
import { CHECKS, pinned } from '@agentlab/platform/releases/held';
import type { Cluster } from '../src/config.ts';
import * as convert from '../src/convert.ts';
import * as deps from '../src/deps.ts';
import * as doctor from '../src/doctor.ts';
import { Checks } from '../src/health.ts';
import * as queues from '../src/queues.ts';
import * as status from '../src/status.ts';
import * as util from '../src/util.ts';
import { OUT } from '../src/util.ts';
import { quiet, resolve, tempDir } from './helpers.ts';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 3, 12);

let tmp: string;
let done: () => void;
let cfg: Cluster;

beforeEach(() => {
  [tmp, done] = tempDir();
  cfg = resolve(undefined, { cluster__data: tmp });
  for (const a of cfg.agents) a.path = `${tmp}/agents/${a.id}`;
  quiet();
});

afterEach(() => {
  mock.restore();
  done();
  quiet();
});

function writeDeps(statusJson: unknown, held: unknown): void {
  mkdirSync(deps.dir(cfg), { recursive: true });
  if (statusJson !== undefined) writeFileSync(`${deps.dir(cfg)}/status.json`, JSON.stringify(statusJson));
  if (held !== undefined) writeFileSync(`${deps.dir(cfg)}/held.json`, JSON.stringify(held));
}

function job(title: string, state: JobView['state'], failedReason: string | null = null): JobView {
  return {
    queue: 'host',
    id: title,
    name: title,
    title,
    state,
    attempt: 1,
    attempts: 3,
    nextTryAt: null,
    failedReason,
    progress: null,
    createdAt: NOW,
    finishedAt: null,
  };
}

describe('Headline', () => {
  test('a published hub on the short tailnet name, the full one beside it; HTTPS stays on its own name', () => {
    expect(status.headline(cfg)).toBe('test  https://agents.example.com  hub https://agents-hub.example.com');
    const one = { ...cfg, domain: 'box.tail1234.ts.net', short_host: 'box', hub: { ...cfg.hub, publish: 7190 } };
    expect(status.headline(one)).toBe('test  hub http://box:7190  (full name http://box.tail1234.ts.net:7190)');
    expect(status.headline({ ...one, short_host: '' })).toBe('test  hub http://box.tail1234.ts.net:7190');
  });
});

describe('Dependencies', () => {
  test('the line says what the last run did and what is held back', () => {
    expect(deps.line(deps.read(cfg))).toBe('not checked yet');
    writeDeps({ at: NOW, upgraded: [] }, undefined);
    expect(deps.line(deps.read(cfg))).toBe('up to date (tested on this machine)');
    writeDeps({ at: NOW, upgraded: ['npm:zod', 'npm:jose', 'bun:bun'] }, undefined);
    expect(deps.line(deps.read(cfg))).toMatch(/^3 upgraded on 2026-12-0\d \(tested on this machine\)$/);
    writeDeps(undefined, { 'npm:zod': { version: '99.0.0', check: 'test', at: NOW, checks: CHECKS } });
    expect(deps.line(deps.read(cfg))).toMatch(
      /^3 upgraded on 2026-12-0\d \(tested on this machine\); held: zod@99\.0\.0 \(test\)$/,
    );
  });

  test('a hold on a version this release already has, or from older checks, is not held', () => {
    const zod = pinned(util.REPO).get('zod') ?? '';
    writeDeps(
      { at: NOW, upgraded: [] },
      {
        'npm:zod': { version: zod, check: 'test', at: NOW, checks: CHECKS },
        'npm:jose': { version: '99.0.0', check: 'test', at: NOW, checks: CHECKS - 1 },
      },
    );
    expect(deps.line(deps.read(cfg))).toBe('up to date (tested on this machine)');
  });

  test('doctor: nothing held is ok; held a while is a note, held two weeks a warning', () => {
    writeDeps({ at: NOW, upgraded: [] }, undefined);
    let c = new Checks();
    doctor.dependencies(cfg, c, NOW);
    expect(c.items.map((i) => [i.id, i.ok, i.message])).toEqual([
      ['dependencies', true, 'dependencies: up to date (tested on this machine)'],
    ]);
    writeDeps(undefined, {
      'npm:zod': { version: '99.0.0', check: 'bun test', at: NOW - 3 * DAY, checks: CHECKS },
      'valkey:valkey': {
        version: '9.1.0',
        check: 'queue smoke test',
        at: NOW - deps.HELD_WARN_DAYS * DAY,
        checks: CHECKS,
      },
    });
    c = new Checks();
    doctor.dependencies(cfg, c, NOW);
    const items = Object.fromEntries(c.items.map((i) => [i.id, i]));
    expect(items['dependency-npm:zod']?.severity).toBe('info');
    expect(items['dependency-npm:zod']?.message).toBe('zod 99.0.0 held back for 3 days: it fails bun test');
    expect(items['dependency-valkey:valkey']?.severity).toBe('warning');
    expect(items['dependency-valkey:valkey']?.fix).toContain('deps-upgrade job');
  });
});

describe('HostQueue', () => {
  test('a queue that does not answer is a warning', async () => {
    spyOn(queues, 'hostJobs').mockResolvedValue(null);
    const c = new Checks();
    await doctor.hostQueue(c);
    expect(c.items.map((i) => [i.id, i.ok, i.severity])).toEqual([['host-queue', false, 'warning']]);
  });

  test('failed jobs are named with their reason; running ones are not', async () => {
    spyOn(queues, 'hostJobs').mockResolvedValue([
      job('Back up the databases', 'failed', 'disk full'),
      job('Upgrade dependencies', 'active'),
    ]);
    let c = new Checks();
    await doctor.hostQueue(c);
    expect(c.items[0]?.message).toBe('host jobs failed: Back up the databases (disk full)');
    expect(c.items[0]?.severity).toBe('warning');
    spyOn(queues, 'hostJobs').mockResolvedValue([job('Upgrade dependencies', 'active')]);
    c = new Checks();
    await doctor.hostQueue(c);
    expect(c.items.map((i) => [i.id, i.ok])).toEqual([['host-jobs', true]]);
  });
});

describe('OldDocket', () => {
  test("the Python Docket's files are listed per agent, and only where they are", () => {
    const sara = `${tmp}/agents/sara/home`;
    mkdirSync(`${sara}/.local/state/agent/docket`, { recursive: true });
    mkdirSync(`${sara}/.config/agent`, { recursive: true });
    writeFileSync(`${sara}/.config/agent/linear-key`, 'lin_api_x');
    writeFileSync(`${sara}/.config/agent/bridge-key`, 'kept'); // not Docket's
    mkdirSync(`${tmp}/agents/omar/home`, { recursive: true });
    expect(status.oldDocket(cfg)).toEqual([
      { agent: 'sara', paths: [`${sara}/.local/state/agent/docket`, `${sara}/.config/agent/linear-key`] },
    ]);
  });

  test('status shows the dependencies line, failed host jobs and the old Docket files', async () => {
    mkdirSync(`${tmp}/agents/sara/home/.config/agent`, { recursive: true });
    writeFileSync(`${tmp}/agents/sara/home/.config/agent/docket.json`, '{}');
    writeDeps({ at: NOW, upgraded: [] }, undefined);
    spyOn(util, 'isRoot').mockReturnValue(true);
    spyOn(status, 'collect').mockReturnValue({ core: {}, agents: [], companions: [] });
    spyOn(convert, 'lines').mockReturnValue(new Map());
    spyOn(queues, 'hostJobs').mockResolvedValue([job('Back up the databases', 'failed', 'disk full')]);
    const s = await status.show(cfg);
    expect(s.dependencies?.line).toBe('up to date (tested on this machine)');
    expect(s.jobs?.map((j) => j.title)).toEqual(['Back up the databases']);
    expect(s.old_docket).toEqual([{ agent: 'sara', paths: [`${tmp}/agents/sara/home/.config/agent/docket.json`] }]);
    const said = OUT.messages.join('\n');
    expect(said).toContain('dependencies: up to date');
    expect(said).toContain('job failed: Back up the databases: disk full');
    expect(said).toContain(`sara: old Docket files, safe to delete: ${tmp}/agents/sara/home/.config/agent/docket.json`);
  });
});
