// A lazy stand-in for Playwright MCP: it answers the handshake and the tool list from a cache, and starts the real
// server (and its browser) only on the first browser call; an idle real server is stopped after
// BROWSER_MCP_IDLE_MINUTES. A chat whose profile is already in use by another chat's browser gets a private window.
import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { isRecord } from '@agentlab/core/json';
import { writeJsonAtomic } from '@agentlab/platform/files';
import { errorText } from '@agentlab/platform/utils/text';

type Message = Record<string, unknown>;

export interface Options {
  command: string[]; // the real server, without its config
  config: string; // its config file
  profile: string; // the browser profile it uses (unless isolated)
  cacheDir: string;
  idleS: number;
  logFile: string;
  write: (line: string) => void; // to the client
}

export function defaults(env: Record<string, string | undefined> = process.env): Options {
  const home = homedir();
  return {
    command: [join(home, '.bun', 'bin', 'playwright-mcp')],
    config: '/etc/agent/playwright-mcp.json',
    profile: join(home, '.chrome-profile'),
    cacheDir: join(home, '.cache', 'agent-browser-mcp'),
    idleS: Number(env['BROWSER_MCP_IDLE_MINUTES'] || 15) * 60,
    logFile: join(home, 'logs', 'browser-mcp.log'),
    write: (line) => process.stdout.write(line),
  };
}

const DEFAULT_INIT = {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'browser-mcp-lazy', version: '1' },
};
const OWN_TIMEOUT_MS = 90_000;

interface Handshake {
  version: string;
  config_mtime: number;
  init: Message;
  tools: Message;
}

function isMessage(value: unknown): value is Message {
  return isRecord(value);
}

export class LazyServer {
  private readonly o: Options;
  private real: ChildProcess | null = null;
  private clientInit: Message | null = null; // replayed to each real server
  lastUse = Date.now();
  // our own requests to the real server, waiting for its answer
  private readonly own = new Map<string, { answer: (msg: Message) => void; fail: (error: Error) => void }>();
  private lock: Promise<unknown> = Promise.resolve();

  constructor(options: Options) {
    this.o = options;
  }

  log(msg: string): void {
    const at = new Date().toISOString().replace('T', ' ').slice(0, 19);
    try {
      appendFileSync(this.o.logFile, `${at} [${process.pid}] ${msg}\n`);
    } catch {
      // no log folder: the tool works without one
    }
  }

  // One at a time: starting and stopping the real server never interleave.
  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lock.then(fn, fn);
    this.lock = next.catch(() => undefined);
    return next;
  }

  running(): boolean {
    return this.real?.exitCode === null && this.real.signalCode === null;
  }

  private toClient(msg: Message): void {
    this.o.write(`${JSON.stringify(msg)}\n`);
  }

  private toReal(msg: Message): void {
    this.real?.stdin?.write(`${JSON.stringify(msg)}\n`);
  }

  playwrightVersion(): string {
    try {
      const root = dirname(realpathSync(this.o.command[0] ?? ''));
      const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: unknown };
      return typeof pkg.version === 'string' ? pkg.version : '?';
    } catch {
      return '?';
    }
  }

  profileInUse(): boolean {
    try {
      const pid = Number(readlinkSync(join(this.o.profile, 'SingletonLock')).split('-').at(-1));
      if (!Number.isInteger(pid) || pid <= 0) return false;
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  // Isolated mode refuses a userDataDir, so it gets a copy of the config without one.
  isolatedCommand(): string[] {
    const config = JSON.parse(readFileSync(this.o.config, 'utf8')) as Message;
    if (isMessage(config['browser'])) delete config['browser']['userDataDir'];
    const path = join(this.o.cacheDir, 'isolated-config.json');
    mkdirSync(this.o.cacheDir, { recursive: true });
    writeJsonAtomic(path, config);
    return [...this.o.command, '--config', path, '--isolated'];
  }

  private readReal(proc: ChildProcess): void {
    let buffered = '';
    proc.stdout?.setEncoding('utf8');
    proc.stdout?.on('data', (chunk: string) => {
      buffered += chunk;
      let newline = buffered.indexOf('\n');
      while (newline >= 0) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        newline = buffered.indexOf('\n');
        let msg: unknown;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (!isMessage(msg)) continue;
        const pending = 'result' in msg || 'error' in msg ? this.own.get(String(msg['id'])) : undefined;
        if (pending) pending.answer(msg);
        else this.toClient(msg);
      }
    });
    const gone = (why: string): void => {
      for (const pending of this.own.values()) pending.fail(new Error(why));
    };
    // a write to a server that just died must not end the session; its exit answers what was waiting
    proc.stdin?.on('error', (error) => {
      this.log(`Playwright MCP's input closed: ${error.message}`);
    });
    proc.on('error', (error) => {
      this.log(`could not start Playwright MCP: ${error.message}`);
      if (this.real === proc) this.real = null; // the next browser call tries again
      gone(`Playwright MCP could not start: ${error.message}`);
    });
    proc.on('exit', () => {
      this.log('real server exited');
      gone('Playwright MCP exited');
    });
  }

  private ownRequest(method: string, params: unknown, timeoutMs = OWN_TIMEOUT_MS): Promise<Message> {
    const id = `lazy-${method}-${Date.now()}`;
    return new Promise((resolve, reject) => {
      const done = (): void => {
        clearTimeout(timer);
        this.own.delete(id);
      };
      const timer = setTimeout(() => {
        done();
        reject(new Error(`Playwright MCP did not answer ${method}`));
      }, timeoutMs);
      this.own.set(id, {
        answer: (msg) => {
          done();
          resolve(msg);
        },
        fail: (error) => {
          done();
          reject(error);
        },
      });
      this.toReal({ jsonrpc: '2.0', id, method, params });
    });
  }

  // Starts the real server unless it runs -> its initialize answer (null when it already ran).
  ensureReal(): Promise<Message | null> {
    return this.locked(async () => {
      if (this.running()) return null;
      let command = [...this.o.command, '--config', this.o.config];
      if (this.profileInUse()) {
        command = this.isolatedCommand();
        this.log('profile in use by another thread: this thread gets a private window');
      }
      const [bin = '', ...args] = command;
      const proc = spawn(bin, args, { stdio: ['pipe', 'pipe', 'ignore'], detached: true }); // its own process group
      this.real = proc;
      this.readReal(proc);
      const result = await this.ownRequest('initialize', this.clientInit ?? DEFAULT_INIT);
      this.toReal({ jsonrpc: '2.0', method: 'notifications/initialized' });
      this.log(
        `started Playwright MCP ${this.playwrightVersion()} (pid ${proc.pid ?? '?'})` +
          (command.includes('--isolated') ? ' isolated' : ''),
      );
      return result;
    });
  }

  stopReal(why: string): Promise<void> {
    return this.locked(async () => {
      const proc = this.real;
      if (proc && this.running() && proc.pid) {
        const exited = new Promise<void>((resolve) =>
          proc.once('exit', () => {
            resolve();
          }),
        );
        try {
          process.kill(-proc.pid, 'SIGTERM');
          const ended = await Promise.race([exited.then(() => true), Bun.sleep(10_000).then(() => false)]);
          if (!ended) process.kill(-proc.pid, 'SIGKILL');
        } catch {
          // its group is already gone
        }
        this.log(`stopped Playwright MCP (${why})`);
      }
      this.real = null;
    });
  }

  private configMtime(): number {
    return statSync(this.o.config).mtimeMs / 1000;
  }

  // The cached initialize result and tool list for this Playwright MCP version and config.
  async handshake(): Promise<Handshake> {
    const cache = join(this.o.cacheDir, 'handshake.json');
    try {
      const cached = JSON.parse(readFileSync(cache, 'utf8')) as Partial<Handshake>;
      const mtime = cached.config_mtime;
      // a cache the Python stand-in wrote has its mtime to the microsecond: equal to the millisecond is the same
      if (
        cached.version === this.playwrightVersion() &&
        typeof mtime === 'number' &&
        Math.abs(mtime - this.configMtime()) < 0.001 &&
        isMessage(cached.init) &&
        isMessage(cached.tools)
      ) {
        return cached as Handshake;
      }
    } catch {
      // no cache yet, or a broken one
    }
    const startedHere = !this.running();
    const init = await this.ensureReal();
    const tools = await this.ownRequest('tools/list', {});
    if (startedHere) await this.stopReal('only needed for the tool list');
    const fresh: Handshake = {
      version: this.playwrightVersion(),
      config_mtime: this.configMtime(),
      init: isMessage(init?.['result']) ? init['result'] : {},
      tools: isMessage(tools['result']) ? tools['result'] : { tools: [] },
    };
    mkdirSync(this.o.cacheDir, { recursive: true });
    writeJsonAtomic(cache, fresh);
    this.log('cached the tool list');
    return fresh;
  }

  async stopIfIdle(now = Date.now()): Promise<void> {
    if (this.running() && now - this.lastUse > this.o.idleS * 1000) {
      await this.stopReal(`idle ${Math.floor(this.o.idleS / 60)} min`);
    }
  }

  async dispatch(msg: Message): Promise<void> {
    const method = msg['method'];
    const id = msg['id'];
    if (method === 'initialize') {
      this.clientInit = isMessage(msg['params']) ? msg['params'] : {};
      const result: Message = { ...(await this.handshake()).init };
      result['protocolVersion'] = this.clientInit['protocolVersion'] ?? result['protocolVersion'];
      this.toClient({ jsonrpc: '2.0', id, result });
    } else if (method === 'notifications/initialized') {
      // the real server gets its own when it starts
    } else if (method === 'tools/list' && !this.running()) {
      this.toClient({ jsonrpc: '2.0', id, result: (await this.handshake()).tools });
    } else if (method === 'ping' && !this.running()) {
      this.toClient({ jsonrpc: '2.0', id, result: {} });
    } else if (method === undefined && !this.running()) {
      // a reply to a request from a real server that's gone
    } else {
      this.lastUse = Date.now();
      if (method === 'tools/call' || this.running()) {
        await this.ensureReal();
        this.toReal(msg);
      } else if (id !== undefined && id !== null) {
        this.toClient({ jsonrpc: '2.0', id, result: {} });
      }
    }
  }

  // One line from the client; an error answers its request instead of ending the session.
  async line(line: string): Promise<void> {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!isMessage(msg)) return;
    try {
      await this.dispatch(msg);
    } catch (error) {
      const why = errorText(error);
      this.log(`error on ${String(msg['method'])}: ${why}`);
      if (msg['id'] !== undefined && msg['id'] !== null) {
        this.toClient({ jsonrpc: '2.0', id: msg['id'], error: { code: -32603, message: `browser tool: ${why}` } });
      }
    }
  }

  async serve(input: AsyncIterable<Uint8Array> = Bun.stdin.stream()): Promise<void> {
    const idle = setInterval(() => {
      void this.stopIfIdle();
    }, 30_000);
    const decoder = new TextDecoder();
    let buffered = '';
    for await (const chunk of input) {
      buffered += decoder.decode(chunk, { stream: true });
      let newline = buffered.indexOf('\n');
      while (newline >= 0) {
        await this.line(buffered.slice(0, newline));
        buffered = buffered.slice(newline + 1);
        newline = buffered.indexOf('\n');
      }
    }
    clearInterval(idle);
    await this.stopReal('session ended');
  }
}
