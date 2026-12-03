// The switch from the Python Accounts app to the TS one on the same agent home: the Python modules leave their files
// (the owner's env vars, connectors and their sign-ins, code mode, companions and their Docket tools, a companion
// chat's grant, the resumer's nudges, the onboarding mark, the bridge and docket-mcp keys, the account pool), the
// Python app answers from them, then the TS app starts on that home and must answer the same: nothing lost, no key
// changed, nobody signing in again. A second start of the TS app changes nothing more.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { PORT as TS_PORT } from '@agentlab/contracts/accounts';
import { RELAY_URL, THREAD_HEADER } from '@agentlab/contracts/mcp';
import expected from '../expected-diffs/accounts.ts';
import {
  PYTHON,
  REPO,
  describeParity,
  fakeT3,
  freePort,
  omit,
  parity,
  pythonAccounts,
  runCommand,
  tsService,
  workdir,
  type FakeT3,
  type Service,
} from '../src/index.ts';

const BRIDGE_KEY = 'bridge-secret-123';

// Run with the image's own modules, as the Python app would have left the home.
const PRODUCE = String.raw`
import hashlib, json, os, sys
sys.path.insert(0, '.')
import util, envfile, connectors, docket, resumer, onboarding, docketmcp, pool
home = os.environ['HOME']
now = float(sys.argv[1])
envfile.apply('set', {'key': 'API_TOKEN', 'value': "it's $HOME and \"quoted\" "})
envfile.apply('import', {'text': 'export SHORT=abc\nLONG="sk-1234567890"\n'})
os.makedirs(os.path.join(home, '.codex'), exist_ok=True)
connectors.save({
    'github': {'url': connectors.GITHUB_MCP, 'header': 'Bearer ghp_parity', 'who': '@sara'},
    'acme': {'url': 'https://mcp.acme.dev/mcp', 'shared': True, 'command': connectors.MCP_REMOTE},
})
key = hashlib.md5(b'https://mcp.acme.dev/mcp').hexdigest()
util.write_atomic(os.path.join(connectors.MCP_AUTH, 'mcp-remote-0.1.29', key + '_tokens.json'), '{"access_token": "x"}', 0o600)
util.write_atomic(os.path.join(home, '.config', 'agent', 'settings.json'), json.dumps({'code_mode': True}, indent=1))
maya = docket.save_persona({'name': 'Maya', 'handle': 'maya', 'role': 'triager', 'prompt': 'Keep the board tidy.',
                            'tools': ['search_issues', 'get_issue', 'update_issue'], 'model': 'fast', 'container': 'leafy'})
docket.set_settings({'mcp_tools': ['search_issues', 'get_issue', 'comment']})
docket.grant('thread-maya', maya['id'])
stopped = json.loads(sys.argv[2])
resumer.tick(now, lambda: stopped + [
    {'run': 'thread-d:turn-1', 'thread': 'thread-d', 'title': 'D', 'stopped': now - 900, 'resets_at': now - 120}],
    lambda t: (t == 'thread-d', '' if t == 'thread-d' else 'T3 is down'))
onboarding._signed_in = lambda flow: True
onboarding.finish()
util.write_atomic(os.path.join(home, '.config', 'agent', 'bridge-key'), '${BRIDGE_KEY}\n', 0o600)
mcp_key = docketmcp.key()
config, _ = pool.seed_config({'accounts': [{'name': 'work', 'type': 'oauth', 'token': 'sk-ant-x'}]})
pool._write_json(pool.CONFIG, config)
print(json.dumps({
    'env': envfile.load(), 'masked': envfile.masked(),
    'connectors': {k: {'added': v['added'], 'ready': v['added'] and connectors.signed_in(k)}
                   for k, v in connectors.servers().items()},
    'companions': docket.personas(), 'own': docket.settings()['mcp_tools'],
    'nudges': {n['run']: n for n in resumer.listing(now)}, 'mcpKey': mcp_key,
    'codeMode': True, 'pool': pool.accounts(),
}))
`;

// What must come through the switch byte for byte, with its mode.
const KEPT = [
  '.config/agent/bridge-key',
  '.config/agent/docket-mcp-key',
  '.config/agent/env',
  '.config/agent/mcp.json',
  '.config/agent/companions.json',
  '.config/agent/onboarded',
  '.config/teamclaude.json',
  '.codex/config.toml',
  '.mcp-auth/mcp-remote-0.1.29/bb7bf76055abb5eed2a4d758b496493d_tokens.json',
];

type Json = Record<string, unknown>;

function files(home: string): Record<string, { text: string; mode: string }> {
  const out: Record<string, { text: string; mode: string }> = {};
  for (const f of KEPT) {
    const path = join(home, f);
    out[f] = existsSync(path)
      ? { text: readFileSync(path, 'utf8'), mode: (statSync(path).mode & 0o777).toString(8) }
      : { text: '<missing>', mode: '' };
  }
  return out;
}

// A connection per request: the Python app's HTTP/1.0 server closes each one after its answer.
async function get(base: string, path: string): Promise<Json> {
  const res = await fetch(`${base}${path}`, { keepalive: false, headers: { connection: 'close' } });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return (await res.json()) as Json;
}

async function sendStatus(base: string, key: string): Promise<number> {
  const res = await fetch(`${base}/api/t3/send`, {
    method: 'POST',
    keepalive: false,
    headers: { 'content-type': 'application/json', 'x-agent-key': key, connection: 'close' },
    body: JSON.stringify({ thread: 'thread-a', message: 'hi' }),
  });
  await res.body?.cancel();
  return res.status;
}

describeParity('accounts', () => {
  const p = parity('accounts', expected);
  const w = workdir('parity-accounts-');
  const home = join(w.dir, 'home');
  const workspace = join(w.dir, 'workspace'); // where chats start (the agent's /workspace)
  mkdirSync(workspace);
  const agent = { AGENT_ID: 'sara', AGENT_OWNER: 'sara@example.com', AGENT_WORKSPACE: workspace };
  const now = Math.floor(Date.now() / 1000);
  // the chats a usage limit stops now: A resets in an hour, B never said when, C was due and T3 refused it
  const stopped = [
    { run: 'thread-a:turn-1', thread: 'thread-a', title: 'A', stopped: now - 100, resets_at: now + 3600 },
    { run: 'thread-b:turn-1', thread: 'thread-b', title: 'B', stopped: now - 100, resets_at: null },
    { run: 'thread-c:turn-1', thread: 'thread-c', title: 'C', stopped: now - 900, resets_at: now - 120 },
  ];
  let t3: FakeT3;
  let produced: Json;
  let before: ReturnType<typeof files>;
  const python: Record<string, unknown> = {};
  const services: Service[] = [];
  const tsEnv = (): Record<string, string> => ({
    ...t3.env,
    ...agent,
    HOME: home,
    ACCOUNTS_BIND: '127.0.0.1',
    AGENTLAB_QUEUE: process.env['AGENTLAB_TEST_QUEUE'] ?? '',
  });
  const startTs = async (): Promise<Service> => {
    const s = await tsService('accounts', {
      entry: 'apps/accounts/src/main.ts',
      env: tsEnv(),
      ready: { url: `http://127.0.0.1:${TS_PORT}/health` },
      timeoutMs: 60_000,
    });
    services.push(s);
    return s;
  };

  beforeAll(async () => {
    t3 = fakeT3();
    t3.cli('agent-t3', ['limited'], { stdout: stopped });
    t3.cli('t3', ['thread', 'send'], { stdout: { ok: true } });
    const made = await runCommand({
      cmd: [PYTHON, '-c', PRODUCE, String(now), JSON.stringify(stopped)],
      cwd: join(REPO, 'image', 'accounts'),
      env: { HOME: home },
    });
    if (made.exit !== 0) throw new Error(`the Python producer failed:\n${made.stdout}${made.stderr}`);
    produced = JSON.parse(made.stdout.trim().split('\n').at(-1) ?? '{}') as Json;
    before = files(home);

    const port = await freePort();
    const py = await pythonAccounts({
      port,
      home,
      env: { ...t3.env, ...agent },
    });
    const base = `http://127.0.0.1:${port}`;
    python['onboarding'] = await get(base, '/api/onboarding');
    python['env'] = Object.fromEntries(
      await Promise.all(
        Object.keys(produced['env'] as Json).map(async (k) => [k, (await get(base, `/api/env/value?k=${k}`))['value']]),
      ),
    );
    try {
      python['bridge'] = { good: await sendStatus(base, BRIDGE_KEY), bad: await sendStatus(base, 'nope') };
    } catch (error) {
      throw new Error(`the Python bridge did not answer: ${String(error)}\n${py.logs()}`, { cause: error });
    }
    await py.stop();
    await startTs();
  }, 120_000);

  afterAll(async () => {
    for (const s of services) await s.stop();
    t3.stop();
    w.remove();
    p.finish();
  });

  const ts = `http://127.0.0.1:${TS_PORT}`;

  test("the owner's env vars, as values and as the page shows them", async () => {
    const values: Json = Object.fromEntries(
      await Promise.all(
        Object.keys(produced['env'] as Json).map(async (k): Promise<[string, unknown]> => [
          k,
          (await get(ts, `/api/env/value?k=${k}`))['value'],
        ]),
      ),
    );
    p.same('env values', python['env'], values);
    p.same('env values from the Python modules', produced['env'], values);
    p.same('env as the page shows it', produced['masked'], (await get(ts, '/api/page'))['env']);
  });

  test('connectors stay added and signed in, code mode stays on, the pool keeps its accounts', async () => {
    const page = await get(ts, '/api/page');
    const conns: Json = Object.fromEntries(
      (page['connectors'] as Json[]).map((c): [string, unknown] => [
        String(c['key']),
        { added: c['added'], ready: c['ready'] },
      ]),
    );
    p.same('connectors', produced['connectors'], conns);
    p.same('code mode', produced['codeMode'], page['codeMode']);
    const pool = ((page['pool'] as Json)['accounts'] as Json[]).map((a) => ({
      name: a['name'],
      provider: a['provider'],
      disabled: a['disabled'],
    }));
    p.same('pool accounts', produced['pool'], pool);
  });

  test("companions keep their ids, roles and tools; the agent's own chats keep theirs", async () => {
    const got = await get(ts, '/api/companions');
    p.same('companions', produced['companions'], omit(got['companions'], ['[*].apps']));
    p.same('own tools', produced['own'], got['own']);
  });

  test('onboarding and the bridge key answer as before', async () => {
    p.same('onboarding', python['onboarding'], await get(ts, '/api/onboarding'));
    p.same('bridge key', python['bridge'], {
      good: await sendStatus(ts, BRIDGE_KEY),
      bad: await sendStatus(ts, 'nope'),
    });
  });

  test('every key, secret and sign-in file is kept as it was, and settings.json only gains the tools', () => {
    p.same('files', before, files(home));
    const settings = JSON.parse(readFileSync(join(home, '.config/agent/settings.json'), 'utf8')) as Json;
    p.same('settings', { code_mode: true }, settings);
  });

  test("the resumer's nudges become resume jobs: none lost, the due one sent", async () => {
    let nudges: Json = {};
    for (let i = 0; i < 100; i++) {
      const listed = (await get(ts, '/api/nudges'))['nudges'] as Json[];
      nudges = Object.fromEntries(listed.map((n): [string, unknown] => [String(n['run']), omit(n, ['at', 'tries'])]));
      if ((nudges['thread-c:turn-1'] as Json | undefined)?.['state'] === 'sent') break;
      await Bun.sleep(100);
    }
    const old = Object.fromEntries(
      Object.entries(produced['nudges'] as Json).map(([run, n]) => [run, omit(n, ['at', 'tries'])]),
    );
    p.same('nudges', old, nudges);
    expect(existsSync(join(home, '.local/state/agent/nudges.json'))).toBe(false);
    expect(existsSync(join(home, '.local/state/agent/accounts/.pre-ts/nudges-to-jobs/nudges.json'))).toBe(true);
  });

  test("the docket-mcp key still opens the agent's Docket tools, and no other key does", async () => {
    const message = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    const ask = (key: string) =>
      fetch(RELAY_URL, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', [THREAD_HEADER]: 'thread-maya' },
        body: JSON.stringify(message),
      });
    expect((await ask('nope')).status).toBe(401);
    const res = await ask(String(produced['mcpKey']));
    expect(res.status).toBe(200);
    expect(JSON.stringify(await res.json())).toContain('Docket is unreachable'); // no Docket service in this run
  });

  test('a second start of the TS app changes nothing more', async () => {
    const record = join(home, '.local/state/agent/accounts/.migrations.json');
    const migrated = readFileSync(record, 'utf8');
    const nudges = (await get(ts, '/api/nudges'))['nudges'];
    const first = services.pop();
    await first?.stop();
    await startTs();
    expect(readFileSync(record, 'utf8')).toBe(migrated);
    expect(files(home)).toEqual(before);
    const again = (await get(ts, '/api/nudges'))['nudges'] as Json[];
    expect(again.map((n) => [n['run'], n['state']])).toEqual((nudges as Json[]).map((n) => [n['run'], n['state']]));
  });
});
