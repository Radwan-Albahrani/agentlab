// apply runs as root and makes folders in each agent's files: a link the agent put there is never followed, the place
// it points at stays as it was, and the other agents' steps still run.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, readdirSync, readFileSync, statSync, symlinkSync } from 'node:fs';
import * as apply from '#agentctl/src/features/apply/command.ts';
import type { AgentCfg, Cluster, CompanionCfg } from '#agentctl/src/utils/config.ts';
import * as render from '#agentctl/src/features/stacks/utils/render.ts';
import * as template from '#agentctl/src/features/companions/utils/template.ts';
import * as util from '#agentctl/src/utils/util.ts';
import { OUT, Plan } from '#agentctl/src/utils/util.ts';
import { BASE, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';

let tmp: string;
let done: () => void;
let cfg: Cluster;
let outside: string;

const ME = process.getuid?.() ?? 0;

beforeEach(() => {
  [tmp, done] = tempDir();
  quiet();
  cfg = resolve(
    BASE.replace('data = "/srv/agentlab"', `data = "${tmp}"`) + '\n[[companions]]\nname = "leafy"\nagent = "sara"\n',
  );
  for (const a of cfg.agents) mkdirSync(`${a.path}/home`, { recursive: true });
  outside = `${tmp}/outside`;
  mkdirSync(outside);
  spyOn(util, 'run').mockReturnValue([0, 'ext2/ext3']); // not btrfs: no chattr
  spyOn(template, 'writeTemplate').mockImplementation(() => undefined);
});

afterEach(() => {
  done();
});

const [sara, omar] = ['sara', 'omar'];
function agent(id: string): AgentCfg {
  const found = cfg.agents.find((a) => a.id === id);
  if (!found) throw new Error(`no agent ${id}`);
  return found;
}

function leafy(): CompanionCfg {
  const [found] = cfg.companions;
  if (!found) throw new Error('no companion');
  return found;
}

const path = (id: string): string => agent(id).path;

function untouched(): void {
  expect(readdirSync(outside)).toEqual([]);
  expect(statSync(outside).uid).toBe(ME);
}

describe("an agent's files", () => {
  test('a symlinked ~/.t3 pointing outside: nothing made there, a warning, the other agent still set up', async () => {
    symlinkSync(outside, `${path(sara)}/home/.t3`);
    await apply.folders(cfg, new Plan(false));
    for (const a of cfg.agents) await apply.agentFiles(cfg, a, new Plan(false));
    untouched();
    expect(OUT.warnings.join('\n')).toContain(`${path(sara)}/home/.t3 is a symlink`);
    expect(OUT.warnings.join('\n')).toContain('remove or rename');
    const userdata = statSync(`${path(omar)}/home/.t3/userdata`);
    expect(userdata.isDirectory()).toBe(true);
    if (ME === 0) expect(userdata.uid).toBe(util.AGENT_UID);
  });

  test('on btrfs, a symlinked ~/.local is never flagged or made through', async () => {
    const calls: string[] = [];
    spyOn(util, 'run').mockImplementation((cmd) => {
      calls.push(cmd.join(' '));
      return [0, cmd[0] === 'stat' ? 'btrfs' : '---------------------- .'];
    });
    symlinkSync(outside, `${path(sara)}/home/.local`);
    await apply.folders(cfg, new Plan(false));
    await apply.agentFiles(cfg, agent(sara), new Plan(false));
    untouched();
    expect(OUT.warnings.join('\n')).toContain(`${path(sara)}/home/.local is a symlink`);
    expect(calls.filter((c) => c.startsWith('chattr'))).toEqual(['chattr +C .']); // ~/.t3/userdata only
  });

  test("File Browser's folder swapped for a link: its config is not written through it", async () => {
    await apply.folders(cfg, new Plan(false));
    symlinkSync(outside, render.filesData(cfg, agent(sara)));
    await apply.agentFiles(cfg, agent(sara), new Plan(false));
    untouched();
    expect(OUT.warnings.join('\n')).toContain('is a symlink');
    await apply.agentFiles(cfg, agent(omar), new Plan(false));
    const config = `${render.filesData(cfg, agent(omar))}/config.yaml`;
    expect(readFileSync(config, 'utf8')).toBe(render.filesConfig());
    expect(statSync(config).mode & 0o777).toBe(0o600);
    expect(statSync(`${tmp}/files`).uid).toBe(ME); // the folder of every agent's is root's, not the agent's
  });

  test("a companion's folders in its agent's files are never made through a link", async () => {
    symlinkSync(outside, `${path(sara)}/workspace`);
    symlinkSync(`${tmp}/outside`, `${path(sara)}/home/.config`);
    await apply.companionFiles(cfg, leafy(), new Plan(false)).catch(() => undefined);
    untouched();
    expect(OUT.warnings.join('\n')).toContain(`${path(sara)}/workspace is a symlink`);
  });
});
