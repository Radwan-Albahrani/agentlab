// codebase-memory-mcp, the program behind the code index every coding agent's chats ask over MCP, in each place a coding
// agent runs: the agent image, each agent's container (which runs that image) and the host agent (its own install,
// hostagent.ts). versions.json pins one version for all of them (pins.ts), so a place that runs another version, or
// none, is a failure to fix, never a silent warning. Each place's Accounts app reports its projects' indexes (counts
// only, `Summary.codeIndex`): `agentctl update` shows them as one line and `agentctl doctor` as a check per place.
// Companions run no coding agent (their work runs in their agent's chats), so they have no code index.
import { hubUrls } from '@agentlab/platform/cluster';
import { plural } from '@agentlab/platform/utils/text';
import { CodeIndexHealth, KEY_HEADER } from '@agentlab/core/accounts';
import { HOST_AGENT_ADDRESS, HOST_AGENT_ID, type AgentCfg, type Cluster } from '../../../utils/config.ts';
import { deploy, images, pins, render } from '../../stacks/index.ts';
import type { Checks } from '../../stacks/index.ts';
import { hostagent } from '../../host-agent/index.ts';
import type { NextStep, Tone } from '../../../utils/look.ts';
import { clock, isObject, isRoot, readText, runAsync, type Sleep, TimeoutExpired } from '../../../utils/util.ts';

export type Verdict = 'ok' | 'off' | 'warn' | 'bad';

export interface Place {
  id: string; // its doctor check
  name: string; // "agent image", "sara", "host agent"
  version: string | null; // what `codebase-memory-mcp --version` printed there; null when missing or it does not run
  runs: boolean; // that output names the pin
  index: CodeIndexHealth | null; // its Accounts app's report; null for the image or when there is none
  verdict: Verdict;
  problem: string; // what is wrong; '' when ok or off
  fix: string; // the command (or link) that fixes it
}

// What was found in one place, before it is judged.
export interface Seen {
  id: string;
  name: string;
  version: string | null;
  projects: boolean; // it has projects to index (not the image)
  index?: CodeIndexHealth | null | undefined; // undefined: its Accounts app did not answer; null: one from before the report
  down?: string; // why nothing could be asked there
  lag?: string; // why its program may be another version (it runs an older image)
  refused?: string; // why its program can't keep its settings (the host agent's cache folder)
  fixBinary: string; // what puts the pinned program there
}

export const RETRY_S = 10;
const PROGRAM = 'codebase-memory-mcp';
const SUMMARY_PATH = '/api/summary';

async function quietly(cmd: string[], input?: string): Promise<[number, string]> {
  try {
    return await runAsync(cmd, { check: false, timeout: 90, ...(input === undefined ? {} : { input }) });
  } catch (error) {
    if (error instanceof TimeoutExpired) return [124, 'timed out'];
    throw error;
  }
}

async function version(cmd: string[]): Promise<string | null> {
  const [rc, out] = await quietly(cmd);
  return rc ? null : out.trim();
}

// The Accounts app's summary as JSON; null when it did not answer. The key goes in on stdin, never on a command line.
async function summary(cmd: string[], key: string): Promise<unknown> {
  if (!key) return null;
  const [rc, out] = await quietly([...cmd, '-fsS', '--max-time', '45', '-H', '@-'], `${KEY_HEADER}: ${key}\n`);
  if (rc) return null;
  try {
    return JSON.parse(out) as unknown;
  } catch {
    return null;
  }
}

// How agentctl reaches each place (the places are asked side by side); tests replace these.
export const probe = {
  image: (image: string): Promise<string | null> => images.codeIndexVersionAsync(image),
  container: (id: string): Promise<string | null> =>
    version(['docker', 'exec', '-u', 'agent', id, PROGRAM, '--version']),
  host: (bin: string): string | null => hostagent.host.codeIndexVersion(bin),
  hostCache: (cfg: Cluster, bin: string): string =>
    hostagent.host.codeIndexCacheRefused(bin, hostagent.environment(cfg)),
  // inside the agent's container, where its Accounts app listens on every address
  containerSummary: (id: string, key: string): Promise<unknown> =>
    summary(
      ['docker', 'exec', '-i', '-u', 'agent', id, 'curl', `http://127.0.0.1:${render.PORTS.accounts}${SUMMARY_PATH}`],
      key,
    ),
  // the host agent's Accounts app listens on the host's side of the edge network, which the firewall opens to that
  // network only: asked from the hub's container, as the hub asks it
  hostSummary: async (cfg: Cluster, key: string): Promise<unknown> => {
    const hub = deploy.containers(cfg, 'agentlab-core', 'hub')[0];
    if (!hub || !key) return null;
    const url = `http://${HOST_AGENT_ADDRESS}:${render.PORTS.accounts}${SUMMARY_PATH}`;
    const script =
      `const key = (await Bun.stdin.text()).trim();` +
      `const r = await fetch(${JSON.stringify(url)}, { headers: { ${JSON.stringify(KEY_HEADER)}: key }, signal: AbortSignal.timeout(45000) });` +
      `if (!r.ok) process.exit(1); process.stdout.write(await r.text());`;
    const [rc, out] = await quietly(['docker', 'exec', '-i', hub, 'bun', '-e', script], key);
    if (rc) return null;
    try {
      return JSON.parse(out) as unknown;
    } catch {
      return null;
    }
  },
  key: (cfg: Cluster, id: string): string =>
    (readText(`${cfg.data}/${render.ACCOUNTS_KEYS_DIR}/${id}.key`) ?? '').trim(),
};

// The code index in a summary: undefined when there is no summary, null when it is from before the report.
export function indexOf(got: unknown): CodeIndexHealth | null | undefined {
  if (!isObject(got)) return undefined;
  const parsed = CodeIndexHealth.safeParse(got['codeIndex']);
  return parsed.success ? parsed.data : null;
}

// Its Accounts app may still be starting right after a deploy: ask again a few times.
async function ask(
  once: () => Promise<unknown>,
  tries: number,
  sleep: Sleep,
): Promise<CodeIndexHealth | null | undefined> {
  for (let i = 1; ; i++) {
    const got = indexOf(await once());
    if (got !== undefined || i >= tries) return got;
    await sleep(RETRY_S);
  }
}

export function judge(s: Seen, pin: string, hub: string): Place {
  const runs = pins.names(s.version, pin);
  const at = (verdict: Verdict, problem = '', fix = ''): Place => ({
    id: s.id,
    name: s.name,
    version: s.version,
    runs,
    index: s.index ?? null,
    verdict,
    problem,
    fix,
  });
  if (s.down) return at('warn', `not checked: ${s.down}`, 'agentctl apply');
  const lag = s.lag ? ` (${s.lag})` : '';
  if (s.version === null) return at('bad', `no working ${PROGRAM} ${pin}${lag}`, s.fixBinary);
  if (!runs) return at('bad', `runs ${s.version.slice(0, 60)}, not ${PROGRAM} ${pin}${lag}`, s.fixBinary);
  if (s.refused) return at('bad', s.refused, s.fixBinary);
  if (!s.projects) return at('ok');
  if (s.index === undefined)
    return at('warn', 'its Accounts app did not answer about its code index', 'agentctl doctor');
  if (s.index === null) return at('warn', 'its Accounts app does not report its code index yet', 'agentctl update');
  if (!s.index.on) return at('off');
  if (s.index.paused) return at('bad', `its code index is paused: ${s.index.paused}`, s.fixBinary);
  if (s.index.notIndexed) {
    // which and why are on its Sign-ins page
    return at(
      'warn',
      `${plural(s.index.notIndexed, 'project')} not indexed (its build failed or ran out of memory)`,
      hub,
    );
  }
  return at('ok');
}

async function agentSeen(cfg: Cluster, a: AgentCfg, pin: string): Promise<Omit<Seen, 'index'> & { container: string }> {
  const container = deploy.containers(cfg, `agentlab-agent-${a.id}`, 'agent')[0] ?? '';
  const base = { id: `code-index-${a.id}`, name: a.id, projects: true, container };
  if (!container) return { ...base, version: null, down: 'its container is not running', fixBinary: '' };
  if (a.image) {
    return {
      ...base,
      version: await probe.container(container),
      fixBinary: `put ${PROGRAM} ${pin} in its image ${a.image}`,
    };
  }
  const older = deploy.imageLag(container).startsWith('runs an older ');
  return {
    ...base,
    version: await probe.container(container),
    ...(older ? { lag: 'it runs an older agent image' } : {}),
    // update recreates a container on the current image, --resume even mid-turn; the image itself is checked at build
    fixBinary: older ? 'agentctl update --resume' : 'agentctl images build agent, then agentctl update --resume',
  };
}

export interface SurveyOptions {
  docker?: boolean; // false: Docker does not answer, so only the host agent
  tries?: number; // asks of each Accounts app
  sleep?: Sleep;
}

// Every place a coding agent runs, judged against the pin: asked side by side (an agent's Accounts app that is still
// starting is asked again, and no other place waits for it).
export async function survey(cfg: Cluster, opts: SurveyOptions = {}): Promise<Place[]> {
  const pin = pins.codeIndexVersion(pins.builds(cfg));
  const hub = hubUrls(cfg).url;
  const tries = opts.tries ?? 1;
  const sleep = opts.sleep ?? clock.sleep;
  const places: Promise<Place>[] = [];
  if (opts.docker !== false) {
    if (images.needed(cfg).includes('agent')) {
      const image = images.ref(cfg, 'agent');
      const seen = { id: 'code-index-image', name: 'agent image', projects: false };
      places.push(
        probe
          .image(image)
          .then((version) => judge({ ...seen, version, fixBinary: 'agentctl images build agent' }, pin, hub)),
      );
    }
    for (const a of cfg.agents) {
      places.push(
        (async (): Promise<Place> => {
          const { container, ...seen } = await agentSeen(cfg, a, pin);
          const key = probe.key(cfg, a.id);
          const index = container ? await ask(() => probe.containerSummary(container, key), tries, sleep) : undefined;
          return judge({ ...seen, index }, pin, hub);
        })(),
      );
    }
  }
  if (cfg.host_agent.enabled) {
    places.push(
      (async (): Promise<Place> => {
        const key = probe.key(cfg, HOST_AGENT_ID);
        const bin = hostagent.codeIndexLink(cfg);
        const refused = probe.hostCache(cfg, bin);
        const seen: Seen = {
          id: 'host-agent-code-index',
          name: 'host agent',
          projects: true,
          version: probe.host(bin),
          ...(refused ? { refused } : {}),
          index: await ask(() => probe.hostSummary(cfg, key), tries, sleep),
          fixBinary: 'agentctl host-agent setup', // it installs the pinned program again
        };
        return judge(seen, pin, hub);
      })(),
    );
  }
  return await Promise.all(places);
}

export interface Report {
  tone: Tone;
  result: string; // the update's line: "3/3 environments · 7 projects indexed, 1 building"
  notes: string[]; // a line per place that isn't ok
  next: NextStep[]; // what fixes each
}

export function report(places: Place[]): Report {
  const good = places.filter((p) => p.runs && p.verdict !== 'bad').length;
  const on = places.flatMap((p) => (p.index?.on ? [p.index] : []));
  const sum = (f: (i: CodeIndexHealth) => number): number => on.reduce((n, i) => n + f(i), 0);
  const [projects, indexed, building, notIndexed] = [
    sum((i) => i.projects),
    sum((i) => i.indexed),
    sum((i) => i.building + i.queued),
    sum((i) => i.notIndexed),
  ];
  const off = places.filter((p) => p.verdict === 'off').length;
  const counts = [
    projects ? `${plural(indexed, 'project')} indexed` : 'no projects yet',
    ...(building ? [`${building} building`] : []),
    ...(notIndexed ? [`${notIndexed} not indexed`] : []),
    ...(off ? [`${off} off`] : []),
  ];
  const result = `${good}/${places.length} environments · ${counts.join(', ')}`;
  const shown = places.filter((p) => p.verdict === 'bad' || p.verdict === 'warn');
  const tone: Tone = shown.some((p) => p.verdict === 'bad') ? 'bad' : shown.length ? 'warn' : 'ok';
  return {
    tone,
    result,
    notes: shown.map((p) => `${p.name}: ${p.problem}`),
    next: shown.map((p) => ({ what: `code index, ${p.name}: ${p.problem}`, run: p.fix })),
  };
}

// doctor: a check per place, each with its fix.
export async function checks(cfg: Cluster, c: Checks, docker: boolean): Promise<void> {
  if (!isRoot()) {
    c.sudo('code-index', "the code index in each agent's container and the host agent");
    return;
  }
  const pin = pins.codeIndexVersion(pins.builds(cfg));
  for (const p of await survey(cfg, { docker })) {
    const i = p.index;
    const counts = i?.on
      ? ` · ${plural(i.indexed, 'project')} indexed of ${i.projects}${i.building + i.queued ? `, ${i.building + i.queued} building` : ''}`
      : '';
    const message =
      p.verdict === 'ok'
        ? `code index: ${p.name} runs ${PROGRAM} ${pin}${counts}`
        : p.verdict === 'off'
          ? `code index: ${p.name} runs ${PROGRAM} ${pin}; its code index is turned off`
          : `code index: ${p.name}: ${p.problem}`;
    c.add(p.id, p.verdict === 'ok' || p.verdict === 'off', message, p.fix, p.verdict === 'bad' ? 'error' : 'warning');
  }
}
