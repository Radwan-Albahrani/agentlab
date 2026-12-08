import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { connect, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listen, Proxy, type Options } from '#agent-tools/src/features/toolbox/utils/docker-on-demand.ts';
import type { Exec } from '#agent-tools/src/features/toolbox/utils/updater.ts';

let dir = '';
let engine: Server | null = null;
let asked: string[][] = [];
let containers = '';

// The engine as supervisord starts it: an echo server that shouts back, and closes its side when the client does.
function startEngine(path: string): void {
  engine = createServer({ allowHalfOpen: true }, (sock) => {
    sock.on('error', () => undefined); // a probe that hangs up at once
    sock.on('data', (d: Buffer) => {
      sock.write(d.toString().toUpperCase());
    });
    sock.on('end', () => {
      sock.end('BYE');
    });
  });
  engine.listen(path);
}

function options(): Options {
  const run: Exec = (cmd) => {
    asked.push([...cmd]);
    if (cmd.at(-2) === 'start' && !engine) startEngine(join(dir, 'dockerd.sock'));
    return Promise.resolve({ code: 0, stdout: cmd[0] === 'docker' ? containers : '' });
  };
  return { socket: join(dir, 'docker.sock'), engine: join(dir, 'dockerd.sock'), idleS: 60, run, startWaitMs: 5000 };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'docker-'));
  asked = [];
  containers = '';
  engine = null;
});
afterEach(() => {
  engine?.close();
  rmSync(dir, { recursive: true, force: true });
});

function talk(path: string, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = connect({ path, allowHalfOpen: true });
    let got = '';
    sock.on('data', (d: Buffer) => {
      got += d.toString();
    });
    sock.on('end', () => {
      resolve(got);
    });
    sock.on('error', reject);
    // a half-close, as docker exec does at the end of stdin
    sock.on('connect', () => {
      sock.end(text);
    });
  });
}

test('the first client starts the engine; its bytes and its half-close pass through both ways', async () => {
  const o = options();
  const proxy = new Proxy(o);
  const server = await listen(proxy, o);
  try {
    expect(statSync(o.socket).mode & 0o777).toBe(0o600);
    expect(await talk(o.socket, 'ping')).toBe('PINGBYE');
    expect(asked.filter((c) => c.includes('dockerd'))).toEqual([
      ['supervisorctl', '-c', '/etc/agent-supervisord.conf', 'start', 'dockerd'],
    ]);
    expect(await talk(o.socket, 'again')).toBe('AGAINBYE');
    expect(asked.filter((c) => c.at(-2) === 'start')).toHaveLength(1); // already up: no second start
    for (let i = 0; i < 50 && proxy.clients; i++) await Bun.sleep(10);
    expect(proxy.clients).toBe(0);
  } finally {
    server.close();
  }
});

test('clients arriving together share one start', async () => {
  const o = options();
  const proxy = new Proxy(o);
  await Promise.all([proxy.ensureEngine(), proxy.ensureEngine(), proxy.ensureEngine()]);
  expect(asked.filter((c) => c.at(-2) === 'start')).toHaveLength(1);
});

test('the engine stops only when idle long enough, with no clients and no running containers', async () => {
  const o = options();
  const proxy = new Proxy(o);
  expect(await proxy.stopIfIdle(Date.now() + 120_000)).toBe(false); // not running: nothing to stop
  await proxy.ensureEngine();
  proxy.lastUsed = Date.now();
  expect(await proxy.stopIfIdle(Date.now() + 30_000)).toBe(false);
  proxy.clients = 1;
  expect(await proxy.stopIfIdle(Date.now() + 120_000)).toBe(false);
  proxy.clients = 0;
  containers = 'abc123\n';
  expect(await proxy.stopIfIdle(Date.now() + 120_000)).toBe(false);
  containers = '';
  expect(await proxy.stopIfIdle(Date.now() + 120_000)).toBe(true);
  expect(asked.at(-1)).toEqual(['supervisorctl', '-c', '/etc/agent-supervisord.conf', 'stop', 'dockerd']);
});
