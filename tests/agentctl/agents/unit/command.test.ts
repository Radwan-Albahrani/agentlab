// `agentctl agent add | set | remove` over the real config files, with an apply that records what it was asked and no host.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import * as config from '#tests/agentctl/support/config.ts';
import { Util } from '#agentctl/src/core/util.ts';
import * as tomledit from '#agentctl/src/core/utils/tomledit.ts';
import { AgentsCommand } from '#agentctl/src/features/agents/command.ts';
import { limits } from '#agentctl/src/features/agents/utils/agents.ts';
import type { Apply } from '#agentctl/src/features/apply/command.ts';
import type { NetworkApi, NetworkSetup } from '#agentctl/src/features/network/index.ts';
import type { StacksDeploy } from '#agentctl/src/features/stacks/index.ts';
import { BASE, quiet, tempDir } from '#tests/agentctl/support/helpers.ts';
import { utilWith } from '#tests/agentctl/support/layers.ts';
import { disksWith } from '#tests/agentctl/support/storage.ts';

let tmp: string;
let done: () => void;
let path: string;
let applied: boolean[]; // the dry flag of each apply

beforeEach(() => {
  [tmp, done] = tempDir();
  path = `${tmp}/cluster.toml`;
  writeFileSync(path, BASE.replace('data = "/srv/agentlab"', `data = "${tmp}"`));
  applied = [];
  quiet();
});

afterEach(() => {
  done();
  quiet();
});

const applying: Partial<Apply> = {
  apply: (_cfg, _path, dry) =>
    Effect.sync(() => {
      applied.push(dry ?? false);
      return { changed_files: [], companion_templates: {}, conversions: [] };
    }),
};
// a stack removal that must not happen here
const deploying: Partial<StacksDeploy> = {
  remove: () => Effect.die('the stack was removed'),
  removeNetwork: () => Effect.die('the network was removed'),
};
const util = utilWith({ needRoot: () => Effect.void });
const agents = AgentsCommand.make(
  util,
  config.Config.make(Util.make()),
  applying as Apply,
  deploying as StacksDeploy,
  // no Cloudflare token here: its names are left alone
  { configured: () => Effect.succeed(false) } as unknown as NetworkApi,
  {} as NetworkSetup,
  disksWith(util),
);

describe('Limits', () => {
  test('memory as given in lower case, CPUs as a number, "default" drops either', () => {
    expect(limits('12G', '2')).toEqual({ memory: '12g', cpus: 2 });
    expect(limits('default', 'default')).toEqual({ memory: null, cpus: null });
    expect(limits()).toEqual({});
    expect(() => limits(null, 'many')).toThrow(/invalid literal for cpus: 'many'/);
    expect(limits(null, 'Auto')).toEqual({ cpus: 'auto' });
  });
});

describe('CPUs', () => {
  const read = () => config.load(path);
  const cpusOf = () => read().agents.map((a) => a.cpus);

  test('a file without the key keeps 4; "auto" and numbers are taken, anything else is refused', () => {
    const written = readFileSync(path, 'utf8');
    expect(written).not.toContain('cpus');
    expect(read().defaults.cpus).toBe(4);
    const withCpus = (value: string) => {
      writeFileSync(path, tomledit.setKey(written, 'defaults', 'cpus', JSON.parse(value)));
    };
    withCpus('"Auto"');
    expect(read().defaults.cpus).toBe('auto');
    for (const bad of ['"all"', '0', '-1']) {
      withCpus(bad);
      expect(() => read()).toThrow(/cpus must be a positive number or "auto"/);
    }
  });

  test('the default for everyone is written and applied; an agent with its own keeps it', async () => {
    await Effect.runPromise(agents.setLimits(path, 'sara', null, '3'));
    await Effect.runPromise(agents.setDefaultCpus(path, 'auto'));
    expect(read().defaults.cpus).toBe('auto');
    expect(cpusOf()).toEqual([3, 'auto']);
    await Effect.runPromise(agents.setLimits(path, 'sara', null, 'auto'));
    await Effect.runPromise(agents.setDefaultCpus(path, '2'));
    expect(cpusOf()).toEqual(['auto', 2]);
    expect(applied).toEqual([false, false, false, false]);
  });

  test('a dry run writes nothing, and "default" or a word is refused', async () => {
    const before = readFileSync(path, 'utf8');
    await Effect.runPromise(agents.setDefaultCpus(path, 'auto', true));
    for (const bad of ['default', 'many']) await Effect.runPromise(Effect.flip(agents.setDefaultCpus(path, bad)));
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(applied).toEqual([true]);
  });
});

describe('instructions for everyone', () => {
  test('takes a file’s text, shows it, and clears it, without an apply', async () => {
    const source = `${tmp}/rules.md`;
    writeFileSync(source, '# Rules\r\n"quoted" \\ text\r\n');
    expect(await Effect.runPromise(agents.setInstructions(path, source))).toEqual({ characters: 24 });
    const shown = await Effect.runPromise(agents.showInstructions(path));
    expect(shown.text).toBe('# Rules\n"quoted" \\ text\n');
    expect(readFileSync(`${tmp}/state/instructions.md`, 'utf8')).toBe(shown.text);
    expect(await Effect.runPromise(agents.setInstructions(path, null))).toEqual({ characters: 0 });
    expect(await Effect.runPromise(agents.showInstructions(path))).toEqual({ text: '' });
    writeFileSync(source, 'x'.repeat(8001));
    await Effect.runPromise(Effect.flip(agents.setInstructions(path, source)));
    expect(applied).toEqual([]);
  });
});

describe('agent add', () => {
  test('a dry run says what it would add and applies nothing for real', async () => {
    const out = await Effect.runPromise(agents.add(path, 'kim', 'Kim@Example.com', true));
    expect(out.conversions).toEqual([]);
    expect(applied).toEqual([true]);
    expect(readFileSync(path, 'utf8')).not.toContain('kim');
  });

  test('a real add writes the agent, with its owner in lower case and the limits asked for, then applies', async () => {
    await Effect.runPromise(agents.add(path, 'kim', 'Kim@Example.com', false, '12G', '2'));
    const cfg = config.load(path);
    const kim = config.agent(cfg, 'kim');
    expect([kim.owner, kim.memory, kim.cpus]).toEqual(['kim@example.com', '12g', 2]);
    expect(applied).toEqual([false]);
  });
});

describe('agent set', () => {
  test('changes memory or CPUs and applies; with neither it asks for one', async () => {
    await Effect.runPromise(agents.setLimits(path, 'sara', '10g', '3'));
    const sara = config.agent(config.load(path), 'sara');
    expect([sara.memory, sara.cpus]).toEqual(['10g', 3]);
    expect(applied).toEqual([false]);
    const error = await Effect.runPromise(Effect.flip(agents.setLimits(path, 'sara')));
    expect(error.message).toContain('nothing to change');
    expect(applied).toHaveLength(1);
  });

  test('a dry run changes nothing on disk', async () => {
    const before = readFileSync(path, 'utf8');
    await Effect.runPromise(agents.setLimits(path, 'sara', '10g', null, true));
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(applied).toEqual([true]);
  });
});

describe('t3 set', () => {
  test('one value for everyone, an override per agent, "default" drops it', async () => {
    const read = () => config.load(path);
    await Effect.runPromise(agents.setT3(path, 'off'));
    expect(read().t3.connect).toBe(false);
    await Effect.runPromise(agents.setT3(path, 'remote', 'sara'));
    expect(config.agent(read(), 'sara').t3_connect).toBe(true);
    expect(config.agent(read(), 'idris').t3_connect).toBeUndefined();
    await Effect.runPromise(agents.setT3(path, 'default', 'sara'));
    expect(config.agent(read(), 'sara').t3_connect).toBeUndefined();
    expect(applied).toEqual([false, false, false]);
  });

  test('a dry run changes nothing; "default" without an agent and unknown agents are refused', async () => {
    const before = readFileSync(path, 'utf8');
    await Effect.runPromise(agents.setT3(path, 'remote', 'sara', true));
    expect(readFileSync(path, 'utf8')).toBe(before);
    for (const [choice, id] of [['default'], ['off', 'nobody']] as const) {
      await Effect.runPromise(Effect.flip(agents.setT3(path, choice, id)));
    }
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(applied).toEqual([true]);
  });
});

describe('builds share', () => {
  test('writes the choice and applies; a dry run writes nothing', async () => {
    expect(config.load(path).builds).toEqual({
      share: 'person',
      max_size: '',
      max_file: '1g',
      runs: true,
      run_max_memory: '16g',
      run_cpus: 0,
      runs_at_once: 1,
      run_tools: ['gradle'],
    });
    const before = readFileSync(path, 'utf8');
    await Effect.runPromise(agents.setBuildShare(path, 'everyone', true));
    expect(readFileSync(path, 'utf8')).toBe(before);
    for (const share of ['everyone', 'off', 'person'] as const) {
      await Effect.runPromise(agents.setBuildShare(path, share));
      expect(config.load(path).builds.share).toBe(share);
    }
    expect(applied).toEqual([true, false, false, false]);
  });

  test('a share or size that is none is refused when the file is read', () => {
    const written = readFileSync(path, 'utf8');
    for (const table of ['share = "all"', 'max_size = "lots"', 'max_file = ""']) {
      writeFileSync(path, `${written}\n[builds]\n${table}\n`);
      expect(() => config.load(path)).toThrow();
    }
  });
});

describe('http set', () => {
  // a one-person tailnet with published ports, served over HTTPS as the state file says
  const tailnet = (served: Record<string, number>) => {
    const text = BASE.replace('data = "/srv/agentlab"', `data = "${tmp}"`)
      .replace('mode = "cloudflare-access"', 'mode = "tailscale"')
      // a short name given, so no load looks one up on this machine
      .replace('domain = "agents.example.com"', 'domain = "box.tail1234.ts.net"\nshort_host = "box"')
      .replace('hub_domain = "agents-hub.example.com"\n', '')
      .replace('owner = "idris@example.com"', 'owner = "sara@example.com"')
      .replace('id = "sara"', 'id = "sara"\npublish = { t3 = 7101 }')
      .replace('id = "idris"', 'id = "idris"\npublish = { t3 = 7111 }');
    writeFileSync(
      path,
      `${text}\n[hub]\npublish = 7190\nt3_frontend_port = 0\n\n[auth.tailscale]\nhttps = true\n` +
        '\n[host_agent]\nenabled = true\nport = 7181\n',
    );
    mkdirSync(`${tmp}/state`, { recursive: true });
    writeFileSync(`${tmp}/state/tailnet-https.json`, JSON.stringify({ served }));
  };
  const all = { '7190': 8443, '7101': 8101, '7111': 8111, '7181': 8181 };
  const read = () => config.load(path);

  test('off and on for everyone, one agent or the host agent, "default" drops its own', async () => {
    tailnet(all);
    await Effect.runPromise(agents.setHttp(path, 'off', 'sara'));
    expect(read().http_off).toEqual([7101]);
    await Effect.runPromise(agents.setHttp(path, 'default', 'sara'));
    expect(read().http_off).toBeUndefined();
    await Effect.runPromise(agents.setHttp(path, 'off'));
    expect(read().http_off).toEqual([7190, 7101, 7111, 7181]);
    await Effect.runPromise(agents.setHttp(path, 'on', 'host'));
    expect(read().host_agent.tailscale_http).toBe(true);
    await Effect.runPromise(agents.setHttp(path, 'default', 'host'));
    expect(read().host_agent.tailscale_http).toBeUndefined();
    await Effect.runPromise(agents.setHttp(path, 'on'));
    expect(read().http_off).toBeUndefined();
    expect(applied).toHaveLength(6);
  });

  test('switching off is refused, with nothing written, while HTTPS does not serve a port it closes', async () => {
    tailnet({ '7190': 8443, '7101': 8101 });
    const before = readFileSync(path, 'utf8');
    for (const id of [null, 'idris', 'host']) {
      const refused = await Effect.runPromise(Effect.flip(agents.setHttp(path, 'off', id)));
      expect(refused.message).toContain('would lock you out');
    }
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(applied).toEqual([]);
    await Effect.runPromise(agents.setHttp(path, 'off', 'sara'));
    expect(read().http_off).toEqual([7101]);
  });

  test('refused without tailnet HTTPS, and for the host agent with an address of its own', async () => {
    const off = await Effect.runPromise(Effect.flip(agents.setHttp(path, 'off')));
    expect(off.message).toContain('https = true');
    tailnet(all);
    writeFileSync(path, `${readFileSync(path, 'utf8')}address = "100.64.0.7"\n`);
    const set = await Effect.runPromise(Effect.flip(agents.setHttp(path, 'off', 'host')));
    expect(set.message).toContain('[host_agent] address');
    expect(applied).toEqual([]);
  });
});

describe('t3 set for the host agent', () => {
  const host = () => {
    const text = BASE.replace('data = "/srv/agentlab"', `data = "${tmp}"`)
      .replace('mode = "cloudflare-access"', 'mode = "none"')
      .replace('owner = "idris@example.com"', 'owner = "sara@example.com"');
    writeFileSync(path, `${text}\n[host_agent]\nenabled = true\nport = 7181\naddress = "127.0.0.1"\n`);
  };

  test('takes off and publish alone', async () => {
    host();
    await Effect.runPromise(agents.setT3(path, 'publish', 'host'));
    expect(config.load(path).host_agent.t3_connect).toBe('publish');
    for (const choice of ['remote', 'default']) {
      const refused = await Effect.runPromise(Effect.flip(agents.setT3(path, choice, 'host')));
      expect(refused.message).toContain('never gets remote access');
    }
    expect(applied).toEqual([false]);
  });

  test('off unlinks a T3 that is linked, before it applies', async () => {
    host();
    const ran: string[][] = [];
    const linking = utilWith({
      needRoot: () => Effect.void,
      run: (cmd) => {
        ran.push(cmd);
        return Effect.succeed([0, ''] as [number, string]);
      },
    });
    const command = AgentsCommand.make(
      linking,
      config.Config.make(Util.make()),
      applying as Apply,
      deploying as StacksDeploy,
      {} as NetworkApi,
      {} as NetworkSetup,
      disksWith(linking),
    );
    await Effect.runPromise(command.setT3(path, 'off', 'host'));
    expect(ran).toEqual([]);
    const linked = `${config.load(path).host_agent.home}/.t3/userdata/secrets/cloud-linked-user-id.bin`;
    mkdirSync(dirname(linked), { recursive: true });
    writeFileSync(linked, 'user');
    await Effect.runPromise(command.setT3(path, 'off', 'host'));
    expect(ran.map((cmd) => cmd.slice(-2))).toEqual([['connect', 'unlink']]);
  });
});

describe('agent remove', () => {
  test('a dry run lists what would go; without --yes or --keep-data it refuses', async () => {
    const out = await Effect.runPromise(agents.remove(path, 'idris', false, false, true));
    expect(out.plan[0]).toContain('remove the [[agents]] block for idris');
    expect(out.plan.some((line) => line.startsWith('DELETE '))).toBe(true);
    const refused = await Effect.runPromise(Effect.flip(agents.remove(path, 'idris')));
    expect(refused.message).toContain('re-run with --yes');
    expect(readFileSync(path, 'utf8')).toContain('id = "idris"');
    expect(applied).toEqual([]);
  });

  test('an agent with companions is refused', async () => {
    appendCompanion(path);
    const refused = await Effect.runPromise(Effect.flip(agents.remove(path, 'sara', true)));
    expect(refused.message).toContain('has companions (leafy)');
  });
});

function appendCompanion(file: string): void {
  writeFileSync(file, `${readFileSync(file, 'utf8')}\n[[companions]]\nname = "leafy"\nagent = "sara"\n`);
}
