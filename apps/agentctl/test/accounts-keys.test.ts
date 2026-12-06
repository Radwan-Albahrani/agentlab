// The keys an agent's Accounts app checks: the hub's and the gate's (every route but the companions'), and each
// companion's own bridge key, which says which companion calls.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import * as apply from '../src/apply.ts';
import type { Cluster } from '../src/config.ts';
import * as render from '../src/render.ts';
import * as template from '../src/template.ts';
import { Plan } from '../src/util.ts';
import { BASE, quiet, resolve, tempDir } from './helpers.ts';

let tmp: string;
let done: () => void;
let cfg: Cluster;

const COMPANIONS =
  '\n[[companions]]\nname = "leafy"\nagent = "sara"\n\n[[companions]]\nname = "sage"\nagent = "sara"\n';

beforeEach(() => {
  [tmp, done] = tempDir();
  quiet();
  cfg = resolve(BASE.replace('data = "/srv/agentlab"', `data = "${tmp}"`) + COMPANIONS);
  for (const a of cfg.agents) mkdirSync(`${a.path}/home`, { recursive: true });
  for (const c of cfg.companions) mkdirSync(render.companionCheckout(cfg, c), { recursive: true }); // seeded already
  spyOn(template, 'writeTemplate').mockImplementation(() => undefined);
});

afterEach(() => {
  done();
});

const read = (path: string): string => readFileSync(path, 'utf8').trim();
const sara = (): string => `${cfg.agents[0]?.path}/home`;

describe("an agent's Accounts key", () => {
  test('the same key in the secrets the hub and the gate read and in the agent; kept on the next apply', async () => {
    await apply.accountsKeys(cfg, new Plan(false));
    const dir = `${tmp}/${render.ACCOUNTS_KEYS_DIR}`;
    expect(readdirSync(dir).sort()).toEqual(['omar.key', 'sara.key']);
    const key = read(`${dir}/sara.key`);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(read(`${sara()}/${render.ACCOUNTS_KEY}`)).toBe(key);
    expect(read(`${dir}/omar.key`)).not.toBe(key);
    const st = statSync(`${dir}/sara.key`);
    expect([st.uid, st.gid, st.mode & 0o777]).toEqual([0, render.GATE_UID, 0o640]);
    expect(statSync(`${sara()}/${render.ACCOUNTS_KEY}`).mode & 0o777).toBe(0o600);
    await apply.accountsKeys(cfg, new Plan(false));
    expect(read(`${dir}/sara.key`)).toBe(key);
  });

  test("never written through a link the agent made, and a removed agent's key goes", async () => {
    mkdirSync(`${tmp}/outside`);
    symlinkSync(`${tmp}/outside`, `${sara()}/.config`);
    await apply.accountsKeys(cfg, new Plan(false)).catch(() => undefined);
    expect(readdirSync(`${tmp}/outside`)).toEqual([]);
    writeFileSync(`${tmp}/${render.ACCOUNTS_KEYS_DIR}/gone.key`, 'x');
    await apply.accountsKeys({ ...cfg, agents: cfg.agents.slice(1) }, new Plan(false));
    expect(readdirSync(`${tmp}/${render.ACCOUNTS_KEYS_DIR}`)).toEqual(['omar.key']);
  });
});

describe("a companion's bridge key", () => {
  const mine = (name: string): string => `${tmp}/secrets/companions/${name}/agent-key.txt`;
  const theirs = (name: string): string => `${sara()}/${render.BRIDGE_KEYS}/${name}.key`;

  test("each its own, in the agent under the companion's name", async () => {
    for (const c of cfg.companions) await apply.companionFiles(cfg, c, new Plan(false));
    expect(read(mine('leafy'))).toBe(read(theirs('leafy')));
    expect(read(mine('sage'))).toBe(read(theirs('sage')));
    expect(read(mine('leafy'))).not.toBe(read(mine('sage')));
  });

  test("the shared key of before stays the first companion's alone; the others get their own", async () => {
    for (const c of cfg.companions) {
      mkdirSync(`${tmp}/secrets/companions/${c.name}`, { recursive: true });
      writeFileSync(mine(c.name), 'shared');
    }
    mkdirSync(`${sara()}/.config/agent`, { recursive: true });
    writeFileSync(`${sara()}/.config/agent/bridge-key`, 'shared');
    for (const c of cfg.companions) await apply.companionFiles(cfg, c, new Plan(false));
    expect([read(mine('leafy')), read(theirs('leafy'))]).toEqual(['shared', 'shared']); // nothing to restart
    expect(read(mine('sage'))).not.toBe('shared');
    expect(read(theirs('sage'))).toBe(read(mine('sage')));
  });

  test('a companion no longer on the agent loses its key there', async () => {
    for (const c of cfg.companions) await apply.companionFiles(cfg, c, new Plan(false));
    await apply.staleBridgeKeys({ ...cfg, companions: cfg.companions.slice(0, 1) }, new Plan(false));
    expect(existsSync(theirs('leafy'))).toBe(true);
    expect(existsSync(theirs('sage'))).toBe(false);
  });
});

describe('the gate', () => {
  test("reads each agent's Accounts key, read-only", () => {
    const gate = (
      render.core(cfg) as { services: Record<string, { volumes: string[]; environment: Record<string, string> }> }
    ).services['gate'];
    expect(gate?.volumes).toContain(`${tmp}/${render.ACCOUNTS_KEYS_DIR}:${render.GATE_ACCOUNTS_KEYS}:ro`);
    expect(gate?.environment['GATE_ACCOUNTS_KEYS']).toBe(render.GATE_ACCOUNTS_KEYS);
  });
});
