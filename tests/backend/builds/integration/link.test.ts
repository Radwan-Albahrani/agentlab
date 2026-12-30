// Shared builds through a real link in one process: three agents of two people, each with its Accounts side on a real
// HTTP server, Docket dialling them and moving the files, and the `shared-build` command in front.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { client } from '@agentlab/core';
import { agentBuilds } from '@agentlab/core/builds';
import { LINK_PATH } from '@agentlab/core/docket-link';
import { useContracts } from '@agentlab/platform/rpc/fastify';
import { Context, Effect, Exit, Layer, Scope } from 'effect';
import Fastify from 'fastify';
import { AgentCtx } from '#backend/src/core/agent-ctx.ts';
import { Runner } from '#backend/src/core/runner.ts';
import {
  AgentLinkAgentClient,
  AgentLinkEndpointController,
  AgentLinkService,
} from '#backend/src/features/agent-link/index.ts';
import {
  BuildsAgentLayer,
  BuildsCli,
  BuildsController,
  BuildsLink,
  BuildsService,
} from '#backend/src/features/builds/index.ts';
import { testCtx } from '#tests/support/accounts/agent.ts';
import { world, type World } from '#tests/backend/support/docket/helpers.ts';
import { clusterOf } from '#tests/backend/support/docket/memory.ts';

const PEOPLE: [string, string][] = [
  ['sam', 'sam@example.com'],
  ['sam-two', 'sam@example.com'],
  ['alex', 'alex@example.com'],
];
const KEY = 'a1'.repeat(32);
const OTHER_KEY = 'b2'.repeat(32);
const REPO = 'acme/api';

const root = mkdtempSync(join(tmpdir(), 'shared-builds-'));
const store = join(root, 'store');
const secrets = join(root, 'secrets');
const closers: (() => unknown)[] = [];

interface Proxy {
  url: string;
  // drops both ends once this many bytes went through, or (stall) lets no more through
  cut: { after: number; stall: boolean } | undefined;
  through: number;
  // breaks every connection now
  drop: () => void;
}

// Stands between Docket and one agent's door, to break a transfer half-way.
async function proxyTo(port: number): Promise<Proxy> {
  const sockets = new Set<Socket>();
  const proxy: Proxy = {
    url: '',
    cut: undefined,
    through: 0,
    drop: () => {
      for (const s of sockets) s.destroy();
    },
  };
  const server: Server = createServer((from) => {
    const to = connect(port, '127.0.0.1');
    for (const [a, b] of [
      [from, to],
      [to, from],
    ] as const) {
      sockets.add(a);
      a.on('data', (chunk) => {
        proxy.through += chunk.length;
        if (proxy.cut && proxy.through > proxy.cut.after) {
          if (proxy.cut.stall) a.pause();
          else {
            proxy.cut = undefined; // one blip: what comes after goes through
            from.destroy();
            to.destroy();
          }
          return;
        }
        if (!b.write(chunk)) {
          a.pause();
          b.once('drain', () => a.resume());
        }
      });
      a.on('end', () => b.end());
      a.on('error', () => b.destroy());
      a.on('close', () => sockets.delete(a));
    }
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port: at } = server.address() as { port: number };
  proxy.url = `http://127.0.0.1:${at}`;
  closers.push(() => {
    proxy.drop();
    server.close();
  });
  return proxy;
}

interface Agent {
  id: string;
  port: number;
  door: Proxy;
}

// One agent's Accounts app as far as shared builds go: the command's routes, the link's door and Docket's end of it.
async function agentUp(id: string, owner: string): Promise<Agent> {
  const ctx = testCtx({ agentId: id, owner });
  mkdirSync(dirname(ctx.paths.docketLinkKey), { recursive: true });
  writeFileSync(ctx.paths.docketLinkKey, `key-${id}\n`);
  writeFileSync(join(secrets, 'links', `${id}.key`), `key-${id}\n`);
  const buildsLink = Layer.effect(
    BuildsLink,
    Effect.map(AgentLinkAgentClient, ({ link }) => ({ client: () => link.client })),
  );
  const layer = Layer.mergeAll(
    AgentLinkEndpointController.layer,
    BuildsAgentLayer.pipe(Layer.provide(buildsLink)),
  ).pipe(
    Layer.provideMerge(AgentLinkAgentClient.layer),
    Layer.provideMerge(Layer.mergeAll(AgentCtx.layer(ctx), Runner.layer(Effect))),
  );
  const scope = Scope.makeUnsafe();
  const services = await Effect.runPromise(Layer.buildWithScope(layer, scope));
  const { link } = Context.get(services, AgentLinkAgentClient);
  link.handlers = { hello: () => Promise.resolve({ agent: id }) } as unknown as NonNullable<typeof link.handlers>;
  const app = Fastify();
  useContracts(app);
  const builds = Context.get(services, BuildsController);
  builds.routes(app);
  await Effect.runPromise(Context.get(services, AgentLinkEndpointController).routes(app, link));
  builds.door(app);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.server.address() as { port: number }).port;
  closers.push(
    () => Effect.runPromise(Scope.close(scope, Exit.void)),
    () => app.close(),
    () => {
      rmSync(ctx.env.home, { recursive: true, force: true });
    },
  );
  return { id, port, door: await proxyTo(port) };
}

let w: World;
const agents: Record<string, Agent> = {};

async function until(ok: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('timed out');
    await Bun.sleep(20);
  }
}

const links = () => Context.get(w.services, AgentLinkService);
function doorOf(id: string): Proxy {
  const agent = agents[id];
  if (!agent) throw new Error(`no agent ${id}`);
  return agent.door;
}
const allLive = () => until(() => PEOPLE.every(([id]) => links().states()[id] === 'live'));
const stored = () => Context.get(w.services, BuildsService);

beforeAll(async () => {
  mkdirSync(join(secrets, 'links'), { recursive: true });
  w = world(
    clusterOf(PEOPLE),
    undefined,
    { secrets, url: (a) => `ws://127.0.0.1:${agents[a.id]?.port}${LINK_PATH}`, timeoutMs: 10_000 },
    { dir: store, secrets, url: (a) => agents[a.id]?.door.url ?? 'http://127.0.0.1:9' },
  );
  for (const [id, owner] of PEOPLE) agents[id] = await agentUp(id, owner);
  await Effect.runPromise(stored().start);
  links().sync(w.ctx.cluster());
  await allLive();
});

// each test starts on an empty store with the default setting
afterEach(async () => {
  for (const a of Object.values(agents)) a.door.cut = undefined;
  w.cluster.value = {
    ...w.cluster.value,
    builds: { ...w.cluster.value.builds, share: 'person', max_size: '', max_file: '1G' },
  };
  for (const agent of ['sam', 'alex']) for (const key of [KEY, OTHER_KEY]) await drop(agent, key);
});

afterAll(async () => {
  links().stop();
  await Effect.runPromise(stored().close);
  for (const close of closers.toReversed()) await close();
  rmSync(root, { recursive: true, force: true });
});

let files = 0;
async function fileOf(size: number): Promise<{ path: string; sha256: string }> {
  const path = join(root, `file-${++files}.apk`);
  const hash = createHash('sha256');
  const to = await open(path, 'w');
  for (let left = size; left > 0;) {
    const chunk = randomBytes(Math.min(left, 1024 * 1024));
    hash.update(chunk);
    await to.write(chunk);
    left -= chunk.length;
  }
  await to.close();
  return { path, sha256: hash.digest('hex') };
}

async function hashOf(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of Bun.file(path).stream()) hash.update(chunk);
  return hash.digest('hex');
}

// How far this process has read the open file `path` (0: it isn't open).
function readTo(path: string): number {
  for (const fd of readdirSync('/proc/self/fd')) {
    try {
      if (readlinkSync(`/proc/self/fd/${fd}`) !== path) continue;
      return Number(/^pos:\s+(\d+)/.exec(readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'))?.[1] ?? 0);
    } catch {
      // closed since it was listed
    }
  }
  return 0;
}

// `shared-build <args>` in a chat of `agent`.
async function command(agent: string, args: string[], thread = 'chat-1') {
  let said = '';
  const calls = client(agentBuilds, {
    base: `http://127.0.0.1:${agents[agent]?.port}`,
    timeoutMs: 120_000,
    fetch: ((url: string, init: RequestInit) => fetch(url, { ...init, timeout: false } as RequestInit)) as typeof fetch,
  });
  const write = (t: string) => {
    said += t;
  };
  const code = await Effect.runPromise(
    BuildsCli.use((cli) => cli.run(args, { cwd: root, thread, out: write, err: write, calls, pollMs: 20 })).pipe(
      Effect.provide(BuildsCli.layer),
    ),
  );
  return { code, said: said.trim() };
}

const get = (agent: string, key: string, out: string, ...more: string[]) =>
  command(agent, ['get', key, '-o', out, '--repo', REPO, ...more]);
const put = (agent: string, key: string, path: string, ...more: string[]) =>
  command(agent, ['put', key, path, '--repo', REPO, ...more]);
const drop = (agent: string, key: string) => command(agent, ['drop', key, '--repo', REPO]);
const leftovers = () => [...readdirSync(store), ...readdirSync(root)].filter((n) => n.endsWith('.part'));

describe('shared builds through the link', () => {
  test('one person’s agents share; another person sees nothing until everyone may', async () => {
    const file = await fileOf(300_000);
    expect(await put('sam', KEY, file.path, '--note', 'debug x86_64')).toMatchObject({ code: 0 });
    expect((await put('sam-two', KEY, file.path)).said).toBe('Already there: nothing changed.');

    const out = join(root, 'got.apk');
    expect(await get('sam-two', KEY, out)).toMatchObject({ code: 0 });
    expect(await hashOf(out)).toBe(file.sha256);

    // a miss looks the same whether or not somebody else has it
    const held = await get('alex', KEY, join(root, 'no.apk'));
    const nobody = await get('alex', OTHER_KEY, join(root, 'no.apk'));
    expect(held.code).toBe(3);
    expect(held).toEqual(nobody);
    expect(existsSync(join(root, 'no.apk'))).toBe(false);
    expect((await command('alex', ['list'])).said).not.toContain('acme');
    expect((await drop('alex', KEY)).code).toBe(3);

    w.cluster.value = {
      ...w.cluster.value,
      builds: { ...w.cluster.value.builds, share: 'everyone', max_size: '', max_file: '1G' },
    };
    const theirs = await get('alex', KEY, join(root, 'theirs.apk'));
    expect(theirs.code).toBe(0);
    expect(theirs.said).toContain('sam@example.com');
    expect(await hashOf(join(root, 'theirs.apk'))).toBe(file.sha256);
    expect((await command('alex', ['list'])).said).not.toContain('acme');
    expect((await drop('alex', KEY)).code).toBe(3); // only its own person removes it

    w.cluster.value = {
      ...w.cluster.value,
      builds: { ...w.cluster.value.builds, share: 'off', max_size: '', max_file: '1G' },
    };
    for (const run of [get('sam', KEY, out), put('sam', KEY, file.path), command('sam', ['list']), drop('sam', KEY)])
      expect(await run).toEqual({ code: 5, said: 'Shared builds are turned off by the admin.' });

    w.cluster.value = {
      ...w.cluster.value,
      builds: { ...w.cluster.value.builds, share: 'person', max_size: '', max_file: '1G' },
    };
    expect((await command('sam', ['list'])).said).toContain('acme/api');
    expect((await drop('sam-two', KEY)).code).toBe(0);
    expect((await get('sam', KEY, out)).code).toBe(3);
    expect(readdirSync(store)).toEqual([]);
  });

  test('a claim is one chat’s: the others are told, can wait, and get the build once it is in', async () => {
    const file = await fileOf(10_000);
    const askers = await Promise.all([
      command('sam', ['get', KEY, '-o', join(root, 'c1'), '--repo', REPO, '--claim'], 'chat-1'),
      command('sam', ['get', KEY, '-o', join(root, 'c2'), '--repo', REPO, '--claim'], 'chat-2'),
      command('sam-two', ['get', KEY, '-o', join(root, 'c3'), '--repo', REPO, '--claim'], 'chat-1'),
    ]);
    expect(askers.map((a) => a.code).sort((a, b) => a - b)).toEqual([3, 4, 4]);
    // a chat that asked for no claim: any of the three may hold it
    const wait = ['get', KEY, '-o', join(root, 'waited'), '--repo', REPO, '--wait', '1'];
    const waiting = command('sam-two', wait, 'chat-3');
    await Bun.sleep(100);
    expect((await put('sam', KEY, file.path)).code).toBe(0);
    expect((await waiting).code).toBe(0);
    expect(await hashOf(join(root, 'waited'))).toBe(file.sha256);
    await drop('sam', KEY);
  });

  test('a big file arrives unchanged, and a side that stops taking stops the other from reading on', async () => {
    const size = 100 * 1024 * 1024;
    const file = await fileOf(size);
    const out = join(root, 'big.out');
    const stall = (agent: string) => {
      const door = doorOf(agent);
      door.through = 0;
      door.cut = { after: 3 * 1024 * 1024, stall: true };
      return door;
    };
    // what the reader of `path` got through once it stands still: only the buffers on the way, never the file
    const readOf = async (path: string, from: Proxy) => {
      let at = -1;
      await until(() => {
        const last = at;
        at = readTo(path);
        return at > 0 && at === last;
      });
      from.cut = undefined;
      from.drop();
      return at;
    };
    const near = 32 * 1024 * 1024;

    const door = stall('sam');
    const putting = put('sam', KEY, file.path);
    await until(() => door.through > 3 * 1024 * 1024);
    expect(await readOf(file.path, door)).toBeLessThan(near);
    expect((await putting).code).toBe(1);
    expect((await put('sam', KEY, file.path)).code).toBe(0);

    const second = stall('sam-two');
    const getting = get('sam-two', KEY, out);
    await until(() => second.through > 3 * 1024 * 1024);
    expect(await readOf(join(store, readdirSync(store)[0] ?? ''), second)).toBeLessThan(near);
    expect((await getting).code).toBe(1);
    expect((await get('sam-two', KEY, out)).code).toBe(0);
    expect(await hashOf(out)).toBe(file.sha256);
    rmSync(out);
    rmSync(file.path);
  });

  test('a transfer cut half-way leaves nothing, in and out, and runs again', async () => {
    const file = await fileOf(8 * 1024 * 1024);
    const cut = (agent: string) => {
      const door = doorOf(agent);
      door.through = 0;
      door.cut = { after: 3 * 1024 * 1024, stall: false };
      return door;
    };
    const door = cut('sam');
    expect((await put('sam', KEY, file.path)).code).toBe(1);
    await until(() => leftovers().length === 0);
    expect(readdirSync(store)).toEqual([]);
    door.cut = undefined;
    expect((await put('sam', KEY, file.path)).code).toBe(0);

    const out = join(root, 'cut.out');
    const second = cut('sam-two');
    expect((await get('sam-two', KEY, out)).code).toBe(1);
    await until(() => leftovers().length === 0);
    expect(existsSync(out)).toBe(false);
    second.cut = undefined;
    expect((await get('sam-two', KEY, out)).code).toBe(0);
    expect(await hashOf(out)).toBe(file.sha256);
    await drop('sam', KEY);
  });

  test('a Docket restart during a transfer says so, leaves nothing, and it runs again', async () => {
    const file = await fileOf(8 * 1024 * 1024);
    const door = doorOf('sam');
    door.through = 0;
    door.cut = { after: 3 * 1024 * 1024, stall: true };
    const running = put('sam', KEY, file.path);
    await until(() => door.through > 3 * 1024 * 1024);
    links().stop();
    await Effect.runPromise(stored().close);
    const answer = await running;
    expect(answer).toEqual({ code: 1, said: 'shared-build: Docket restarted during the transfer: run it again' });
    door.cut = undefined;
    await until(() => leftovers().length === 0);
    await Effect.runPromise(stored().start);
    expect(readdirSync(store)).toEqual([]);
    links().sync(w.ctx.cluster());
    await allLive();
    expect((await put('sam', KEY, file.path)).code).toBe(0);
    await drop('sam', KEY);
  });

  test('two different files move at once', async () => {
    const [one, two] = [await fileOf(5 * 1024 * 1024), await fileOf(6 * 1024 * 1024)];
    const puts = await Promise.all([put('sam', KEY, one.path), put('alex', OTHER_KEY, two.path)]);
    expect(puts.map((p) => p.code)).toEqual([0, 0]);
    const gets = await Promise.all([
      get('sam-two', KEY, join(root, 'one.out')),
      get('alex', OTHER_KEY, join(root, 'two.out')),
    ]);
    expect(gets.map((g) => g.code)).toEqual([0, 0]);
    expect(await hashOf(join(root, 'one.out'))).toBe(one.sha256);
    expect(await hashOf(join(root, 'two.out'))).toBe(two.sha256);
    await drop('sam', KEY);
    await drop('alex', OTHER_KEY);
  });

  test('what is no file to hand in is refused', async () => {
    const empty = join(root, 'empty');
    writeFileSync(empty, '');
    const link = join(root, 'link');
    const file = await fileOf(2000);
    await Bun.$`ln -s ${file.path} ${link}`.quiet();
    expect((await put('sam', KEY, empty)).said).toContain('is empty');
    expect((await put('sam', KEY, link)).said).toContain('symlink');
    expect((await put('sam', KEY, root)).code).toBe(1);
    w.cluster.value = {
      ...w.cluster.value,
      builds: { ...w.cluster.value.builds, share: 'person', max_size: '', max_file: '1k' },
    };
    expect((await put('sam', KEY, file.path)).said).toContain('at most');
    expect(readdirSync(store)).toEqual([]);
  });
});
