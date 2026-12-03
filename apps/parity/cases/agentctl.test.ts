// agentctl's answers from the Python and the TS build for the same cluster.toml: the resolved config, the read-only
// listings, every config mistake (its message and exit), argument errors, and the files apply renders from it.
import { afterAll, beforeAll, test } from 'bun:test';
import { join } from 'node:path';
import expected from '../expected-diffs/agentctl.ts';
import {
  describeParity,
  parity,
  PYTHON,
  pythonAgentctl,
  put,
  REPO,
  runCommand,
  tsAgentctl,
  WORKSPACE,
  workdir,
  type CommandResult,
} from '../src/index.ts';

const CLUSTER = (data: string): string => `[cluster]
name = "test"
domain = "agents.example.com"
hub_domain = "agents-hub.example.com"
data = "${data}"
deploy = "compose"

[auth]
mode = "cloudflare-access"
admins = ["boss@example.com"]

[auth.cloudflare]
team = "example"

[[agents]]
id = "sara"
owner = "sara@example.com"

[[agents]]
id = "omar"
owner = "omar@example.com"
memory = "6g"
`;

const COMPANIONS = `
[[companions]]
name = "leafy"
agent = "sara"
apps = ["slack", "whatsapp"]

[[companions]]
name = "tg"
agent = "omar"
apps = ["telegram"]
`;

// Each a config mistake agentctl must name the same way: [label, what is appended to the good cluster.toml].
const MISTAKES: [string, string][] = [
  ['unknown table', '\n[mystery]\n'],
  ['agent twice', '\n[[agents]]\nid = "sara"\nowner = "x@example.com"\n'],
  ['bad agent id', '\n[[agents]]\nid = "Bad_Id"\nowner = "x@example.com"\n'],
  ['owner not an email', '\n[[agents]]\nid = "zed"\nowner = "not-an-email"\n'],
  ['memory not a size', '\n[defaults]\nmemory = "lots"\n'],
  ['unknown storage mode', '\n[storage]\nmode = "weird"\n'],
  ['companion without apps', '\n[[companions]]\nname = "x"\nagent = "sara"\n'],
  ['companion of nobody', '\n[[companions]]\nname = "bot"\nagent = "nobody"\n'],
  ['unknown chat app', '\n[[companions]]\nname = "bot"\nagent = "sara"\napps = ["irc"]\n'],
  ['reserve over 100%', '\n[storage]\nhost_reserve = "120%"\n'],
  ['unknown tunnel protocol', '\n[cloudflare]\nprotocol = "udp"\n'],
  ['update time', '\n[updates]\ntime = "25:00"\n'],
  ['negative backups', '\n[backups]\nkeep = -1\n'],
  ['total memory too small', '\n[limits]\ntotal_memory = "1g"\n'],
  ['port out of range', '\n[hub]\nbark_port = 99999\n'],
];

// What a person reads from a command: its exit, its --json result, and what it said on stderr (argparse wraps its
// usage line at the terminal's width, so runs of spaces and line breaks count as one space).
function seen(r: CommandResult): unknown {
  return { exit: r.exit, json: r.json ?? null, stderr: r.stderr.replace(/\s+/g, ' ').trim() };
}

// render's files for this cluster.toml, parsed (YAML and JSON as data, the rest as lines), from each build.
const PY_RENDER = `import json, sys
sys.path.insert(0, sys.argv[1] + '/cli')
from agentlab import config, render
print(json.dumps(render.all_files(config.load(sys.argv[2]))))`;
const TS_RENDER = `import * as config from './apps/agentctl/src/config.ts';
import * as render from './apps/agentctl/src/render.ts';
console.log(JSON.stringify(Object.fromEntries(render.allFiles(config.load(process.argv.at(-1) ?? '')))));`;

function parsed(files: Record<string, string>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(files).map(([name, text]) => [
      name,
      name.endsWith('.json') ? JSON.parse(text) : /\.ya?ml$/.test(name) ? Bun.YAML.parse(text) : text.split('\n'),
    ]),
  );
}

async function rendered(config: string): Promise<[unknown, unknown]> {
  const py = await runCommand({ cmd: [PYTHON, '-c', PY_RENDER, REPO, config] });
  const ts = await runCommand({ cmd: [process.execPath, '-e', TS_RENDER, config], cwd: WORKSPACE });
  if (py.exit || ts.exit) throw new Error(`render failed:\n${py.stderr}\n${ts.stderr}`);
  return [parsed(py.json as Record<string, string>), parsed(ts.json as Record<string, string>)];
}

const SLOW = 60_000; // every command starts both builds

describeParity('agentctl', () => {
  const p = parity('agentctl', expected);
  let w: { dir: string; remove: () => void };
  let config = '';
  let withCompanions = '';

  // the same command against both builds, compared
  async function same(label: string, args: string[], path = config): Promise<void> {
    const [py, ts] = await Promise.all([
      pythonAgentctl(['--config', path, ...args], { config: path }),
      tsAgentctl(['--config', path, ...args], { config: path }),
    ]);
    p.same(label, seen(py), seen(ts));
  }

  beforeAll(() => {
    w = workdir('parity-agentctl-');
    config = put(join(w.dir, 'cluster.toml'), CLUSTER(join(w.dir, 'data')));
    withCompanions = put(join(w.dir, 'companions.toml'), CLUSTER(join(w.dir, 'data')) + COMPANIONS);
  });
  afterAll(() => {
    w.remove();
    p.finish();
  });

  test(
    'config --json',
    async () => {
      await same('config', ['--json', 'config']);
      await same('config with companions', ['--json', 'config'], withCompanions);
    },
    SLOW,
  );

  test(
    'listings',
    async () => {
      await same('agent list', ['--json', 'agent', 'list']);
      await same('secret list', ['--json', 'secret', 'list']);
      await same('backup list', ['--json', 'backup', 'list']);
    },
    SLOW,
  );

  test(
    'every config mistake is named the same way',
    async () => {
      for (const [label, extra] of MISTAKES) {
        const path = put(
          join(w.dir, `${label.replace(/[^a-z0-9]+/g, '-')}.toml`),
          CLUSTER(join(w.dir, 'data')) + extra,
        );
        await same(label, ['--json', 'config'], path);
      }
    },
    4 * SLOW,
  );

  test(
    'argument errors',
    async () => {
      await same('unknown command', ['bogus']);
      await same('unknown action', ['agent', 'bogus']);
      await same('missing action', ['secret']);
      await same('unknown flag', ['agent', 'list', '--bogus']);
      await same('extra argument', ['agent', 'remove', 'omar', 'more']);
      await same('missing argument', ['agent', 'remove']);
      await same('invalid choice of a flag', ['companion', 'create', 'sara', 'h', '--app', 'irc']);
    },
    SLOW,
  );

  test(
    'rendered files',
    async () => {
      const [py, ts] = await rendered(withCompanions);
      p.same('rendered', py, ts);
    },
    SLOW,
  );
});
