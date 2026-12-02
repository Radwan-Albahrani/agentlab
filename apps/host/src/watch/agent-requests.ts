// Agents' companion requests, from ~/.agentlab/requests on each agent's own disk (read through SafeFolder: an agent's
// symlink never sends root elsewhere). Each file is taken at once; a secret is written here and now, so its value never
// reaches a job, a result, an event or a log; everything else becomes a `request` job, answered in ~/.agentlab/results.
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { COMPANION_NAME, type ClusterJson } from '@agentlab/cluster';
import { SafeFolder } from '@agentlab/files/safe';
import {
  MAX_PER_TICK,
  MAX_REQUEST_BYTES,
  parseRequest,
  REQUESTS_DIR,
  RESULTS_DIR,
  resultFile,
  type Request,
} from '@agentlab/requests';
import type { Host } from '../context.ts';
import { companionKeys, readMap } from './secrets.ts';
import { dumps, normalise, type Field } from './settings-rule.ts';

export type Answer = [ok: boolean, message: string];

// The agent's companions: {name: its chat apps, home app first}.
export function companionsOf(cfg: ClusterJson, agent: string): Map<string, string[]> {
  return new Map(
    cfg.companions.filter((c) => c.agent === agent).map((c) => [c.name, c.apps.length ? [...c.apps] : ['slack']]),
  );
}

// The answer an agent finds in ~/.agentlab/results: the new form, or for a request of the old form, that form.
export function writeResult(
  home: string,
  request: { id: string; action: string; companion: string },
  answer: Answer,
  legacy?: string,
): void {
  const [ok, message] = answer;
  const { id, action, companion } = request; // named one by one: a secret request's value is never copied along
  using results = new SafeFolder(home, RESULTS_DIR, { create: true });
  if (legacy) results.writeJson(`${legacy}.json`, { at: Date.now() / 1000, action, companion, ok, message });
  else results.writeJson(resultFile(id), { id, action, companion, ok, message, at: Date.now() });
}

// A secret for one of the agent's companions, into that companion's own secrets folder (0600, the companion's uid).
export function saveSecret(host: Host, name: string, apps: readonly string[], key: string, value: string): Answer {
  const known = companionKeys(readMap(host.secretsMap), apps);
  if (!known.includes(key)) {
    return [
      false,
      `unknown secret '${key.slice(0, 60)}' for a ${apps.join('+')} companion; known: ${known.join(', ')}`,
    ];
  }
  if (!value.trim()) return [false, 'the secret value must be a non-empty string'];
  const base = join(host.paths.secrets, 'companions');
  mkdirSync(base, { recursive: true, mode: 0o700 });
  using folder = new SafeFolder(base, name, { create: true });
  folder.write(key, `${value.trim()}\n`, { mode: 0o600 });
  return [true, `${key} saved for ${name}; it restarts within a minute to pick it up`];
}

// Each value checked by the settings rule; with the companion's settings-schema.json (written once it ran), only its
// keys are taken. A key with anything refused is left as it was and named in the answer.
export function saveSettings(
  host: Host,
  name: string,
  apps: readonly string[],
  payload: Record<string, unknown>,
): Answer {
  const first = apps[0] ?? 'slack';
  const homeApp = first.charAt(0).toUpperCase() + first.slice(1); // 'telegram' -> 'Telegram', as the hub names it
  mkdirSync(host.paths.companions, { recursive: true });
  using folder = new SafeFolder(host.paths.companions, name, { create: true });
  const schema = folder.readJson('settings-schema.json');
  const fields = Array.isArray(schema)
    ? new Map(
        (schema as unknown[])
          .filter((d): d is Field => typeof d === 'object' && d !== null)
          .map((d) => [String(d.key), d] as const),
      )
    : undefined;
  const taken: Record<string, unknown> = {};
  const refused: string[] = [];
  for (const [key, value] of Object.entries(payload)) {
    if (fields && !fields.has(key)) {
      refused.push(`${key} (not one of its settings)`);
      continue;
    }
    const [kept, why] = normalise(fields?.get(key) ?? {}, value, homeApp); // no schema: taken as it is
    if (why.length) refused.push(`${key} (${why[0] ?? ''})`);
    else taken[key] = kept;
  }
  const current = folder.readJson('settings.json');
  const merged = {
    ...(typeof current === 'object' && current !== null && !Array.isArray(current) ? current : {}),
    ...taken,
  };
  folder.write('settings.json', dumps(merged));
  const message = `settings of ${name} updated: ${Object.keys(taken).sort().join(', ') || 'nothing'}`;
  return [!refused.length, refused.length ? `${message}; refused: ${refused.join(', ')}` : message];
}

// Why a request file that didn't parse was refused, in words the agent can act on.
function refusal(bytes: Uint8Array, why: string): string {
  try {
    const raw = JSON.parse(new TextDecoder().decode(bytes)) as { companion?: unknown };
    if (typeof raw.companion === 'string' && !COMPANION_NAME.test(raw.companion)) {
      return `'${raw.companion.slice(0, 40)}' is no companion name: 2-30 lowercase letters, digits and dashes`;
    }
  } catch {
    // not JSON: why says so
  }
  return why;
}

// What happens to one request at intake: answered at once, or a job; never both.
export async function take(
  host: Host,
  agent: string,
  home: string,
  request: Request,
  queue: (request: Request) => Promise<unknown>,
  legacy?: string,
): Promise<void> {
  const mine = companionsOf(host.cluster(), agent);
  const apps = mine.get(request.companion);
  const shown = { id: request.id, action: request.action, companion: request.companion };
  let answer: Answer | undefined;
  if (request.action !== 'create' && !apps) answer = [false, `${request.companion} is not one of your companions`];
  else if (request.action === 'secret')
    answer = saveSecret(host, request.companion, apps ?? [], request.key, request.value);
  else if (request.action === 'settings') answer = saveSettings(host, request.companion, apps ?? [], request.settings);
  if (!answer) {
    await queue(request);
    return;
  }
  writeResult(home, shown, answer, legacy);
  host.store.event('companion', `${agent}: ${request.action} ${request.companion}`, answer[1], answer[0]);
}

// One round over every agent's request folder.
export async function intake(host: Host, queue: (agent: string, request: Request) => Promise<unknown>): Promise<void> {
  for (const a of host.cluster().agents) {
    const home = join(a.path, 'home');
    if (!a.path || !existsSync(home)) continue;
    let folder: SafeFolder;
    try {
      folder = new SafeFolder(home, REQUESTS_DIR);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        host.store.event('agent', `${a.id}: request folder refused`, code ?? String(error), false);
      }
      continue;
    }
    using requests = folder;
    for (const name of requests.names().slice(0, MAX_PER_TICK)) {
      const bytes = requests.isFile(name) ? requests.readBytes(name, MAX_REQUEST_BYTES + 1) : undefined;
      requests.remove(name); // first: it may hold a secret
      if (!bytes) continue;
      const parsed = parseRequest(name, bytes);
      if (!parsed.ok) {
        if (parsed.id) {
          const why = refusal(bytes, parsed.why);
          writeResult(home, { id: parsed.id, action: '', companion: '' }, [false, why]);
          host.store.event('companion', `${a.id}: refused a request`, why, false);
        }
        continue;
      }
      try {
        await take(host, a.id, home, parsed.request, (r) => queue(a.id, r));
      } catch (error) {
        // reported to the agent by its kind only, never with what the request held
        const answer: Answer = [false, `${parsed.request.action} failed: ${(error as Error).name}`];
        writeResult(home, parsed.request, answer);
        host.store.event(
          'companion',
          `${a.id}: ${parsed.request.action} ${parsed.request.companion}`,
          answer[1],
          false,
        );
      }
    }
  }
}
