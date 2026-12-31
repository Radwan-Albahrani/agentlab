// The host's side: one check every few seconds reads memory, autoheal, services, the watchdog and storage, moves each
// incident's machine, and writes the notices the hub pushes (alerts.json). The rules are utils/alerts.ts; the files it
// reads are files.service.ts.
import type { AlertKind, AlertNotice } from '@agentlab/core/host';
import { runtime } from '@agentlab/core/runtime';
import { StallWatch } from '@agentlab/core/stall-rules';
import { wide } from '@agentlab/platform/log/wide';
import { errorText } from '@agentlab/platform/utils/text';
import { basename } from 'node:path';
import { Context, Effect, Layer } from 'effect';
import { askAccounts } from '@/core/accounts-client.ts';
import { failing, CheckFailed } from '@/core/errors.ts';
import { startUnit } from '@/core/run.ts';
import { now } from '@/core/utils/clock.ts';
import { HostContext, type Host, type Tell } from '@/core/host-context.ts';
import { usageOf } from '@/core/utils/disk-budget.ts';
import {
  ALERT_BACKLOG_MS,
  MEMORY_STALL_MIN,
  MEMORY_SOME_AVG10,
  MEMORY_FULL_AVG10,
} from '@/core/utils/host-settings.ts';
import { containersOf, StacksInventoryService } from '@/features/stacks/index.ts';
import { hostAgentFolder } from '@/features/storage/index.ts';
import { AlertsFilesService, type AlertsFiles } from './files.service.ts';
import {
  apply,
  autohealLog,
  autohealTexts,
  capped,
  cappedReading,
  DOCKER_SCOPE,
  foreign,
  forget,
  healthOf,
  HOST_AGENT,
  HOST_AGENT_UNIT,
  labelsOf,
  loadFile,
  memoryReading,
  oneCrossing,
  open,
  plain,
  recentRestarts,
  servicesReadings,
  STALL_KEY,
  stallReading,
  storageReadings,
  watchdogReadings,
  whoIs,
  type AlertsFile,
  type Limited,
  type Reading,
  type Who,
  tellsAgain,
  trimDue,
} from './utils/alerts.ts';
import {
  JOB_KEY,
  jobReading,
  jobText,
  lately,
  memguardLog,
  OFTEN,
  OFTEN_KILLS,
  oftenReading,
  repeated,
  type JobKill,
} from './utils/job-kills.ts';

export interface AlertsApplier {
  // one look: every sensor's readings through their machines, the file saved; the notices it wrote. A sensor that fails
  // is skipped (the loop's guard logs it) only after the others ran.
  readonly look: (at?: number) => Effect.Effect<AlertNotice[], CheckFailed>;
  readonly check: Effect.Effect<void, CheckFailed>;
  readonly notices: Effect.Effect<AlertNotice[]>; // the recent ones, newest first
}

const TRIM_UNIT = 'agentlab-fstrim.service';

export class AlertsApplierService extends Context.Service<AlertsApplierService, AlertsApplier>()(
  'agentlab/alerts/AlertsApplierService',
) {
  static make(host: Host, files: AlertsFiles, inventory: StacksInventoryService['Service']): AlertsApplier {
    const docker = (cmd: string[]) => Effect.promise(() => host.run(cmd));
    const load = (): AlertsFile => loadFile(host.store.load('alerts.json'));

    // The name kept for a container, else worked out now from the containers.json row and its labels, and kept.
    const named = (file: AlertsFile, container: string): Effect.Effect<Who> =>
      Effect.gen(function* naming() {
        const kept = file.names[container];
        if (kept) return kept;
        const row = containersOf(host.store)?.items.find((r) => r.name === container);
        const { code, out } = yield* docker(['docker', 'inspect', '-f', '{{json .Config.Labels}}', container]);
        const seen = { stack: row?.stack ?? '', service: row?.service ?? '', labels: labelsOf(code, out) };
        const who = whoIs(host.cluster(), container, seen);
        file.names[container] = who;
        return who;
      });

    // A cgroup's incident name and who it is: a container by its name, a unit by its own.
    const cgroupWho = (file: AlertsFile, path: string): Effect.Effect<[string, Who]> =>
      Effect.gen(function* naming() {
        const id = DOCKER_SCOPE.exec(path)?.[1];
        if (id) {
          const { code, out } = yield* docker(['docker', 'inspect', '-f', '{{.Name}}', id]);
          const container = out.trim().replace(/^\//, '');
          if (code === 0 && container) return [container, yield* named(file, container)] as [string, Who];
        }
        const unit = basename(path).replace(/\.(service|scope|slice)$/, '');
        return [unit, id ? foreign(unit) : plain(unit)] as [string, Who]; // a container gone by now was a throwaway
      });

    // The host's memory, and when it stalls, who is stalling: cgroups at their own limit get an unpushed notice each, and
    // the host alert stays for what they do not explain or for low available memory.
    const memoryReadings = (file: AlertsFile): Effect.Effect<Reading[]> =>
      Effect.gen(function* sensing() {
        const s = yield* files.memory;
        if (!s) return [];
        const stalled = s.some >= MEMORY_SOME_AVG10 || s.full >= MEMORY_FULL_AVG10;
        const stalls = stalled ? yield* files.stalls : [];
        const out: Reading[] = [];
        const caps = new Map<string, Limited>();
        for (const st of stalls) if (st.cap && st.some >= MEMORY_STALL_MIN) caps.set(st.cap.path, st.cap);
        const seen = new Set<string>();
        const reached: { cap: Limited; name: string; who: Who }[] = [];
        for (const cap of caps.values()) {
          const [name, who] = yield* cgroupWho(file, cap.path);
          if (!who.foreign) reached.push({ cap, name, who });
        }
        const agents = reached.filter((r) => r.who.agent || r.name === HOST_AGENT_UNIT);
        for (const { cap, name, who } of reached) {
          // a group at its limit with an agent under it at its own is that agent's incident
          if (agents.some((a) => a.cap.path.startsWith(`${cap.path}/`))) continue;
          seen.add(`memory:${name}`);
          out.push(cappedReading(`memory:${name}`, who, cap));
        }
        for (const key of open(file, 'memory')) {
          if (key === 'memory' || key === STALL_KEY || key.startsWith(JOB_KEY) || seen.has(key)) continue;
          const name = key.slice('memory:'.length);
          out.push(cappedReading(key, file.names[name] ?? plain(name), null));
        }
        const top: string[] = [];
        for (const st of [...stalls].sort((a, b) => b.some - a.some).slice(0, 3)) {
          if (st.some < MEMORY_STALL_MIN) break;
          top.push(`${(yield* cgroupWho(file, st.path))[1].name} (${Math.round(st.some)}%)`);
        }
        return [memoryReading(s, { explained: capped(stalls), top }), ...out];
      });

    // Whose container or unit the memory guard ended a job in: an agent's id, else the host agent's (the other
    // containers in agentlab.slice are its own).
    const jobOwner = (cgroup: string): Effect.Effect<string> =>
      Effect.gen(function* owning() {
        const id = DOCKER_SCOPE.exec(cgroup)?.[1];
        if (id) {
          for (const agent of host.cluster().agents) {
            const cid = yield* Effect.orDie(inventory.agentContainer(host, agent.id));
            if (cid && id.startsWith(cid)) return agent.id;
          }
        }
        return HOST_AGENT;
      });

    // The memory guard's kills: each agent's incidents (one unpushed, one pushed once it keeps happening), and what each
    // agent is told (every time, in the job's chat).
    const jobReadings = (file: AlertsFile, at: number, tells: Tell[]): Effect.Effect<Reading[]> =>
      Effect.gen(function* sensing() {
        const [kills, offset] = yield* files.kills(memguardLog(host.paths.watch), file.memguard.offset);
        file.memguard.offset = offset;
        const ended = new Map<string, JobKill>();
        for (const k of kills) {
          if (at - k.at > ALERT_BACKLOG_MS) continue;
          const owner = yield* jobOwner(k.cgroup);
          ended.set(owner, k);
          lately(file.memguard.recent, owner, at, k);
          const text = jobText(k, repeated(file.memguard.seen, owner, k));
          tells.push({ agents: [owner], title: 'A job was ended for its memory', text, chat: k.thread });
        }
        const nameOf = (owner: string): string => (owner === HOST_AGENT ? 'The host agent' : `${owner} (agent)`);
        const owners = new Set(ended.keys());
        for (const key of open(file, 'memory')) {
          if (key.startsWith(JOB_KEY)) owners.add(key.slice(JOB_KEY.length).replace(OFTEN, ''));
        }
        return [...owners].flatMap((owner) => {
          const [key, k] = [JOB_KEY + owner, ended.get(owner)];
          const count = lately(file.memguard.recent, owner, at);
          const often = count >= OFTEN_KILLS || file.machines[key + OFTEN];
          return [
            jobReading(key, nameOf(owner), k),
            ...(often ? [oftenReading(key + OFTEN, nameOf(owner), k, count)] : []),
          ];
        });
      });

    // The server stalling under its VM; the verdict is kept for `agentctl status` and the autoheal script to read.
    const stallWatch = new StallWatch();
    const stallReadings = (at: number): Effect.Effect<Reading[]> =>
      Effect.gen(function* sensing() {
        const sample = yield* files.stall(at);
        if (!sample) return [];
        const verdict = stallWatch.look(sample);
        host.store.dump('stall.json', { at, stalled: verdict.stalled, numbers: verdict.numbers });
        return [stallReading(verdict)];
      });

    const autohealReadings = (file: AlertsFile, at: number): Effect.Effect<Reading[]> =>
      Effect.gen(function* sensing() {
        const [restarts, offset] = yield* files.restarts(autohealLog(host.paths.watch), file.autoheal.offset);
        file.autoheal.offset = offset;
        const out: Reading[] = [];
        const fired = new Set<string>();
        for (const r of recentRestarts(restarts, at)) {
          const key = `autoheal:${r.container}`;
          fired.add(key);
          out.push({ key, kind: 'autoheal', event: 'fire', ...autohealTexts(yield* named(file, r.container), r) });
        }
        for (const key of open(file, 'autoheal')) {
          if (fired.has(key)) continue;
          const name = key.slice('autoheal:'.length);
          const inspected = yield* docker([
            'docker',
            'inspect',
            '-f',
            '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}',
            name,
          ]);
          const health = healthOf(inspected.code, inspected.out);
          if (health === 'starting') continue;
          const event = health === 'down' ? 'bad' : 'good';
          out.push({ key, kind: 'autoheal', event, ...autohealTexts(yield* named(file, name)) });
        }
        return out;
      });

    const watchdog = (file: AlertsFile, at: number): Effect.Effect<Reading[]> =>
      Effect.gen(function* sensing() {
        const path = host.cluster().alerts.watchdog_log;
        const text = path ? yield* files.tail(path) : null;
        return watchdogReadings(text, file, at);
      });

    // Which agent's Accounts app to ask, and in which container (none: the host agent's); undefined while it isn't running.
    const reachOf = (id: string): Effect.Effect<{ agentId: string; cid: string | null } | undefined> =>
      Effect.gen(function* reaching() {
        if (id === HOST_AGENT) {
          const ha = host.cluster().host_agent;
          return ha && hostAgentFolder(host) ? { agentId: ha.id, cid: null } : undefined;
        }
        const agent = host.cluster().agents.find((a) => a.id === id);
        const cid = agent ? yield* Effect.orDie(inventory.agentContainer(host, id)) : undefined;
        return cid ? { agentId: id, cid } : undefined;
      });

    // The notice in each agent's T3 through its Accounts app (an open chat, else a chat of its own); the chat one of its
    // kind started is kept in the file, so the next goes there while it is open. One that refused is a line in the
    // activity log.
    const tellAgents = (file: AlertsFile, kind: AlertKind, tell: Tell): Effect.Effect<void> =>
      Effect.gen(function* telling() {
        for (const id of tell.agents) {
          const reach = yield* reachOf(id);
          if (!reach) continue;
          const kept = `${id}:${kind}`;
          const ask = { text: tell.text, title: tell.title, chat: file.chats[kept] ?? '', about: tell.chat ?? '' };
          const sent = yield* Effect.promise(() =>
            askAccounts(host, reach.agentId, reach.cid, runtime.notice, ask).then(
              (answer) => answer,
              (error: unknown) => errorText(error),
            ),
          );
          if (typeof sent === 'string') {
            host.events.record('alert', `Could not tell ${id} in T3`, sent, false);
            continue;
          }
          if (sent.own) file.chats[kept] = sent.chat;
          else if (sent.chat !== tell.chat) delete file.chats[kept];
        }
      });

    const look = (at = now()): Effect.Effect<AlertNotice[], CheckFailed> =>
      Effect.gen(function* looking() {
        const file = load();
        const readings: Reading[] = [];
        const failed: string[] = [];
        const sense = (name: string, read: Effect.Effect<Reading[]>): Effect.Effect<void> =>
          read.pipe(
            Effect.flatMap((got) =>
              Effect.sync(() => {
                readings.push(...got);
              }),
            ),
            Effect.catchDefect((error) =>
              Effect.sync(() => {
                failed.push(`${name}: ${(error as Error).message}`);
              }),
            ),
          );
        const jobTells: Tell[] = [];
        yield* sense('memory', memoryReadings(file));
        yield* sense('job kills', jobReadings(file, at, jobTells));
        yield* sense('stall', stallReadings(at));
        yield* sense('autoheal', autohealReadings(file, at));
        yield* sense(
          'services',
          Effect.sync(() => servicesReadings(containersOf(host.store), file, host.cluster(), at)),
        );
        yield* sense('watchdog', watchdog(file, at));
        if (trimDue(usageOf(host.store)?.budget?.wsl ?? undefined, file, at)) {
          file.trimmed = at;
          yield* Effect.promise(() => startUnit(host.run, TRIM_UNIT));
        }
        yield* sense(
          'storage',
          Effect.sync(() =>
            storageReadings(usageOf(host.store), file, host.cluster(), hostAgentFolder(host) !== '', at),
          ),
        );
        const applied = apply(file, readings, at);
        for (const n of applied) host.events.record('alert', n.title, n.body, n.phase !== 'alert');
        const notices = oneCrossing(file, applied);
        forget(file);
        const tells: [AlertKind, Tell][] = jobTells.map((tell) => ['memory', tell]);
        for (const n of notices) {
          const tell = n.phase === 'alert' ? readings.find((r) => r.key === n.key)?.tell : undefined;
          if (tell) tells.push([n.kind, tell]);
        }
        for (const tell of tellsAgain(file, readings, notices)) tells.push(['storage', tell]);
        host.store.dump('alerts.json', file);
        // space freed in the pool only reaches the disk under it once it is trimmed
        if (notices.some((n) => n.kind === 'storage')) yield* Effect.promise(() => startUnit(host.run, TRIM_UNIT));
        for (const [kind, tell] of tells) yield* tellAgents(file, kind, tell);
        if (tells.length) host.store.dump('alerts.json', file);
        if (failed.length)
          return yield* Effect.fail(new CheckFailed({ check: 'alerts', why: `Error: ${failed.join('; ')}` }));
        return notices;
      }).pipe(Effect.catchDefect((error) => Effect.fail(failing('alerts')(error))));

    return {
      look,
      check: Effect.suspend(() => look()).pipe(Effect.asVoid, wide('host.alerts.check')),
      notices: Effect.sync(() => load().notices),
    };
  }

  static readonly layer: Layer.Layer<
    AlertsApplierService,
    never,
    HostContext | AlertsFilesService | StacksInventoryService
  > = Layer.effect(
    AlertsApplierService,
    Effect.gen(function* make() {
      const host = yield* HostContext;
      const files = yield* AlertsFilesService;
      const inventory = yield* StacksInventoryService;
      return AlertsApplierService.of(AlertsApplierService.make(host, files, inventory));
    }),
  );
}
