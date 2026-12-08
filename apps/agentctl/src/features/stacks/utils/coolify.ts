// Coolify's API for deploy = "coolify": one service per stack, one environment per agent plus one for the core.
import { join } from 'node:path';
import type { Cluster } from '../../../utils/config.ts';
import { clock, Failed, isObject, readText, str, type Sleep } from '../../../utils/util.ts';
import { writeFileSync } from 'node:fs';

export type StackKind = 'core' | 'bark' | 'docket' | 'agent' | 'channels' | 'companion';
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export class Api {
  readonly base: string;
  readonly tokenFile: string;
  readonly projectName: string;
  private readonly fetcher: Fetch;

  constructor(cfg: Cluster, fetcher?: Fetch) {
    this.base = `${cfg.coolify.url.replace(/\/+$/, '')}/api/v1`;
    this.tokenFile = cfg.coolify.token_file;
    this.projectName = cfg.coolify.project;
    this.fetcher = fetcher ?? ((url, init) => fetch(url, init));
  }

  token(): string {
    const text = readText(this.tokenFile);
    if (text === undefined) throw new Failed(`Coolify token missing: ${this.tokenFile} (agentctl install creates it)`);
    return text.trim();
  }

  // Coolify's answer: parsed JSON, or the raw text when it isn't JSON.
  async call(method: string, path: string, body?: unknown): Promise<unknown> {
    let r: Response;
    try {
      r = await this.fetcher(this.base + path, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        headers: {
          Authorization: `Bearer ${this.token()}`,
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(60_000),
      });
    } catch (error) {
      if (error instanceof Failed) throw error;
      throw new Failed(`Coolify unreachable at ${this.base}: ${(error as Error).message}`);
    }
    const raw = (await r.text()) || '{}';
    if (!r.ok) throw new Failed(`Coolify ${method} ${path}: HTTP ${r.status} ${raw.slice(0, 300)}`);
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return raw.trim();
    }
  }

  async server(): Promise<string> {
    const servers = list(await this.call('GET', '/servers'));
    if (!servers.length) throw new Failed('Coolify has no server yet: finish its first-run setup');
    const local = servers.find((s) => ['host.docker.internal', 'localhost', '127.0.0.1'].includes(String(s['ip'])));
    return String((local ?? servers[0])?.['uuid']);
  }

  async project(): Promise<string> {
    const found = list(await this.call('GET', '/projects')).find((p) => p['name'] === this.projectName);
    if (found) return String(found['uuid']);
    const made = await this.call('POST', '/projects', { name: this.projectName });
    return String(isObject(made) ? made['uuid'] : '');
  }

  async environment(project: string, name: string): Promise<void> {
    const envs = list(await this.call('GET', `/projects/${project}/environments`));
    if (!envs.some((e) => e['name'] === name)) await this.call('POST', `/projects/${project}/environments`, { name });
  }
}

function list(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? v.filter(isObject) : [];
}

export function environmentOf(kind: StackKind, key: string | null, cfg: Cluster): string {
  if (kind === 'core' || kind === 'bark' || kind === 'docket' || kind === 'channels') return 'core';
  if (kind === 'agent' && key !== null) return key;
  return cfg.companions.find((c) => c.name === key)?.agent ?? 'core';
}

export function uuidFile(folder: string): string {
  return join(folder, '.coolify-service-uuid');
}

export function stackUuid(folder: string): string | null {
  return readText(uuidFile(folder))?.trim() || null;
}

export async function deploy(
  api: Api,
  cfg: Cluster,
  stack: string,
  kind: StackKind,
  key: string | null,
  folder: string,
  text: string,
): Promise<string> {
  const raw = Buffer.from(text).toString('base64');
  let uuid = stackUuid(folder);
  if (!uuid) {
    const project = await api.project();
    const env = environmentOf(kind, key, cfg);
    await api.environment(project, env);
    const body = {
      project_uuid: project,
      server_uuid: await api.server(),
      environment_name: env,
      name: stack,
      docker_compose_raw: raw,
      instant_deploy: false,
    };
    const made = await api.call('POST', '/services', body);
    uuid = String(isObject(made) ? made['uuid'] : '');
    writeFileSync(uuidFile(folder), uuid);
  } else {
    await api.call('PATCH', `/services/${uuid}`, { docker_compose_raw: raw });
  }
  const started = await api.call('POST', `/deploy?uuid=${uuid}`);
  for (const d of isObject(started) ? list(started['deployments']) : []) {
    if (d['deployment_uuid']) await wait(api, stack, str(d['deployment_uuid']));
  }
  return uuid;
}

const DONE = new Set(['finished', 'failed', 'cancelled', 'cancelled-by-user']);

// Until Coolify finishes a queued deployment; its log tail when it fails.
export async function wait(
  api: Api,
  stack: string,
  deployment: string,
  timeoutS = 20 * 60,
  sleep: Sleep = clock.sleep,
  now: () => number = clock.now,
): Promise<void> {
  const deadline = now() + timeoutS;
  let pause = 1; // most deployments finish in seconds: look again soon, then every 5 s
  while (now() < deadline) {
    const d = await api.call('GET', `/deployments/${deployment}`);
    const status = isObject(d) ? str(d['status']) : '';
    if (status === 'finished') return;
    if (DONE.has(status)) {
      throw new Failed(
        `Coolify could not deploy ${stack} (${status}): ${logTail(isObject(d) ? d['logs'] : undefined)}`,
      );
    }
    await sleep(pause);
    pause = Math.min(pause * 2, 5);
  }
  throw new Failed(`Coolify was still deploying ${stack} after ${Math.floor(timeoutS / 60)} min`);
}

export function logTail(logs: unknown, lines = 6): string {
  let entries: unknown = logs ?? [];
  if (typeof logs === 'string') {
    try {
      entries = JSON.parse(logs) as unknown;
    } catch {
      return logs.slice(-600);
    }
  }
  const text = (Array.isArray(entries) ? entries : [])
    .filter(isObject)
    .filter((e) => e['output'])
    .map((e) => String(e['output']).trim())
    .join('\n');
  return text.split('\n').slice(-lines).join('\n') || 'no log';
}
