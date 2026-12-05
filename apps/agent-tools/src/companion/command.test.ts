import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { SECRETS } from '@agentlab/cluster';
import type { Companion } from '@agentlab/contracts/accounts';
import { READ_TOOLS, TOOLS } from '@agentlab/docket';
import { REQUESTS_DIR, RESULTS_DIR } from '@agentlab/requests';
import { Command, Exit, options, run, SLACK_MANIFEST, SLACK_NEW_APP, type Deps, type Records } from './command.ts';
import { accountsRecords } from './records.ts';

let home = '';
let out: string[] = [];
let err: string[] = [];
let stdin = '';
let spawned: { cmd: string[]; cwd: string | undefined }[] = [];
let store: FakeAccounts;

// The Accounts app's records as the command sees them: what it keeps and the checks it makes on a save.
class FakeAccounts implements Records {
  rows: Companion[] = [];
  live: string;
  constructor(live: string) {
    this.live = live;
  }
  list(): ReturnType<Records['list']> {
    let live: unknown = [];
    try {
      live = JSON.parse(readFileSync(this.live, 'utf8'));
    } catch {
      live = [];
    }
    const apps = new Map<string, string[]>();
    for (const x of Array.isArray(live) ? (live as unknown[]) : []) {
      if (typeof x === 'object' && x !== null && 'name' in x) {
        const entry = x as { name: string; apps?: string[] };
        apps.set(entry.name, entry.apps ?? ['slack']);
      } else if (typeof x === 'string') apps.set(x, ['slack']);
    }
    return Promise.resolve({
      companions: this.rows.map((p) => ({ ...p, apps: p.container ? (apps.get(p.container) ?? []) : [] })),
      connectors: [{ name: 'sentry', what: 'Errors' }],
      own: [...TOOLS],
    });
  }
  save(values: Parameters<Records['save']>[0]): ReturnType<Records['save']> {
    const old = values.id ? this.rows.find((p) => p.id === values.id) : undefined;
    const p: Companion = old ?? {
      id: `c${this.rows.length + 1}`,
      name: '',
      handle: '',
      role: '',
      prompt: '',
      model: 'default',
      tools: [],
      connectors: [],
      color: '#5e6ad2',
      container: '',
      created: 1,
    };
    const tools = values.tools ?? p.tools;
    if (tools.some((t) => !(TOOLS as readonly string[]).includes(t))) throw new Exit('companion: Unknown tool.');
    const container = values.container ?? p.container;
    if (container && this.rows.some((q) => q.container === container && q.id !== p.id)) {
      throw new Exit('companion: Not a companion bot of yours, or another companion has it.');
    }
    const kept: Companion = {
      ...p,
      name: values.name ?? p.name,
      handle: values.handle ?? p.handle,
      role: values.role ?? p.role,
      prompt: values.prompt ?? p.prompt,
      model: values.model === 'fast' ? 'fast' : p.model,
      tools: TOOLS.filter((t) => tools.includes(t)),
      connectors: values.connectors ?? p.connectors,
      container,
    };
    this.rows = old ? this.rows.map((q) => (q.id === kept.id ? kept : q)) : [...this.rows, kept];
    return Promise.resolve(kept);
  }
  remove(id: string): Promise<void> {
    this.rows = this.rows.filter((p) => p.id !== id);
    return Promise.resolve();
  }
  byHandle(handle: string): Companion | undefined {
    return this.rows.find((p) => p.handle === handle);
  }
}

const live = (): string => join(home, 'companions.json');
function setLive(value: unknown): void {
  writeFileSync(live(), JSON.stringify(value));
}

function deps(): Deps {
  return {
    home,
    live: live(),
    code: join(home, 'code'),
    state: join(home, 'state'),
    records: store,
    secrets: SECRETS,
    waitS: 15, // generous: a busy box can starve the fake watcher
    createWaitS: 15,
    readStdin: () => Promise.resolve(stdin),
    stdinIsTTY: false,
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    spawn: (cmd, cwd) => {
      spawned.push({ cmd, cwd });
      return Promise.resolve(0);
    },
    now: () => Date.now() / 1000,
  };
}

const cmd = (): Command => new Command(deps());
const companion = (argv: string[]): Promise<number> => run(cmd(), argv, (t) => err.push(t));
const printed = (): string => out.join('');

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'companion-'));
  out = [];
  err = [];
  stdin = '';
  spawned = [];
  store = new FakeAccounts(join(home, 'companions.json'));
  setLive(['helper', 'bad/name', 'other']);
  mkdirSync(join(home, RESULTS_DIR), { recursive: true });
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

interface Seen {
  mode?: number;
  request?: Record<string, unknown>;
}

// The host's watcher: takes the next request, notes its mode and contents, answers it.
function watcher(answer: { ok: boolean; message?: string }, seen: Seen = {}): Seen {
  const dir = join(home, REQUESTS_DIR);
  const poll = setInterval(() => {
    const file = existsSync(dir) ? readdirSync(dir).find((f) => f.endsWith('.json')) : undefined;
    if (!file) return;
    clearInterval(poll);
    const path = join(dir, file);
    seen.mode = statSync(path).mode & 0o777;
    const request = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    seen.request = request;
    rmSync(path);
    const result = {
      id: request['id'],
      action: request['action'],
      companion: request['companion'],
      ok: answer.ok,
      message: answer.message ?? '',
      at: Date.now(),
    };
    writeFileSync(join(home, RESULTS_DIR, file), JSON.stringify(result));
  }, 20);
  return seen;
}

// What the request asked, without its id and time.
function asked(seen: Seen): Record<string, unknown> {
  const { id: _id, at: _at, ...rest } = seen.request ?? {};
  return rest;
}

test('names come from the live list, and none without it', async () => {
  expect(
    (await new Command(deps()).main(['list']).then(() => printed())).split('\n').filter((l) => l.startsWith('helper')),
  ).toHaveLength(1);
  setLive([{ name: 'scout' }, 'helper']);
  out = [];
  await companion(['list']);
  expect(printed()).toContain('scout: no status yet');
  expect(await companion(['status', '../etc'])).toBe(1);
  rmSync(live());
  out = [];
  await companion(['list']);
  expect(printed()).toContain('No companions belong to this agent yet');
});

test('restart writes the request and prints the answer', async () => {
  const seen = watcher({ ok: true, message: 'running' });
  expect(await companion(['restart', 'helper'])).toBe(0);
  expect(printed()).toContain('"message": "running"');
  expect(asked(seen)).toEqual({ companion: 'helper', action: 'restart' });
  expect(printed()).toContain('companion status helper');
});

test('a failed action exits non-zero, and silence times out with the request left queued', async () => {
  watcher({ ok: false, message: 'no such container' });
  expect(await companion(['stop', 'helper'])).toBe(1);
  expect(err.join('')).toContain('no such container');
  const quiet = new Command({ ...deps(), waitS: 0.3 });
  expect(await run(quiet, ['stop', 'helper'], (t) => err.push(t))).toBe(1);
  expect(err.join('')).toContain('the request stays queued');
  expect(readdirSync(join(home, REQUESTS_DIR))).toHaveLength(1);
});

test('a secret comes from stdin in a private file, and is dropped if unanswered', async () => {
  stdin = 'xoxb-example\n';
  const seen = watcher({ ok: true });
  expect(await companion(['secret', 'helper', 'bot-token.txt'])).toBe(0);
  expect(seen.mode).toBe(0o600);
  expect(asked(seen)).toEqual({ companion: 'helper', action: 'secret', key: 'bot-token.txt', value: 'xoxb-example' });
  stdin = 'xapp-1';
  const quiet = new Command({ ...deps(), waitS: 0.3 });
  expect(await run(quiet, ['secret', 'helper', 'app-token.txt'], (t) => err.push(t))).toBe(1);
  expect(readdirSync(join(home, REQUESTS_DIR))).toEqual([]); // the value is not left on disk
  expect(await companion(['secret', 'helper', '../../etc/passwd'])).toBe(1);
  stdin = '  \n';
  expect(await companion(['secret', 'helper', 'bot-token.txt'])).toBe(1);
  expect(err.join('')).toContain('empty value');
});

test("secrets are checked against the companion's apps", async () => {
  setLive([
    { name: 'helper', apps: ['slack'] },
    { name: 'tg', apps: ['telegram'] },
    { name: 'both', apps: ['telegram', 'slack'] },
    { name: 'bare' },
  ]);
  stdin = '123456:ABC-example\n';
  const seen = watcher({ ok: true });
  expect(await companion(['secret', 'tg', 'telegram-bot-token.txt'])).toBe(0);
  expect(asked(seen)).toMatchObject({ key: 'telegram-bot-token.txt', value: '123456:ABC-example' });
  for (const key of ['app-token.txt', 'user-token.txt', 'bot-token.txt']) {
    stdin = 'x';
    err = [];
    expect(await companion(['secret', 'tg', key])).toBe(1);
    expect(err.join('')).toContain('not a secret of tg on telegram');
  }
  // each app's own secrets, app by app, then the shared ones
  const slack = ['owner.txt', 'bot-token.txt', 'app-token.txt', 'user-token.txt'];
  const telegram = ['telegram-owner.txt', 'telegram-bot-token.txt'];
  const shared = ['github-app-id.txt', 'github-app-key.pem', 'work-tools.md'];
  const c = cmd();
  expect(c.secretsOf(['slack'])).toEqual([...slack, ...shared]);
  expect(c.secretsOf(['telegram'])).toEqual([...telegram, ...shared]);
  expect(c.secretsOf(['telegram', 'slack'])).toEqual([...telegram, ...slack, ...shared]);
  expect(c.secretsOf(['telegram'], false)).toEqual(telegram);
  expect(c.secretsOf(['discord'], false)).toEqual(['discord-owner.txt', 'discord-bot-token.txt']);
});

test('a pem key keeps its value as pasted', async () => {
  stdin = '-----BEGIN KEY-----\nabc\n-----END KEY-----\n';
  const seen = watcher({ ok: true });
  expect(await companion(['secret', 'helper', 'github-app-key.pem'])).toBe(0);
  expect(String(asked(seen)['value'])).toContain('-----BEGIN KEY-----\nabc\n-----END KEY-----');
});

test('a Slack and a Telegram companion side by side', async () => {
  setLive([
    { name: 'helper', apps: ['slack'] },
    { name: 'tg', apps: ['telegram'] },
  ]);
  await companion(['list']);
  expect(printed()).toContain('helper');
  expect(printed()).toContain('tg');
  stdin = '123456:ABC-example\n';
  const seenTg = watcher({ ok: true });
  await companion(['secret', 'tg', 'telegram-bot-token.txt']);
  stdin = 'xapp-1\n';
  const seenSlack = watcher({ ok: true });
  await companion(['secret', 'helper', 'app-token.txt']);
  expect(asked(seenTg)).toMatchObject({ companion: 'tg', key: 'telegram-bot-token.txt', value: '123456:ABC-example' });
  expect(asked(seenSlack)).toMatchObject({ companion: 'helper', key: 'app-token.txt', value: 'xapp-1' });
});

test('settings are sent as the object itself', async () => {
  writeFileSync(join(home, 's.json'), '{"mode": "team"}');
  const seen = watcher({ ok: true });
  expect(await companion(['settings', 'helper', `@${join(home, 's.json')}`])).toBe(0);
  expect(asked(seen)).toEqual({ companion: 'helper', action: 'settings', settings: { mode: 'team' } });
  expect(await companion(['settings', 'helper', '[1, 2]'])).toBe(1);
  expect(await companion(['settings', 'helper', '{nope'])).toBe(1);
});

function manifest(name: string, text: string): void {
  mkdirSync(dirname(join(home, 'code', name, SLACK_MANIFEST)), { recursive: true });
  writeFileSync(join(home, 'code', name, SLACK_MANIFEST), text);
}

test('create prints the checkout and a renamed Slack manifest link', async () => {
  manifest(
    'scout',
    '# comment\ndisplay_information:\n  name: Companion\nfeatures:\n  bot_user:\n    display_name: Companion\n' +
      'oauth_config:\n  scopes:\n    bot:\n      - chat:write\n',
  );
  const seen = watcher({ ok: true });
  expect(await companion(['create', 'scout', '--display-name', 'Scout Bot', '--app', 'slack'])).toBe(0);
  expect(asked(seen)).toEqual({ companion: 'scout', action: 'create', displayName: 'Scout Bot', apps: ['slack'] });
  const link = printed()
    .split('\n')
    .find((line) => line.startsWith(SLACK_NEW_APP));
  const yaml = decodeURIComponent((link ?? '').slice(SLACK_NEW_APP.length));
  expect(yaml).toContain('  name: "Scout Bot"');
  expect(yaml).toContain('    display_name: "Scout Bot"');
  expect(yaml).not.toContain('# comment');
  expect(yaml).toContain('- chat:write');
  expect(store.byHandle('scout')?.container).toBe('scout');
});

test('the manifest command gives the link and the YAML to paste', async () => {
  manifest('helper', 'display_information:\n  name: Companion\n');
  expect(await companion(['manifest', 'helper', '--display-name', 'Helper Bot'])).toBe(0);
  expect(
    printed()
      .split('\n')
      .some((line) => line.startsWith(SLACK_NEW_APP)),
  ).toBe(true); // one click
  expect(printed().endsWith('display_information:\n  name: "Helper Bot"\n')).toBe(true); // or paste this
  setLive([{ name: 'helper', apps: ['telegram'] }]);
  expect(await companion(['manifest', 'helper'])).toBe(1);
  expect(err.join('')).toContain('not on Slack');
});

test("create on both apps prints each app's steps", async () => {
  manifest('tg', 'display_information:\n  name: Companion\n');
  const seen = watcher({ ok: true });
  await companion(['create', 'tg', '--display-name', 'Tg Bot', '--app', 'telegram', '--app', 'slack']);
  expect(asked(seen)).toMatchObject({ displayName: 'Tg Bot', apps: ['telegram', 'slack'] });
  for (const part of ['@BotFather', '/newbot', '"Tg Bot"', '/start', 'telegram-bot-token.txt', SLACK_NEW_APP]) {
    expect(printed()).toContain(part);
  }
});

test('create on Discord prints its portal steps and the owner file', async () => {
  const seen = watcher({ ok: true });
  await companion(['create', 'dc', '--display-name', 'Dc Bot', '--app', 'discord']);
  expect(asked(seen)).toMatchObject({ displayName: 'Dc Bot', apps: ['discord'] });
  for (const part of [
    'discord.com/developers',
    '"Dc Bot"',
    'Message Content Intent',
    'Copy User ID',
    'discord-bot-token.txt',
    'discord-owner.txt',
  ]) {
    expect(printed()).toContain(part);
  }
  expect(printed()).not.toContain('@BotFather');
});

test('create refuses bad or taken names and app lists, and asks the host nothing', async () => {
  for (const [name, apps] of [
    ['Bad Name', ['slack']],
    ['a'.repeat(31), ['slack']], // the host's rule: 2-30 characters
    ['x', ['slack']],
    ['helper', ['slack']],
    ['fresh', ['irc']],
    ['fresh', ['slack', 'slack']],
  ] as const) {
    expect(await companion(['create', name, ...apps.flatMap((a) => ['--app', a])])).toBe(1);
  }
  const requests = join(home, REQUESTS_DIR);
  expect(!existsSync(requests) || readdirSync(requests).length === 0).toBe(true);
});

test('connect adds an app and prints its steps; disconnect keeps the last', async () => {
  setLive([{ name: 'helper', apps: ['slack'] }]);
  let seen = watcher({ ok: true });
  expect(await companion(['connect', 'helper', 'telegram'])).toBe(0);
  expect(asked(seen)).toEqual({ companion: 'helper', action: 'connect', app: 'telegram' });
  for (const part of ['@BotFather', 'telegram-owner.txt', 'the app it came from']) expect(printed()).toContain(part);
  for (const argv of [
    ['connect', 'helper', 'slack'],
    ['connect', 'helper', 'irc'],
    ['disconnect', 'helper', 'slack'],
  ]) {
    expect(await companion(argv)).toBe(1);
  }
  setLive([{ name: 'helper', apps: ['slack', 'telegram'] }]);
  seen = watcher({ ok: true });
  expect(await companion(['disconnect', 'helper', 'slack'])).toBe(0);
  expect(asked(seen)).toEqual({ companion: 'helper', action: 'disconnect', app: 'slack' });
});

test('connecting WhatsApp asks for no secret: agentctl makes its bridge keys', async () => {
  setLive([{ name: 'helper', apps: ['slack'] }]);
  watcher({ ok: true });
  expect(await companion(['connect', 'helper', 'whatsapp'])).toBe(0);
  expect(printed()).toContain('linked device');
  expect(printed()).not.toContain('Next: set');
});

test('a companion without apps is a record only, then gets a bot, and goes', async () => {
  writeFileSync(join(home, 'prompt.md'), 'You look for what breaks.');
  const args = ['--display-name', 'QA', '--role', 'Finds bugs', '--prompt', `@${join(home, 'prompt.md')}`];
  expect(await companion(['create', 'qa', ...args, '--model', 'fast'])).toBe(0);
  const requests = join(home, REQUESTS_DIR);
  expect(!existsSync(requests) || readdirSync(requests).length === 0).toBe(true); // no bot asked of the host
  let p = store.byHandle('qa');
  expect([p?.name, p?.role, p?.prompt, p?.model]).toEqual(['QA', 'Finds bugs', 'You look for what breaks.', 'fast']);
  expect(p?.tools).toEqual([...READ_TOOLS]); // reads only, unless told
  expect(p?.container).toBe('');
  expect(printed()).toContain('Mention it on an issue as @qa');
  await companion(['edit', 'qa', '--tools', 'get_issue,comment', '--connectors', 'sentry']);
  p = store.byHandle('qa');
  expect([p?.tools, p?.connectors]).toEqual([['get_issue', 'comment'], ['sentry']]);
  expect(await companion(['edit', 'qa', '--tools', 'merge'])).toBe(1);
  expect(err.join('')).toContain('no tool merge');
  err = [];
  expect(await companion(['restart', 'qa'])).toBe(1);
  expect(err.join('')).toContain('has no apps, so no bot');
  out = [];
  await companion(['list']);
  expect(printed()).toContain('@qa (QA): no apps, T3 chats here · tools: get_issue, comment');
  const seen = watcher({ ok: true });
  expect(await companion(['connect', 'qa', 'telegram'])).toBe(0); // its first app: the same record gets its bot
  expect(asked(seen)).toEqual({ companion: 'qa', action: 'create', displayName: 'QA', apps: ['telegram'] });
  expect(store.byHandle('qa')?.container).toBe('qa');
  expect(printed()).toContain('@BotFather');
  setLive(['helper', { name: 'qa', apps: ['telegram'] }]);
  expect((await store.list()).companions[0]?.apps).toEqual(['telegram']);
  const removed = watcher({ ok: true });
  out = [];
  expect(await companion(['remove', 'qa'])).toBe(0);
  expect(asked(removed)).toEqual({ companion: 'qa', action: 'remove' });
  expect(store.rows).toEqual([]);
  expect(printed()).toContain('Docket no longer asks it');
});

test('an app companion gets its record with its bot, and an older bot gets one by edit', async () => {
  mkdirSync(join(home, 'code', 'scout'), { recursive: true });
  watcher({ ok: true });
  await companion(['create', 'scout', '--app', 'slack', '--role', 'Scouts', '--tools', 'none']);
  expect([store.byHandle('scout')?.container, store.byHandle('scout')?.tools]).toEqual(['scout', []]);
  await companion(['edit', 'helper', '--role', 'Helps']); // a bot from before records: its record is made
  expect([store.byHandle('helper')?.container, store.byHandle('helper')?.role]).toEqual(['helper', 'Helps']);
  out = [];
  await companion(['show', 'helper']);
  expect(printed()).toContain('@helper (Helper, Helps)');
  expect(await companion(['create', 'helper'])).toBe(1);
  expect(err.join('')).toContain('already exists');
});

test('create takes one --app per app, and an unknown flag prints the usage', () => {
  expect(options([])).toMatchObject({ displayName: '', apps: [] }); // no app: no bot
  expect(options(['--app', 'telegram', '--display-name', 'T', '--app', 'slack'])).toMatchObject({
    displayName: 'T',
    apps: ['telegram', 'slack'],
  });
  for (const argv of [['--kind', 'telegram'], ['--chat', 'telegram'], ['--app']]) {
    expect(() => options(argv)).toThrow(Exit);
  }
});

test('the status line', () => {
  mkdirSync(join(home, 'state', 'helper'), { recursive: true });
  writeFileSync(
    join(home, 'state', 'helper', 'status.json'),
    JSON.stringify({ heartbeat: Date.now() / 1000 - 30, error: 'boom' }),
  );
  const line = cmd().oneLine('helper');
  expect(line.startsWith('helper: running · heartbeat 30 s ago')).toBe(true);
  expect(line).toContain('last error: boom');
  expect(cmd().oneLine('other')).toContain('no status yet');
  writeFileSync(
    join(home, 'state', 'helper', 'status.json'),
    JSON.stringify({ state: 'down', at: new Date(Date.now() - 3 * 3600_000).toISOString() }),
  );
  expect(cmd().oneLine('helper')).toBe('helper: down · heartbeat 3 h ago');
  writeFileSync(
    join(home, 'state', 'helper', 'status.json'),
    JSON.stringify({ heartbeat: 0, at: Date.now() / 1000 - 300 }), // no heartbeat yet: the write time says
  );
  expect(cmd().oneLine('helper')).toBe('helper: running · heartbeat 5 min ago');
});

test("show prints the prompt's lines, without one after its last newline", async () => {
  writeFileSync(join(home, 'prompt.md'), 'First line.\nSecond line.\n');
  expect(await companion(['create', 'qa', '--prompt', `@${join(home, 'prompt.md')}`])).toBe(0);
  out = [];
  expect(await companion(['show', 'qa'])).toBe(0);
  expect(printed().endsWith('  prompt:\n    First line.\n    Second line.\n')).toBe(true);
});

test('logs tail the bot log, and test runs bun install then bun test in its checkout', async () => {
  mkdirSync(join(home, 'state', 'helper', 'logs'), { recursive: true });
  writeFileSync(join(home, 'state', 'helper', 'logs', 'companion.log'), 'hi\n');
  expect(await companion(['logs', 'helper', '-f'])).toBe(0);
  expect(spawned[0]?.cmd).toEqual(['tail', '-n', '200', '-F', join(home, 'state', 'helper', 'logs', 'companion.log')]);
  expect(await companion(['logs', 'other'])).toBe(1); // no log yet
  expect(await companion(['test', 'helper'])).toBe(1); // no checkout
  mkdirSync(join(home, 'code', 'helper'), { recursive: true });
  writeFileSync(join(home, 'code', 'helper', 'package.json'), '{}');
  spawned = [];
  expect(await companion(['test', 'helper'])).toBe(0);
  expect(spawned.map((s) => s.cmd.slice(1))).toEqual([['install', '--frozen-lockfile'], ['test']]);
  expect(spawned.every((s) => s.cwd === join(home, 'code', 'helper'))).toBe(true);
});

test('a wrong command prints the usage and exits 2', async () => {
  expect(await companion(['frobnicate'])).toBe(2);
  expect(err.join('')).toContain('companion list');
});

test('the records come from the Accounts app; its refusal and its silence are said as such', async () => {
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const path = new URL(req.url).pathname;
      if (path === '/api/companions') return Response.json({ companions: [], connectors: [], own: [...READ_TOOLS] });
      if (path === '/api/companions/save') {
        const body = (await req.json()) as { handle?: string };
        if (body.handle === 'taken') return Response.json({ error: '@taken is taken.' }, { status: 400 });
      }
      return Response.json({ error: 'not found' }, { status: 404 });
    },
  });
  const url = `http://127.0.0.1:${server.port}`;
  try {
    const records = accountsRecords(url);
    expect((await records.list()).own).toEqual([...READ_TOOLS]);
    expect(await failure(records.save({ handle: 'taken' }))).toBe('companion: @taken is taken.');
  } finally {
    await server.stop(true);
  }
  // the same port, now closed: a refused connection (a fixed port may hang rather than refuse on WSL's network)
  expect(await failure(accountsRecords(url).list())).toContain('the Accounts app does not answer');
});

// The message an Exit carries, from a call that must fail.
async function failure(call: Promise<unknown>): Promise<string> {
  try {
    await call;
  } catch (error) {
    if (error instanceof Exit) return error.message;
    throw error;
  }
  throw new Error('the call did not fail');
}
