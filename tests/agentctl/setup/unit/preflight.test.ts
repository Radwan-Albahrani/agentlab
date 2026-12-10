// Ported from cli/tests/test_preflight.py: the host checks before install, and the host's base packages.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import * as config from '#agentctl/src/utils/config.ts';
import * as install from '#agentctl/src/features/setup/utils/install.ts';
import * as preflight from '#agentctl/src/features/setup/utils/preflight.ts';
import * as util from '#agentctl/src/utils/util.ts';
import { Needs, OUT, Plan } from '#agentctl/src/utils/util.ts';
import { quiet } from '#tests/agentctl/support/helpers.ts';

const BASE = `
[cluster]
name = "test"
domain = "agents.example.com"
hub_domain = "agents-hub.example.com"
deploy = "compose"
isolation = "sysbox"

[auth]
mode = "none"
admins = ["sara@example.com"]

[android]
enabled = true

[[agents]]
id = "sara"
owner = "sara@example.com"
`;

function cfg(change: (c: config.Cluster) => void = () => undefined): config.Cluster {
  const c = config.resolve(Bun.TOML.parse(BASE) as Record<string, unknown>);
  change(c);
  return c;
}

// apt-cache policy on a host whose apt has every package but `missing`.
function apt(missing: Iterable<string> = []): void {
  const gone = new Set(missing);
  spyOn(util, 'run').mockImplementation((cmd) => {
    if (cmd[0] === 'apt-cache' && cmd[1] === 'policy') {
      const name = cmd[2] ?? '';
      if (!gone.has(name)) return [0, `${name}:\n  Installed: (none)\n  Candidate: 1.0\n`];
      return [0, name.startsWith('openjdk') ? `${name}:\n  Installed: (none)\n  Candidate: (none)\n` : ''];
    }
    return [0, ''];
  });
}

afterEach(() => {
  mock.restore();
  quiet();
});

describe('Host', () => {
  beforeEach(() => {
    spyOn(preflight.host, 'listsEmpty').mockReturnValue(false);
    spyOn(preflight.host, 'wsl').mockReturnValue(false);
    spyOn(preflight.host, 'release').mockReturnValue('6.12.0-generic');
    spyOn(preflight.host, 'machine').mockReturnValue('x86_64');
    spyOn(preflight.host, 'kvm').mockReturnValue(true);
    spyOn(util, 'which').mockReturnValue('/usr/bin/x');
  });

  const problems = (c: config.Cluster = cfg(), missing: Iterable<string> = []): preflight.Problem[] => {
    apt(missing);
    return preflight.problems(c);
  };

  test('a supported host has nothing to say', () => {
    expect(problems()).toEqual([]);
  });

  test('Java is the newest LTS the host has', () => {
    apt(['openjdk-17-jre-headless']);
    expect(preflight.jre()).toBe('openjdk-21-jre-headless');
    mock.restore();
    apt(['openjdk-21-jre-headless']);
    expect(preflight.jre()).toBe('openjdk-25-jre-headless');
    mock.restore();
    apt(['openjdk-21-jre-headless', 'openjdk-25-jre-headless']);
    expect(preflight.jre()).toBe('openjdk-17-jre-headless');
  });

  test('no Java at all is named before installing', () => {
    const found = problems(cfg(), preflight.JRES);
    expect(found.map((p) => p[0])).toEqual(['host-android']);
    expect(found[0]?.[1]).toContain('Java 17+');
    expect(
      problems(
        cfg((c) => (c.android.enabled = false)),
        preflight.JRES,
      ),
    ).toEqual([]);
  });

  test('Sysbox needs a new enough kernel and not WSL', () => {
    spyOn(preflight.host, 'release').mockReturnValue('5.10.0');
    expect(problems()[0]?.[1]).toContain('5.12');
    expect(problems(cfg((c) => (c.isolation = 'unconfined')))).toEqual([]);
    spyOn(preflight.host, 'release').mockReturnValue('6.12.0');
    spyOn(preflight.host, 'wsl').mockReturnValue(true);
    expect(problems()[0]?.[1]).toContain('WSL');
  });

  test('Android needs KVM', () => {
    spyOn(preflight.host, 'kvm').mockReturnValue(false);
    expect(problems()[0]?.[1]).toContain('/dev/kvm');
  });

  test('install stops before any step on an unsupported host', async () => {
    spyOn(util, 'needRoot').mockImplementation(() => undefined);
    spyOn(preflight, 'problems').mockReturnValue([['host-android', 'unsupported host: x', 'y']]);
    const ran = spyOn(util, 'run');
    let error: unknown;
    try {
      await install.install(cfg(), '/etc/agentlab/cluster.toml');
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(Needs);
    expect((error as Needs).message).toContain('unsupported host');
    expect(ran).not.toHaveBeenCalled();
  });
});

describe('BasePackages', () => {
  // dpkg -s on a host without `missing`; the install (lib.sh's apt_install through bash) exits with `rc`.
  function dpkg(missing: Iterable<string> = [], rc = 0): string[][] {
    const gone = new Set(missing);
    const installs: string[][] = [];
    spyOn(util, 'which').mockReturnValue('/usr/bin/dpkg');
    spyOn(util, 'run').mockImplementation((cmd) => {
      if (cmd[0] === 'dpkg' && cmd[1] === '-s') {
        const ok = !gone.has(cmd[2] ?? '');
        return [ok ? 0 : 1, ok ? 'Status: install ok installed\n' : ''];
      }
      installs.push(cmd);
      return [rc, 'E: Unable to locate package btrfs-progs\n'];
    });
    return installs;
  }

  beforeEach(() => {
    quiet();
  });

  test('update and apply install only the missing ones', async () => {
    const installs = dpkg(['btrfs-progs']);
    await install.basePackages(new Plan(false));
    expect(installs).toHaveLength(1);
    const cmd = installs[0] ?? [];
    expect(cmd.slice(0, 2)).toEqual(['bash', '-c']);
    expect(cmd[3]).toEndWith('host/install/lib.sh'); // its apt_install: one copy of the apt code
    expect(cmd.slice(4)).toEqual(['btrfs-progs']);
    expect(OUT.changes.map((c) => c.change)).toEqual(['install missing host packages: btrfs-progs']);
    expect(OUT.warnings).toEqual([]);
  });

  test('nothing missing, nothing installed', async () => {
    const installs = dpkg();
    await install.basePackages(new Plan(false));
    expect(installs).toEqual([]);
  });

  test('a failed install is a warning with its fix', async () => {
    dpkg(['btrfs-progs'], 100);
    await install.basePackages(new Plan(false)); // no exception: apply goes on
    expect(OUT.warnings.join('\n')).toContain('run sudo apt-get install -y btrfs-progs');
  });

  test('a dry run only says it', async () => {
    const installs = dpkg(['btrfs-progs', 'psmisc']);
    await install.basePackages(new Plan(true));
    expect(installs).toEqual([]);
    expect(preflight.missingBase()).toEqual(['btrfs-progs', 'psmisc']);
  });
});
