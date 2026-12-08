// A docker.sock proxy that starts the agent's Docker engine on first use and stops it after DOCKER_IDLE_MINUTES
// without clients or running containers.
import { chmodSync, existsSync, unlinkSync } from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { logger } from '@agentlab/platform/log';
import { exec, SUPERVISOR, type Exec } from './updater.ts';

const log = logger('docker-proxy');

export interface Options {
  socket: string; // DOCKER_HOST: where clients connect
  engine: string; // where the engine listens
  idleS: number;
  run: Exec;
  startWaitMs: number;
}

export function defaults(env: Record<string, string | undefined> = process.env): Options {
  return {
    socket: '/run/user/1000/docker.sock',
    engine: '/run/user/1000/dockerd.sock',
    idleS: Number(env['DOCKER_IDLE_MINUTES'] || 15) * 60,
    run: exec,
    startWaitMs: 60_000,
  };
}

function engineUp(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = connect(path);
    probe.once('connect', () => {
      probe.destroy();
      resolve(true);
    });
    probe.once('error', () => {
      resolve(false);
    });
  });
}

export class Proxy {
  clients = 0;
  lastUsed = Date.now();
  private starting: Promise<void> | null = null;
  private readonly o: Options;

  constructor(options: Options) {
    this.o = options;
  }

  private async supervise(action: 'start' | 'stop'): Promise<void> {
    await this.o.run([...SUPERVISOR, action, 'dockerd']);
  }

  // Starts the engine unless it is up; one start for every client that arrives meanwhile.
  ensureEngine(): Promise<void> {
    this.starting ??= (async () => {
      if (await engineUp(this.o.engine)) return;
      log.info('client connected, starting the Docker engine');
      await this.supervise('start');
      const deadline = Date.now() + this.o.startWaitMs;
      while (Date.now() < deadline) {
        if (await engineUp(this.o.engine)) {
          log.info('Docker engine ready');
          return;
        }
        await Bun.sleep(500);
      }
      log.warn(`Docker engine did not come up within ${this.o.startWaitMs / 1000} s (see ~/logs/dockerd.log)`);
    })().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  // One client: bytes both ways, each side's end passed on (docker attach and exec half-close).
  async handle(client: Socket): Promise<void> {
    this.clients += 1;
    client.pause();
    const done = (): void => {
      this.clients -= 1;
      this.lastUsed = Date.now();
    };
    try {
      await this.ensureEngine();
    } catch (error) {
      log.error('could not start the Docker engine:', error);
    }
    const engine = connect({ path: this.o.engine, allowHalfOpen: true });
    let closed = 0;
    const close = (): void => {
      closed += 1;
      if (closed === 2) done();
    };
    engine.on('error', (error) => {
      log.warn(`could not reach the Docker engine: ${error.message}`);
      client.destroy();
    });
    client.on('error', () => {
      engine.destroy();
    });
    engine.once('close', close);
    client.once('close', close);
    client.pipe(engine);
    engine.pipe(client);
    client.resume();
  }

  // Stops the engine when nothing used it for the idle time and no container runs.
  async stopIfIdle(now = Date.now()): Promise<boolean> {
    if (this.clients || now - this.lastUsed < this.o.idleS * 1000 || !(await engineUp(this.o.engine))) return false;
    const ps = await this.o.run(['docker', '-H', `unix://${this.o.engine}`, 'ps', '-q']);
    if (ps.code !== 0 || ps.stdout.trim()) return false;
    log.info(`no clients or running containers for ${Math.floor(this.o.idleS / 60)} min, stopping the Docker engine`);
    await this.supervise('stop');
    return true;
  }
}

export function listen(proxy: Proxy, options: Options): Promise<Server> {
  if (existsSync(options.socket)) unlinkSync(options.socket);
  const server = createServer({ allowHalfOpen: true, pauseOnConnect: true }, (client) => {
    void proxy.handle(client);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.socket, () => {
      chmodSync(options.socket, 0o600);
      log.info(
        `listening on ${options.socket}; engine starts on first use, stops after ${Math.floor(options.idleS / 60)} idle min`,
      );
      resolve(server);
    });
  });
}

export async function main(options: Options = defaults()): Promise<void> {
  const proxy = new Proxy(options);
  await listen(proxy, options);
  setInterval(() => {
    void proxy.stopIfIdle();
  }, 60_000);
}
