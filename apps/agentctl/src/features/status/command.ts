// `agentctl status`: agents, health, memory and disk at a glance, plus the host's jobs and dependencies.
import { Context, Effect, Layer } from 'effect';
import type { Cluster } from '@/core/config.ts';
import { Needs } from '@/core/errors.ts';
import { Util, type UtilApi } from '@/core/util.ts';
import { deps } from '@/features/deps/index.ts';
import { hostagent } from '@/features/host-agent/index.ts';
import { privileges } from '@/features/privileges/index.ts';
import { template } from '@/features/companions/index.ts';
import { StacksQueuesService, type StacksQueues } from '@/features/stacks/index.ts';
import { convert, disks } from '@/features/storage/index.ts';
import { update } from '@/features/updates/index.ts';
import { StatusCollectService, type StatusCollect } from './collect.service.ts';
import type { Fails } from '@/core/utils/calling.ts';
import { agentLine, budgetLine, headline, jobLine, type Status } from './utils/status.ts';

// The code that is not on Effect yet, which status shows (a test hands its own).
export interface StatusLegacy {
  dockerOk: () => boolean;
  conversions: Pick<typeof convert, 'lines'>;
  budget: Pick<typeof disks, 'budget'>;
  hostagent: Pick<typeof hostagent, 'collect' | 'codexOff'>;
  update: Pick<typeof update, 'last'>;
  deps: Pick<typeof deps, 'read' | 'line'>;
  template: Pick<typeof template, 'statePath' | 'summary'>;
}

export interface StatusRun {
  // the cluster's state, said line by line and returned whole (for --json)
  readonly show: (cfg: Cluster) => Effect.Effect<Status, Fails>;
}

export class StatusCommand extends Context.Service<StatusCommand, StatusRun>()('agentlab/status/StatusCommand') {
  static make(util: UtilApi, collect: StatusCollect, queues: StacksQueues, outside: StatusLegacy): StatusRun {
    return {
      show: (cfg) =>
        Effect.gen(function* showing() {
          if (!(yield* util.isRoot) && !outside.dockerOk()) {
            const e = new Needs(
              'status reads Docker, which this user cannot reach: run `sudo agentctl status` (or join the docker group)',
            );
            e.result = { needs: 'sudo', command: 'sudo agentctl status' };
            return yield* e;
          }
          const s = yield* collect.collect(cfg);
          yield* util.say(headline(cfg));
          yield* util.say(
            `  core: ${Object.entries(s.core)
              .map(([k, v]) => `${k} ${v}`)
              .join('  ')}`,
          );
          for (const a of s.agents) yield* util.say(agentLine(a));
          s.conversions = Object.fromEntries(
            [...outside.conversions.lines(cfg)].map(([disk, [, text]]) => [disk, text]),
          );
          for (const [disk, text] of Object.entries(s.conversions)) yield* util.say(`  ${disk} disk: ${text}`);
          s.budget = outside.budget.budget(cfg);
          yield* util.say(`  disk budget: ${s.budget ? budgetLine(s.budget) : 'not measured yet'}`);
          for (const c of s.companions) {
            const mine = c.status ? `  ${c.status}` : '';
            yield* util.say(`  companion ${c.name.padEnd(10)} ${c.state} ${c.health}${mine}  (agent ${c.agent})`);
          }
          if (cfg.host_agent.enabled) {
            const h = outside.hostagent.collect(cfg);
            s.host_agent = h;
            const out = Object.entries(h.signed_in)
              .filter(([name, ok]) => !ok && !(name === 'codex' && outside.hostagent.codexOff(cfg.host_agent.home)))
              .map(([name]) => name);
            const signed = out.length ? `not signed in to ${out.join(', ')}` : 'signed in';
            yield* util.say(
              `  host agent     ${(h.active ? 'running' : 'stopped').padEnd(18)} ${h.url}  ${signed}  (root on this host)`,
            );
          }
          const last = outside.update.last(cfg);
          s.update = last;
          if (Object.keys(last).length) {
            const later = last.agents_deferred?.length ? `; waiting: ${last.agents_deferred.join(', ')}` : '';
            const err = last.error ? `: ${last.error}` : '';
            yield* util.say(`  update ${last.at ?? '?'} ${last.result ?? '?'}${err} (${last.commit ?? ''})${later}`);
          }
          const d = outside.deps.read(cfg);
          s.dependencies = { ...d, line: outside.deps.line(d) };
          yield* util.say(`  dependencies: ${s.dependencies.line}`);
          s.jobs = yield* queues.hostJobs();
          for (const j of s.jobs ?? []) yield* util.say(`  job ${jobLine(j)}`);
          s.companion_templates = yield* util.loadObject(outside.template.statePath(cfg));
          for (const line of outside.template.summary(cfg)) yield* util.say(`  companion ${line}`);
          s.old_docket = yield* collect.oldDocket(cfg);
          for (const o of s.old_docket) {
            yield* util.say(`  ${o.agent}: old Docket files, safe to delete: ${o.paths.join(' ')}`);
          }
          return s;
        }),
    };
  }

  static layer: Layer.Layer<StatusCommand, never, Util | StatusCollectService | StacksQueuesService> = Layer.effect(
    StatusCommand,
    Effect.gen(function* made() {
      return StatusCommand.of(
        StatusCommand.make(yield* Util, yield* StatusCollectService, yield* StacksQueuesService, {
          dockerOk: () => privileges.dockerOk(),
          conversions: convert,
          budget: disks,
          hostagent,
          update,
          deps,
          template,
        }),
      );
    }),
  );
}
