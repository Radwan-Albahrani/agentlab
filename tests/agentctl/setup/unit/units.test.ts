// The host's unit steps: run once, then left out while what they read and left is the same and the units run.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as install from '#agentctl/src/features/setup/utils/install.ts';
import * as util from '#agentctl/src/utils/util.ts';
import { Plan } from '#agentctl/src/utils/util.ts';
import { BASE, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';

let tmp = '';
let cleanup: () => void = () => undefined;
const TARGET = { ...install.target };

beforeEach(() => {
  [tmp, cleanup] = tempDir('agentctl-units-');
  quiet();
  install.target.units = join(tmp, 'units');
  install.target.disks = join(tmp, 'agentlab-disks');
  install.target.valkey = join(tmp, 'valkey');
  mkdirSync(install.target.units);
  mkdirSync(install.target.valkey);
  writeFileSync(join(install.target.units, 'agentlab.slice'), '[Slice]\n');
  writeFileSync(join(install.target.valkey, 'VERSION'), '9.0.0\n');
});

afterEach(() => {
  mock.restore();
  Object.assign(install.target, TARGET);
  cleanup();
});

const cluster = (): ReturnType<typeof resolve> =>
  resolve(BASE.replace('data = "/srv/agentlab"', `data = "${tmp}/data"`));

// systemd and bash as they answer: the steps' runs counted, the units' state as `state` says
function host(state: { active: boolean; enabled: boolean; rc: number }): { steps: () => number } {
  let steps = 0;
  spyOn(util, 'run').mockImplementation((cmd) => {
    if (cmd[0] === 'bash') {
      steps++;
      return [state.rc, 'ok: done'];
    }
    if (cmd[1] === 'is-active')
      return [0, Array.from({ length: cmd.length - 2 }, () => (state.active ? 'active' : 'inactive')).join('\n')];
    if (cmd[1] === 'is-enabled')
      return [0, Array.from({ length: cmd.length - 2 }, () => (state.enabled ? 'enabled' : 'disabled')).join('\n')];
    return [0, ''];
  });
  return { steps: () => steps };
}

describe('the unit steps of an apply', () => {
  test('run once, and not again while nothing they read or left changed and every unit runs', () => {
    const cfg = cluster();
    const seen = host({ active: true, enabled: true, rc: 0 });
    install.units(cfg, `${tmp}/cluster.toml`, new Plan(false));
    expect(seen.steps()).toBe(2); // Valkey, then the units
    install.units(cfg, `${tmp}/cluster.toml`, new Plan(false));
    expect(seen.steps()).toBe(2);
    // a unit file changed on the host: the steps put it back
    writeFileSync(join(install.target.units, 'agentlab-queue.service'), '[Service]\n');
    install.units(cfg, `${tmp}/cluster.toml`, new Plan(false));
    expect(seen.steps()).toBe(4);
    install.units(cfg, `${tmp}/cluster.toml`, new Plan(false));
    expect(seen.steps()).toBe(4);
    // a new Valkey pin, or a cluster setting a unit is rendered from
    writeFileSync(join(install.target.valkey, 'VERSION'), '9.0.1\n');
    install.units(cfg, `${tmp}/cluster.toml`, new Plan(false));
    expect(seen.steps()).toBe(6);
    cfg.limits.total_memory = '3G';
    install.units(cfg, `${tmp}/cluster.toml`, new Plan(false));
    expect(seen.steps()).toBe(8);
  });

  test('run again when a unit is not running or not enabled, and for a dry run', () => {
    const cfg = cluster();
    const state = { active: true, enabled: true, rc: 0 };
    const seen = host(state);
    install.units(cfg, `${tmp}/cluster.toml`, new Plan(false));
    state.active = false;
    install.units(cfg, `${tmp}/cluster.toml`, new Plan(false));
    expect(seen.steps()).toBe(4);
    state.active = true;
    state.enabled = false;
    install.units(cfg, `${tmp}/cluster.toml`, new Plan(false));
    expect(seen.steps()).toBe(6);
    state.enabled = true;
    install.units(cfg, `${tmp}/cluster.toml`, new Plan(true));
    expect(seen.steps()).toBe(7); // a dry run asks the units step alone, as it did
  });

  test('a step that failed is not recorded as done', () => {
    const cfg = cluster();
    const state = { active: true, enabled: true, rc: 1 };
    const seen = host(state);
    install.units(cfg, `${tmp}/cluster.toml`, new Plan(false));
    install.units(cfg, `${tmp}/cluster.toml`, new Plan(false));
    expect(seen.steps()).toBe(2); // each stopped at the Valkey step
    state.rc = 0;
    install.units(cfg, `${tmp}/cluster.toml`, new Plan(false));
    expect(seen.steps()).toBe(4);
  });
});
