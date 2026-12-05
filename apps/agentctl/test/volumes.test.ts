// [volumes.<name>]: host folders mounted into agents. What cluster.toml accepts, what each agent's stack mounts, the
// folders apply makes, and that a writable volume counts as container-writable for the host agent.
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import * as apply from '../src/apply.ts';
import * as config from '../src/config.ts';
import * as hostagent from '../src/hostagent.ts';
import * as render from '../src/render.ts';
import { OUT, Plan } from '../src/util.ts';
import * as wslhost from '../src/wslhost.ts';
import { BASE, problems, quiet, raw, tempDir } from './helpers.ts';

beforeAll(() => {
  spyOn(wslhost, 'isWsl').mockReturnValue(false);
  quiet();
});

afterEach(() => {
  quiet();
});

const [tmp, cleanup] = tempDir('agentctl-volumes-');
afterAll(cleanup);

// BASE (agents sara and omar, two people) with these [volumes] tables
function withVolumes(volumes: Record<string, unknown>, text = BASE): config.Cluster {
  return config.resolve({ ...raw(text), volumes });
}

function problemsOf(volumes: Record<string, unknown>, text = BASE): string {
  try {
    withVolumes(volumes, text);
  } catch (error) {
    return (error as Error).message;
  }
  return '';
}

function mounts(cfg: config.Cluster, id: string): string[] {
  const a = cfg.agents.find((x) => x.id === id);
  if (!a) throw new Error(`no agent ${id}`);
  const svc = (render.agent(cfg, a)['services'] as Record<string, Record<string, unknown>>)['agent'];
  const v = svc?.['volumes'];
  return Array.isArray(v) ? v.map(String) : [];
}

const SARA_ALONE = BASE.replace('owner = "omar@example.com"', 'owner = "sara@example.com"');

describe('Volumes: cluster.toml', () => {
  test('none by default, and nothing changes in an agent stack', () => {
    const cfg = withVolumes({});
    expect(cfg.volumes).toEqual([]);
    expect(mounts(cfg, 'sara')).toEqual([
      '/srv/agentlab/agents/sara/home:/home/agent',
      '/srv/agentlab/agents/sara/workspace:/workspace',
      '/srv/agentlab/agents/sara/linuxbrew:/home/linuxbrew',
    ]);
    expect(problems()).toBe('');
  });

  test('a volume: read-only, every agent, ~ is the home, the source under <data>/volumes', () => {
    const [v] = withVolumes({ skills: { target: '~/.agents' } }).volumes;
    expect(v).toEqual({
      name: 'skills',
      source: '/srv/agentlab/volumes/skills',
      target: '/home/agent/.agents',
      read_only: true,
      agents: ['sara', 'omar'],
      default_source: true,
    });
  });

  test('owners and agents narrow who gets it, together', () => {
    const three = `${BASE}\n[[agents]]\nid = "lina"\nowner = "lina@example.com"\n`;
    const pick = (sel: Record<string, unknown>): string[] =>
      withVolumes({ notes: { target: '/data/notes', ...sel } }, three).volumes[0]?.agents ?? [];
    expect(pick({ owners: ['Sara@Example.com'] })).toEqual(['sara']);
    expect(pick({ agents: ['omar'] })).toEqual(['omar']);
    expect(pick({ owners: ['sara@example.com'], agents: ['lina'] })).toEqual(['sara', 'lina']);
  });

  test('a writable volume across people needs cross_owner', () => {
    expect(problemsOf({ notes: { target: '~/notes', read_only: false } })).toContain(
      'writable by agents of 2 people (omar@example.com, sara@example.com)',
    );
    expect(problemsOf({ notes: { target: '~/notes', read_only: false, cross_owner: true } })).toBe('');
    expect(problemsOf({ notes: { target: '~/notes', read_only: false, owners: ['sara@example.com'] } })).toBe('');
    expect(problemsOf({ notes: { target: '~/notes', read_only: false } }, SARA_ALONE)).toBe('');
  });

  test('never across people without Sysbox', () => {
    const unconfined = BASE.replace('deploy = "compose"', 'deploy = "compose"\nisolation = "unconfined"');
    expect(problemsOf({ n: { target: '~/n', read_only: false, cross_owner: true } }, unconfined)).toContain(
      'needs isolation = "sysbox"',
    );
  });

  test('targets stay out of the agent state and the image', () => {
    const bad = (target: string): string => problemsOf({ x: { target } });
    expect(bad('')).toContain('target is required');
    expect(bad('notes')).toContain('must be "~/..." or an absolute path');
    expect(bad('~/a:b')).toContain('must be "~/..." or an absolute path');
    expect(bad('~/../etc')).toContain('must be "~/..." or an absolute path');
    expect(bad('/home/agent')).toContain('inside ~/, /mnt, /srv, /data or /shared');
    expect(bad('/workspace/shared')).toContain('inside ~/, /mnt, /srv, /data or /shared');
    expect(bad('/etc/x')).toContain('inside ~/, /mnt, /srv, /data or /shared');
    expect(bad('/data')).toContain('inside ~/, /mnt, /srv, /data or /shared');
    expect(bad('~/.claude/skills')).toContain("would cover the agent's own ~/.claude");
    expect(bad('~/.config')).toContain("would cover the agent's own ~/.config");
    expect(bad('/data/sets')).toBe('');
    expect(bad('~/.agents/')).toBe('');
  });

  test('sources stay out of system folders and agentlab data', () => {
    const bad = (source: string): string => problemsOf({ x: { target: '~/x', source } });
    expect(bad('relative/path')).toContain('must be an absolute path');
    expect(bad('/')).toContain("source '/'");
    expect(bad('/var/run/docker.sock')).toContain('is a system folder');
    expect(bad('/opt/agentlab/releases')).toContain('is a system folder');
    expect(bad('/srv/agentlab/secrets')).toContain('only /srv/agentlab/volumes and /srv/agentlab/shared');
    expect(bad('/srv/agentlab/agents/omar/home')).toContain('only /srv/agentlab/volumes');
    expect(bad('/srv/agentlab')).toContain('only /srv/agentlab/volumes');
    expect(bad('/srv/agentlab/shared/skills')).toBe('');
    expect(bad('/mnt/nas/skills/')).toBe('');
    expect(withVolumes({ x: { target: '~/x', source: '/mnt/nas/' } }).volumes[0]?.default_source).toBe(false);
  });

  test('names, keys, types and overlaps are checked', () => {
    expect(problemsOf({ Skills: { target: '~/s' } })).toContain('the name must be lowercase');
    expect(problemsOf({ s: { target: '~/s', mode: 'ro' } })).toContain("[volumes.s] unknown key 'mode'");
    expect(problemsOf({ s: { target: '~/s', read_only: 'yes' } })).toContain('read_only must be true or false');
    expect(problemsOf({ s: { target: '~/s', owners: ['nobody@example.com'] } })).toContain(
      "owners: 'nobody@example.com' is not",
    );
    expect(problemsOf({ s: { target: '~/s', agents: ['ghost'] } })).toContain("agents: 'ghost' is not");
    expect(problemsOf({ a: { target: '~/x' }, b: { target: '~/x/y' } })).toContain('targets');
    expect(problemsOf({ a: { target: '~/a', source: '/mnt/n' }, b: { target: '~/b', source: '/mnt/n/b' } })).toContain(
      'sources',
    );
    expect(problemsOf('x' as unknown as Record<string, unknown>)).toContain('[volumes] must be tables');
  });

  test('volumes stay out of cluster.json', () => {
    const cfg = withVolumes({ skills: { target: '~/.agents' } });
    expect(JSON.parse(config.toJson(cfg))).not.toHaveProperty('volumes');
  });
});

describe('Volumes: rendering and apply', () => {
  test('each agent mounts its volumes, :ro unless writable', () => {
    const cfg = withVolumes({
      skills: { target: '~/.agents', source: '/mnt/nas/skills' },
      notes: { target: '~/notes', read_only: false, owners: ['sara@example.com'] },
    });
    expect(mounts(cfg, 'sara').slice(3)).toEqual([
      '/mnt/nas/skills:/home/agent/.agents:ro',
      '/srv/agentlab/volumes/notes:/home/agent/notes',
    ]);
    expect(mounts(cfg, 'omar').slice(3)).toEqual(['/mnt/nas/skills:/home/agent/.agents:ro']);
  });

  test('a writable volume is container-writable, so the host agent leaves it out', () => {
    const cfg = withVolumes({
      skills: { target: '~/.agents', source: '/mnt/nas/skills' },
      notes: { target: '~/notes', read_only: false, owners: ['sara@example.com'] },
    });
    const writable = render.writableMounts(cfg);
    expect(writable).toContain('/srv/agentlab/volumes/notes');
    expect(writable).not.toContain('/mnt/nas/skills');
    expect(hostagent.insideWritable('/srv/agentlab/volumes/notes/CONTEXT.md', writable)).toBe(
      '/srv/agentlab/volumes/notes',
    );
  });

  test('apply makes agentlab-owned sources and mount points in the home, never a source the admin named', async () => {
    const data = `${tmp}/data`;
    const text = BASE.replace('data = "/srv/agentlab"', `data = "${data}"`);
    const cfg = withVolumes(
      {
        skills: { target: '~/.agents' },
        nas: { target: '/mnt/nas', source: `${tmp}/not-mounted` },
        here: { target: '/data/here', source: `${tmp}/here` },
      },
      text,
    );
    mkdirSync(`${tmp}/here`, { recursive: true });
    const sara = cfg.agents.find((a) => a.id === 'sara');
    if (!sara) throw new Error('no sara');
    await apply.volumeFolders(cfg, sara, new Plan(true));
    const changes = OUT.changes.map((c) => c.change);
    expect(changes).toEqual([
      `create ${data}/volumes/skills (volume skills)`,
      `create ${data}/agents/sara/home/.agents (where sara mounts volume skills)`,
    ]);
    expect(OUT.warnings.join('\n')).toContain(`[volumes.nas] source ${tmp}/not-mounted is missing`);
  });
});
