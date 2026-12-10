// `agentctl update`: fast-forward pull, host packages added since the install, images, apply, then wait for busy
// agents ([updates] on_busy).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { client } from '@agentlab/core';
import { host } from '@agentlab/core/host';
import { runtime } from '@agentlab/core/runtime';
import * as apply from '@/features/apply/command.ts';
import { codeindex } from '@/features/code-index/index.ts';
import { hostSocket, type AgentCfg, type Cluster } from '@/core/config.ts';
import type { convert } from '@/features/storage/index.ts';
import type { StackKind } from '@/features/stacks/index.ts';
import { deploy, health, images, pins, render } from '@/features/stacks/index.ts';
import { deps } from '@/features/deps/index.ts';
import { hostagent } from '@/features/host-agent/index.ts';
import { install } from '@/features/setup/index.ts';
import { importedFiles } from '@agentlab/platform/imports';
import { machine, moveTo, stateOf } from '@/core/utils/machine.ts';
import * as overlay from './utils/overlay.ts';
import * as reload from './utils/reload.ts';
import * as rollout from './utils/rollout.ts';
import * as safe from './utils/safeupdate.ts';
import * as privileges from '@/features/privileges/command.ts';
import { storagegc } from '@/features/safeguards/index.ts';
import { hubUrls } from '@agentlab/platform/cluster';
import { elapsed, type NextStep, type Tone } from '@/core/utils/look.ts';
import { progress, Steps } from '@/core/steps.ts';
import { template } from '@/features/companions/index.ts';
import { hashTree } from '@/core/treehash.ts';
import * as verified from '@/core/verified.ts';
import {
  CHECKOUT,
  clock,
  Failed,
  g,
  isFile,
  LAUNCHER,
  loadObject,
  needRoot,
  OUT,
  readText,
  Plan,
  run,
  say,
  type Sleep,
  stamp,
  warn,
  writeAtomic,
  writeJson,
} from '@/core/util.ts';
import { errorText } from '@agentlab/platform/utils/text';

export const CHECK_EVERY_S = 300;

const APPLY_VERIFIED = 'apply';
const NOTHING: apply.Applied = { changed_files: [], companion_templates: {}, conversions: [] };

// The steps of an update that apply leaves to it (it restarts the services in place and merges the companions' templates
// itself only when run alone): their code is no part of what the apply in an update does.
const OTHER_STEPS = [
  'apps/agentctl/src/features/updates/utils/reload.ts',
  'apps/agentctl/src/features/updates/utils/agentreload.ts',
  'apps/agentctl/src/features/companions/utils/template.ts',
];
const APPLY_ENTRY = 'apps/agentctl/src/features/apply/command.ts';
const WORKSPACE_FILES = ['package.json', 'bun.lock', 'bunfig.toml'];

// What an apply works from: the code it can run (the files apply's command reaches through its imports, in agentctl and
// the packages it uses: a change to the rest of agentctl, the hub or Docket changes no apply), the cluster file, every
// file it renders and the images the stacks run.
export function applyKey(cfg: Cluster, configPath: string): string {
  const rendered = [...render.allFiles(cfg)].sort(([a], [b]) => a.localeCompare(b));
  const current = join(safe.releases.dir, 'current');
  const code = hashTree(current, [...WORKSPACE_FILES, ...importedFiles(current, [APPLY_ENTRY], OTHER_STEPS)], 'apply');
  return verified.keyOf(code, readText(configPath) ?? '', rendered, images.ids(cfg));
}

// Whether a full apply already saw all of that (within the last day), and every stack runs on its images' newest
// builds: then apply has nothing to do, and its round of checks (about half a minute) is left out.
export async function unchanged(cfg: Cluster, key: string): Promise<boolean> {
  if (!verified.fresh(cfg, APPLY_VERIFIED, key)) return false;
  const files = render.allFiles(cfg);
  return await deploy.observing(() =>
    Promise.resolve(
      [...render.stacks(cfg)].every(
        ([name]) =>
          deploy.whyDeploy(cfg, name, files.get(`compose/${name}/docker-compose.yml`) ?? '').kind === 'current',
      ),
    ),
  );
}

// failed: an exception; deferred: an agent still waits for its update; postponed: heavy work ran (nothing deployed);
// held: HEAD's release was rolled back before; rolled_back: it came up unhealthy and the last good release is back
export type Outcome = 'ok' | 'deferred' | 'failed' | 'postponed' | 'held' | 'rolled_back';
export type OnBusy = 'defer' | 'resume';
export type AgentStep = 'pending' | 'updated' | 'resumed' | 'deferred';

// An agent's step while an update waits for it (waitForAgents):
//   pending   apply left it out because a T3 turn was running     updated   it went idle, so it was deployed
//   resumed   still busy at the deadline, restarted anyway (on_busy = 'resume'; T3 resumes its cut-off turns)
//   deferred  still busy at the deadline: its update waits for the next run
export const STEP = machine<AgentStep>('agent update', {
  pending: ['updated', 'resumed', 'deferred'],
  updated: [],
  resumed: [],
  deferred: [],
});

// state/update.json: the last update's outcome (a failed one carries only at, scheduled, result, error, commit).
export interface UpdateRecord {
  at?: string;
  scheduled?: boolean;
  result?: Outcome;
  error?: string;
  commit_from?: string;
  commit?: string;
  agents_updated?: string[];
  agents_deferred?: string[];
  chats_resumed?: Record<string, string[]>;
  companion_templates?: Record<string, template.Result>;
  conversions?: convert.Launch[]; // error names those that did not start
  state?: safe.UpdateState; // where the update machine ended (safeupdate.ts)
  steps?: safe.Step[];
  release?: string; // the release it ran, by name
  rolled_back_to?: string;
  code_index?: codeindex.Report; // the code index's program and indexes in each place a coding agent runs, after the deploy
  next?: NextStep[]; // what is left to do (nextSteps), for --json; not kept in update.json
}

// Where each pending agent ended up: updated (idle, or restarted anyway), deferred, and the chats cut off.
export interface Waited {
  updated: string[];
  deferred: string[];
  resumed: Record<string, string[]>;
}

export function statePath(cfg: Cluster): string {
  return join(cfg.data, 'state', 'update.json');
}

export function last(cfg: Cluster): UpdateRecord {
  return loadObject(statePath(cfg));
}

export function record(cfg: Cluster, result: UpdateRecord): UpdateRecord {
  const out = { ...result, at: stamp() };
  writeJson(statePath(cfg), out, 2);
  return out;
}

export function git(args: string[], check = true): [number, string] {
  return run(['git', '-C', CHECKOUT, ...args], { check });
}

export function head(): string {
  return git(['rev-parse', '--short', 'HEAD'])[1].trim();
}

// Fast-forward the checkout to origin/<branch>: [from, to].
export function pull(branch: string): [string, string] {
  if (git(['rev-parse', '--is-inside-work-tree'], false)[0]) {
    throw new Failed(
      `${CHECKOUT} is not a git checkout: clone the repo there (git clone <url> ${CHECKOUT}) to update it`,
    );
  }
  const before = head();
  git(['fetch', '--quiet', 'origin', branch]);
  const changed = git(['diff', '--name-only', 'HEAD'])[1]
    .split('\n')
    .filter((p) => p.trim());
  if (changed.length && git(['diff', '--quiet', `origin/${branch}`, '--', ...changed], false)[0]) {
    const files = changed.join(' ');
    throw new Failed(
      `${CHECKOUT} has local changes origin/${branch} does not have (${files}); update never overwrites them: keep ` +
        `them aside with \`git -C ${CHECKOUT} stash\`, or drop them with \`git -C ${CHECKOUT} checkout -- ${files}\``,
    );
  }
  if (changed.length) {
    // a hotfix that upstream now carries word for word: the pull brings it back
    git(['checkout', 'HEAD', '--', ...changed]);
    say(`  dropped local changes origin/${branch} already has: ${changed.join(', ')}`);
  }
  if (git(['merge-base', '--is-ancestor', 'HEAD', `origin/${branch}`], false)[0]) {
    throw new Failed(
      `${CHECKOUT} has commits that origin/${branch} does not: it cannot fast-forward, so nothing changed`,
    );
  }
  git(['merge', '--ff-only', '--quiet', `origin/${branch}`]);
  return [before, head()];
}

// [[run id, thread id]] of T3 turns without a finished status, as the agent reports them; none when it is stopped or
// can't answer.
export function inflight(cfg: Cluster, agent: AgentCfg): [string, string][] {
  const got = deploy.askT3(cfg, agent, runtime.inflight, {});
  return typeof got === 'object' ? got.runs : [];
}

// Restart a busy agent anyway (T3 resumes the cut-off turns itself): the chats that were mid-turn.
export async function resume(
  cfg: Cluster,
  agent: AgentCfg,
  kind: StackKind,
  key: string | null,
  plan: Plan,
): Promise<string[]> {
  const running = [...new Set(inflight(cfg, agent).map(([, thread]) => thread))].sort();
  await rollout.deployStack(cfg, `agentlab-agent-${agent.id}`, kind, key, plan, true);
  return running;
}

// Agents apply left out because a T3 turn was running: a newer image, or a changed file, not live yet.
export function pendingAgents(cfg: Cluster): AgentCfg[] {
  const out: AgentCfg[] = [];
  for (const a of cfg.agents) {
    const stack = `agentlab-agent-${a.id}`;
    const path = deploy.composeFile(cfg, stack);
    if (!isFile(path) || deploy.deployedThisRun(stack)) continue;
    const text = readFileSync(path, 'utf8');
    if (deploy.changedSinceDeploy(cfg, stack, text) || deploy.staleImages(cfg, stack).length) out.push(a);
  }
  return out;
}

// Update each pending agent as soon as it's idle, for up to waitHours; then defer or resume the rest.
export async function waitForAgents(
  cfg: Cluster,
  plan: Plan,
  waitHours: number,
  onBusy: OnBusy,
  sleep: Sleep = clock.sleep,
  now: () => number = clock.now,
): Promise<Waited> {
  const stacks = render.stacks(cfg);
  const agents = pendingAgents(cfg);
  const step = new Map<string, AgentStep>(agents.map((a) => [a.id, stateOf(STEP, 'pending')]));
  const went: string[] = []; // updated or resumed, in the order they went
  const resumed: Record<string, string[]> = {};
  const deadline = now() + waitHours * 3600;
  const pending = (): AgentCfg[] => agents.filter((a) => step.get(a.id) === 'pending');
  const kindOf = (a: AgentCfg): [StackKind, string | null] => {
    const got = stacks.get(`agentlab-agent-${a.id}`);
    if (!got) throw new Failed(`no stack for agent ${a.id}`);
    return got;
  };

  while (pending().length) {
    for (const a of pending()) {
      if (!deploy.agentBusy(cfg, a)) {
        say(`  ${a.id} is idle: updating it`);
        const [kind, key] = kindOf(a);
        await apply.bridgedSeeds(cfg, plan); // with the chats its companions started while it was busy
        await rollout.deployStack(cfg, `agentlab-agent-${a.id}`, kind, key, plan, true);
        step.set(a.id, moveTo(STEP, step.get(a.id), 'updated'));
        went.push(a.id);
      }
    }
    if (!pending().length || now() >= deadline) break;
    progress({ done: went.length, total: agents.length, item: `${pending()[0]?.id ?? ''} busy` });
    say(
      `  waiting for ${pending()
        .map((a) => a.id)
        .join(', ')} (a T3 turn is running); next check in 5 min`,
    );
    await sleep(CHECK_EVERY_S);
  }
  for (const a of pending()) {
    if (onBusy === 'resume') {
      const waited = waitHours ? `still busy after ${g(waitHours)} h` : 'busy';
      say(`  ${a.id} ${waited}: restarting it (T3 resumes its turns)`);
      const [kind, key] = kindOf(a);
      await apply.bridgedSeeds(cfg, plan);
      resumed[a.id] = await resume(cfg, a, kind, key, plan);
      step.set(a.id, moveTo(STEP, step.get(a.id), 'resumed'));
      went.push(a.id);
    } else {
      say(`  ${a.id} still busy after ${g(waitHours)} h: its update waits for the next run`);
      step.set(a.id, moveTo(STEP, step.get(a.id), 'deferred'));
    }
  }
  if (went.length) await deploy.isolate(cfg, plan);
  return {
    updated: went,
    deferred: [...step].filter(([, s]) => s === 'deferred').map(([id]) => id),
    resumed,
  };
}

// What the next release would change of this install's dependency versions, onto the checkout's HEAD as it is (no
// fetch): read only, for `agentctl update --dry-run`. `before`: the release the install runs now.
export function preview(
  cfg: Cluster,
  before: string = join(safe.releases.dir, 'current'),
): { deps: string[]; guard: string[] } {
  const dir = join(deps.dir(cfg), 'overlay');
  const show = (rel: string): string | undefined => {
    const p = Bun.spawnSync(['git', '-C', CHECKOUT, 'show', `HEAD:${rel}`], { stdout: 'pipe', stderr: 'ignore' });
    return p.success ? p.stdout.toString() : undefined;
  };
  let lines = overlay.plan(show, dir, isFile(join(before, 'versions.json')) ? overlay.reader(before) : null).lines;
  if (!lines.length) lines = ["deps: none change: this install's versions stay as they are"];
  say(`  dry run: the release for ${head()} would take (nothing pulled, built or deployed)`);
  for (const l of lines) say(`  ${l}`);
  const guard = guardPreview();
  for (const l of guard) say(`  ${l}`);
  return { deps: lines, guard };
}

// The release left accepted package upgrades out (main's bun.lock moved on): the watcher runs the deps job now, so
// they come back on this release soon. Best effort: the update never fails for it.
export async function depsAgain(cfg: Cluster, release: string = join(safe.releases.dir, 'current')): Promise<void> {
  const dir = join(deps.dir(cfg), 'overlay');
  const skipped = Object.keys(overlay.skippedIn(release, dir));
  if (!skipped.length) return;
  const key = overlay.staleKeyIn(release, dir);
  if (key && overlay.said(dir, key, 'asked')) return; // asked for this very state already: the deploys after it don't restart the job again
  try {
    const api = client({ runNow: host.runNow }, { base: 'http://host', unix: hostSocket(cfg), timeoutMs: 10_000 });
    await api.runNow({ name: 'deps-upgrade' });
    if (key) overlay.say(dir, key, 'asked');
    say(`  deps: ${skipped.join(', ')} left out of this release: the dependency upgrade runs again now`);
  } catch (error) {
    warn(
      `deps: ${skipped.join(', ')} left out of this release, and the dependency upgrade could not be started now ` +
        `(${(error as Error).message}): it runs at its next schedule`,
    );
  }
}

export { hostSocket };

// What the safe-update checks say now: heavy work, and where a failed deploy would go back to.
export function guardPreview(): string[] {
  const heavy = safe.heavyWork();
  const out = [
    heavy.length
      ? `heavy work running: ${heavy.join('; ')}: a scheduled update would wait up to ${g(safe.HEAVY_WAIT_S / 3600)} h ` +
        'for it, one by hand refuses without --force'
      : 'heavy work: none, an update would deploy now',
  ];
  const current = safe.currentRelease();
  const good = safe.goodRelease();
  out.push(
    `release: current ${current || 'none'}, last good ${good ?? 'not recorded yet (the release an update starts from)'}` +
      '; a deploy that comes up unhealthy goes back to the last good one',
  );
  const held = safe.heldRelease();
  if (held) out.push(`held: ${held} was rolled back; it is not deployed again until HEAD or the dependencies move on`);
  return out;
}

// Run this same command again on the code just pulled: the launcher builds its release first. `checked`: the heavy-work
// guard already cleared it, so the new code doesn't look again.
export function rerun(argv: string[], checked = true): never {
  return privileges.exec([LAUNCHER, ...argv, ...(checked ? ['--pulled'] : [])]);
}

export interface UpdateOptions {
  scheduled?: boolean;
  pulled?: boolean;
  argv?: string[];
  resumeNow?: boolean;
  force?: boolean; // deploy even while heavy work runs
  verbose?: boolean; // every detail, as before; else a line per step (steps.ts)
  sleep?: Sleep;
}

// When the update began, carried over the re-run on the pulled code so the summary times all of it.
const STARTED_ENV = 'AGENTLAB_UPDATE_STARTED';
// When the launcher began this run: the release it built first is part of the update's time.
const LAUNCHED_ENV = 'AGENTLAB_LAUNCHED';

// The update's start: the one a run before the pull carried over, else the launcher's, else now.
export function startedAt(): number {
  return Number(process.env[STARTED_ENV]) || Number(process.env[LAUNCHED_ENV]) || clock.now();
}

export const logPath = (cfg: Cluster): string => join(cfg.data, 'state', 'update.log');

// The pulled code takes over: the steps so far stay on screen, the new process carries on under them.
function handOver(started: number, argv: string[], checked = true): never {
  process.env[STARTED_ENV] = String(started);
  return rerun(argv, checked);
}

// "3 merged, 1 asked to merge" for the companions whose template changed; '' when every one is up to date.
export function templatesLine(results: Record<string, template.Result>): string {
  const counts = new Map<string, number>();
  for (const r of Object.values(results)) {
    const what = r.asked_agent ? 'agent asked' : r.result;
    if (what !== 'up-to-date') counts.set(what, (counts.get(what) ?? 0) + 1);
  }
  return [...counts].map(([what, n]) => `${n} ${what}`).join(', ');
}

// What the agents ended at: "4/4 healthy", "3/4 healthy, 1 waits (busy)".
export function agentsLine(cfg: Cluster, waited: Waited): string {
  const healthy = cfg.agents.filter((a) => health.state(cfg, a)[0] === 'healthy').length;
  const busy = waited.deferred.length ? `, ${waited.deferred.length} waits (busy)` : '';
  return `${healthy}/${cfg.agents.length} healthy${busy}`;
}

// The closing line: how long it took, whether anything rolled out, and whether a failure would have been rolled back.
export function summaryLine(seconds: number, rolledOut: boolean, armed: boolean): string {
  const took = elapsed(seconds);
  return [
    rolledOut ? `rolled out in ${took}` : `nothing changed, checked in ${took}`,
    ...(armed ? ['rollback armed'] : []),
  ].join(' · ');
}

// What is left for someone to do after this update, each with the command or link that does it; none when all is well.
export function nextSteps(cfg: Cluster, r: UpdateRecord): NextStep[] {
  const hub = hubUrls(cfg).url;
  const out: NextStep[] = [];
  for (const [name, t] of Object.entries(r.companion_templates ?? {})) {
    if (!t.asked_agent) continue;
    const agent = cfg.companions.find((c) => c.name === name)?.agent ?? 'its agent';
    const what = t.result === 'conflict' ? 'merge its new template' : 'port its Python changes';
    out.push({ what: `${agent} was asked to ${what} for ${name}: check it went in`, run: `${hub}/companions/${name}` });
  }
  const busy = r.agents_deferred ?? [];
  if (busy.length) {
    out.push({
      what: `${busy.join(', ')} still busy: the update waits for the next run, or restart now (T3 resumes the turn)`,
      run: 'agentctl update --resume',
    });
  }
  if (r.result === 'held') {
    out.push({
      what: `release ${r.release ?? ''} is held after a rollback: deploy it anyway`,
      run: 'agentctl update --force',
    });
  }
  if (r.result === 'postponed')
    out.push({ what: 'heavy work is running: update anyway', run: 'agentctl update --force' });
  for (const c of r.conversions ?? []) {
    if (!c.started) out.push({ what: `the ${c.disk} disk conversion did not start`, run: 'agentctl status' });
  }
  if (cfg.host_agent.enabled && r.result !== 'held' && r.result !== 'postponed') {
    const home = cfg.host_agent.home;
    const missing = Object.entries(hostagent.signedIn(home))
      .filter(([name, ok]) => !ok && !(name === 'codex' && hostagent.codexOff(home)))
      .map(([name]) => name);
    if (missing.length) {
      out.push({
        what: `the host agent is not signed in to ${missing.join(', ')}: sign in on its Sign-ins page`,
        run: hub,
      });
    }
  }
  out.push(...(r.code_index?.next ?? []));
  const held = deps.read(cfg).held;
  if (held.length) {
    out.push({
      what: `${held.length} dependency upgrade${held.length === 1 ? '' : 's'} held back by a failing check`,
      run: 'agentctl doctor',
    });
  }
  return out;
}

// The update's machine, its state and steps written into update.json as it moves.
function progressOf(cfg: Cluster, scheduled: boolean): safe.Progress {
  return new safe.Progress((p) => {
    writeJson(statePath(cfg), { ...last(cfg), at: stamp(), scheduled, state: p.state, steps: p.steps }, 2);
  });
}

function ended(p: safe.Progress): Pick<UpdateRecord, 'state' | 'steps' | 'release'> {
  return { state: p.state, steps: p.steps, release: safe.currentRelease() };
}

export async function runUpdate(cfg: Cluster, configPath: string, opts: UpdateOptions = {}): Promise<UpdateRecord> {
  needRoot('agentctl update');
  const steps = new Steps(!opts.verbose);
  if (!process.env[STARTED_ENV]) steps.title(`agentctl ${(opts.argv ?? ['update']).join(' ')}`); // not again after a pull
  try {
    return await updateSteps(cfg, configPath, opts, steps);
  } catch (error) {
    steps.stop();
    if (steps.on) {
      writeAtomic(logPath(cfg), `${OUT.log.join('\n')}\n`);
      if (steps.failed(error, logPath(cfg))) shown.add(error as object);
    }
    throw error;
  }
}

// Errors the failure panel already showed in full: the command's own error line leaves them out.
export const shown = new WeakSet<object>();

async function updateSteps(cfg: Cluster, configPath: string, opts: UpdateOptions, steps: Steps): Promise<UpdateRecord> {
  const started = startedAt();
  const scheduled = opts.scheduled ?? false;
  const u = cfg.updates;
  const progress = progressOf(cfg, scheduled);
  const plan = new Plan(false);
  // The summary and what is left to do, with the record it ends on.
  const close = (summary: string, r: UpdateRecord, tone: Tone = 'ok'): UpdateRecord => {
    const next = nextSteps(cfg, r);
    if (steps.on) writeAtomic(logPath(cfg), `${OUT.log.join('\n')}\n`);
    steps.done(summary, next, tone);
    return { ...r, next };
  };
  const pulled = (argv: string[], checked = true): never => {
    steps.stop();
    return handOver(started, argv, checked);
  };
  let frm: string;
  let previous: Record<string, string> | null = null;
  let built: string[] = [];
  try {
    const held = process.env['AGENTLAB_HELD'];
    if (held && !opts.force) {
      // the launcher judged the checkout as it was: a newer commit on the branch is a new release, so pull first
      const [before, after] = await steps.run(
        'pull code',
        () => pull(u.branch),
        ([b, a]) => (b === a ? `${a} current` : `${b} → ${a}`),
      );
      if (before !== after) {
        say(`  agentlab ${before} -> ${after}: release ${held} stays held; continuing with the new code`);
        delete process.env['AGENTLAB_HELD'];
        process.env['AGENTLAB_UPDATE_FROM'] = before;
        process.env['AGENTLAB_RELEASE_FROM'] = safe.currentRelease();
        pulled(opts.argv ?? [], false);
      }
      progress.send({ type: 'held' }, held);
      const why = `release ${held} was rolled back after it came up unhealthy: it waits for a newer commit or dependency change`;
      say(`  ${why}`);
      steps.mark('release', 'held', false);
      return close(why, record(cfg, { scheduled, result: 'held', commit: safeHead(), ...ended(progress) }), 'warn');
    }
    if (opts.pulled) progress.send({ type: 'clear' }, 'checked before the pull');
    else {
      const state = await steps.run(
        'heavy work',
        () => safe.guard(progress, { scheduled, force: opts.force ?? false, sleep: opts.sleep }),
        (s) => (s !== 'deploying' ? 'still running' : opts.force ? 'not checked (--force)' : 'none'),
      );
      if (state !== 'deploying') {
        const why = progress.steps.at(-1)?.why ?? '';
        const out = record(cfg, { scheduled, result: 'postponed', error: why, commit: safeHead(), ...ended(progress) });
        if (state === 'refused') {
          throw new Failed(
            `heavy work is running (${why}): nothing was updated; try again later, or agentctl update --force`,
          );
        }
        const later = `heavy work still running after ${g(safe.HEAVY_WAIT_S / 3600)} h: the update waits for its next run`;
        say(`  ${later}`);
        return close(later, out, 'warn');
      }
      const [before, after] = await steps.run(
        'pull code',
        () => pull(u.branch),
        ([b, a]) => (b === a ? `${a} current` : `${b} → ${a}`),
      );
      if (before !== after) {
        say(`  agentlab ${before} -> ${after}; continuing with the new code`);
        process.env['AGENTLAB_UPDATE_FROM'] = before;
        process.env['AGENTLAB_RELEASE_FROM'] = safe.currentRelease(); // where a failed deploy can go back to
        pulled(opts.argv ?? []);
      }
      say(`  agentlab ${after} is current`);
    }
    frm = process.env['AGENTLAB_UPDATE_FROM'] || head();
    if (images.local(cfg)) {
      const needed = images.needed(cfg).length;
      built = await steps.run(
        'build images',
        async () => {
          await install.basePackages(plan); // first: a failing image build leaves apply out
          pins.pruneRolledBack(cfg);
          const stale = images.stale(cfg);
          // an update that builds nothing has nothing to clean or to make room for: it is only refused at the block level
          await storagegc.guard(cfg, plan, 'The update', storagegc.growth(cfg, stale), stale.length > 0);
          // the agent image a rollback goes back to, kept only when a new one is about to replace it
          if (stale.includes('agent')) previous = images.keepPrevious(cfg);
          return await rollout.build(cfg, plan, previous);
        },
        (b) => (b.length ? `${b.length}/${needed} built` : `${needed}/${needed} current`),
      );
    } else {
      const names = images.needed(cfg);
      await steps.run(
        'pull images',
        async () => {
          await install.basePackages(plan);
          pins.pruneRolledBack(cfg);
          await storagegc.guard(cfg, plan, 'The update');
          await images.pull(cfg, plan);
        },
        () => `${names.length}/${names.length}`,
      );
    }
  } catch (error) {
    if (error instanceof Failed && progress.state !== 'refused') {
      record(cfg, { scheduled, result: 'failed', error: error.message, commit: safeHead(), ...ended(progress) });
    }
    throw error;
  }
  let applied: apply.Applied;
  let reloaded: reload.Reloaded;
  let templates: Record<string, template.Result> = {};
  let waited: Waited;
  const armed = safe.rollbackTarget() !== null;
  try {
    const key = applyKey(cfg, configPath);
    const skip = await unchanged(cfg, key);
    applied = await steps.run(
      'apply',
      () => (skip ? NOTHING : apply.apply(cfg, configPath, false, null, false, null, false, false)),
      (a) => {
        if (skip) return 'nothing changed since the last apply';
        const n = deploy.DEPLOYED.size;
        const files = a.changed_files.length ? `, ${a.changed_files.length} files changed` : '';
        const slowest = a.slow?.length ? ` (${a.slow.slice(0, 3).join(', ')})` : '';
        return `${n ? `${n} stack${n === 1 ? '' : 's'} deployed` : 'nothing to deploy'}${files}${slowest}`;
      },
    );
    if (built.length && !deploy.DEPLOYED.size) await storagegc.clean(cfg, plan); // apply cleans after a deploy only
    // the services whose code the new release changed restart where they are, side by side, each on its own health gate
    reloaded = await steps.run(
      'reload',
      () => reload.reload(cfg, plan, opts.sleep),
      (r) => {
        const moved = [...r.restarted, ...r.host.map((u) => u.replace(/^agentlab-|\.service$/g, ''))];
        return moved.length ? `${moved.join(', ')} restarted in place` : 'no service needed a restart';
      },
    );
    // the companions come after the services they reach (the channels service, the hub), so none starts while one restarts
    templates = await template.updateAll(cfg, plan);
    const line = templatesLine(templates);
    const notes = Object.entries(templates)
      .filter(([, r]) => r.asked_agent || r.result === 'conflict')
      .map(([name, r]) => `${name}: template ${r.result}${r.detail ? `: ${r.detail}` : ''}`);
    if (cfg.companions.length) steps.mark('companion templates', line || 'up to date', true, notes);
    const [waitHours, onBusy]: [number, OnBusy] = opts.resumeNow ? [0, 'resume'] : [u.wait_hours, u.on_busy];
    waited = await steps.run(
      'agents',
      async () => {
        const w = await waitForAgents(cfg, plan, waitHours, onBusy, opts.sleep);
        if (w.updated.length) await health.waitReady(cfg);
        return w;
      },
      (w) => agentsLine(cfg, w),
    );
    // the agents recreated just now started on the current release: record it, so the next reload leaves them be
    if (waited.updated.length) await reload.reload(cfg, plan, opts.sleep);
    for (const id of waited.deferred) steps.note(`${id} is busy (a T3 turn runs): its update waits for the next run`);
    progress.send({ type: 'deployed' });
    const down = await steps.run(
      'services',
      () => safe.servicesDown(cfg, opts.sleep, undefined, reloaded.containers),
      (d) => (d ? 'unhealthy' : 'healthy'),
    );
    if (down) throw new Failed(`came up unhealthy: ${down}`);
    progress.send({ type: 'healthy' });
    safe.markGood();
    if (!skip) verified.record(cfg, APPLY_VERIFIED, key);
  } catch (error) {
    throw await rollBack(cfg, configPath, progress, previous, error, scheduled);
  }
  const result: Outcome = waited.deferred.length ? 'deferred' : 'ok';
  const stuck = applied.conversions.filter((c) => !c.started);
  const error = stuck.map((c) => `the ${c.disk} disk conversion did not start: ${c.why}`).join('; ');
  if (error) warn(error);
  const index = await codeIndex(cfg, steps, opts.sleep);
  await depsAgain(cfg);
  const dependencies = deps.read(cfg);
  steps.mark('dependencies', deps.line(dependencies), !dependencies.held.length);
  const rolledOut =
    built.length > 0 ||
    deploy.DEPLOYED.size > 0 ||
    reloaded.restarted.length > 0 ||
    reloaded.host.length > 0 ||
    waited.updated.length > 0;
  const out = record(cfg, {
    scheduled,
    result,
    error,
    conversions: applied.conversions,
    commit_from: frm,
    commit: safeHead(),
    agents_updated: waited.updated,
    agents_deferred: waited.deferred,
    chats_resumed: waited.resumed,
    companion_templates: templates,
    ...(index ? { code_index: index } : {}),
    ...ended(progress),
  });
  const tone: Tone = index?.tone === 'bad' ? 'warn' : 'ok';
  return close(summaryLine(clock.now() - started, rolledOut, armed && rolledOut), out, tone);
}

// After the deploy, the code index's program in every place a coding agent runs, and their indexes: a wrong or missing
// program or a paused index is a failed line (the deploy stays), projects still building are fine. Null when there is no place.
export async function codeIndex(cfg: Cluster, steps: Steps, sleep?: Sleep): Promise<codeindex.Report | null> {
  const places = await codeindex.survey(cfg, { tries: 3, ...(sleep ? { sleep } : {}) });
  if (!places.length) return null;
  const r = codeindex.report(places);
  say(`  code index: ${r.result}`);
  for (const n of r.notes) say(`    ${n}`);
  if (r.tone === 'bad') steps.failedCheck('code index', r.result, r.notes);
  else steps.mark('code index', r.result, r.tone === 'ok', r.notes);
  return r;
}

// A deploy that failed or came up unhealthy: the agent image back to the one before when it changed, then the last good
// release back with its own apply. The error to throw, saying what was rolled back.
async function rollBack(
  cfg: Cluster,
  configPath: string,
  progress: safe.Progress,
  previous: Record<string, string> | null,
  error: unknown,
  scheduled: boolean,
): Promise<Failed> {
  const why = errorText(error);
  progress.send({ type: 'unhealthy' }, why);
  const done: string[] = [];
  if (previous && rollout.agentImageChanged(cfg)) {
    const held = await rollout.rollBackAgentImage(cfg, new Plan(false), previous, why);
    done.push(`the agent image back to the one before${held.length ? `, holding ${held.join(', ')}` : ''}`);
  }
  const release = safe.rollbackTarget() ? safe.rollBack(configPath) : null;
  if (release?.to) done.push(`release ${release.to} back${release.error ? ` (${release.error})` : ''}`);
  const ok = done.length > 0 && !release?.error;
  progress.send({ type: ok ? 'rolledBack' : 'rollbackFailed' }, done.join('; ') || 'nothing to roll back to');
  const message = done.length ? `${why}; rolled ${done.join(' and ')}` : why;
  record(cfg, {
    scheduled,
    result: ok ? 'rolled_back' : 'failed',
    error: message,
    commit: safeHead(),
    ...ended(progress),
    ...(release?.to ? { rolled_back_to: release.to } : {}),
  });
  return error instanceof Failed && !done.length ? error : new Failed(message);
}

function safeHead(): string {
  try {
    return head();
  } catch (error) {
    if (error instanceof Failed) return '';
    throw error;
  }
}
