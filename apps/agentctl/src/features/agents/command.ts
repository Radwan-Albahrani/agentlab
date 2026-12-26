// `agentctl agent add | set | remove | list | adopt`.
import { BUILD_SHARE_WORDS } from '@agentlab/core/build-rules';
import { T3_CHOICE_WORDS, t3Allowed, t3Choice, type T3Choice } from '@agentlab/core/t3-connect-rules';
import { httpRefusal, publicCluster, t3ConnectFor, withHostAgent } from '@agentlab/platform/cluster';
import { readInstructions, saveInstructions, sharedFile, tooLong } from '@agentlab/platform/files/instructions';
import { Context, Effect, Layer } from 'effect';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  agent as agentOf,
  Config,
  HOST_AGENT_ID,
  person,
  type AgentCfg,
  type Cluster,
  type ConfigApi,
} from '@/core/config.ts';
import { hostagent } from '@/features/host-agent/index.ts';
import { Failed, Needs, Plan, Util, type UtilApi } from '@/core/util.ts';
import * as tomledit from '@/core/utils/tomledit.ts';
import { ApplyCommand, type Apply } from '@/features/apply/command.ts';
import type { Applied } from '@/features/apply/index.ts';
import {
  ApiError,
  NetworkApiService,
  NetworkSetupService,
  type NetworkApi,
  type NetworkSetup,
} from '@/features/network/index.ts';
import { StacksDeployService, render, type StacksDeploy } from '@/features/stacks/index.ts';
import { diskimages, StorageDisksService, type StorageDisks } from '@/features/storage/index.ts';
import { worked, type Fails } from '@/core/utils/calling.ts';
import { edited, keptDisk, limits, nextPorts, rowLine, rowOf, type AgentRow } from './utils/agents.ts';

export interface Agents {
  readonly listing: (cfg: Cluster) => Effect.Effect<AgentRow[]>;
  readonly adopt: (cfg: Cluster, agentId: string) => Effect.Effect<{ adopted: string | null }, Fails>;
  readonly add: (
    configPath: string,
    agentId: string,
    owner: string,
    dry?: boolean,
    memory?: string | null,
    cpus?: string | null,
  ) => Effect.Effect<Applied, Fails>;
  // with Cloudflare set up, its names and routes follow the agents (pair hosts, the people allowed in)
  readonly cloudflareNames: (configPath: string) => Effect.Effect<void, Fails>;
  // change an agent's memory or CPUs; apply redeploys only that agent (once it is not mid-turn)
  readonly setLimits: (
    configPath: string,
    agentId: string,
    memory?: string | null,
    cpus?: string | null,
    dry?: boolean,
  ) => Effect.Effect<Applied, Fails>;
  // what agents may use T3 Connect for: [t3] connect, or with an agent its own setting ('default' drops it); apply
  // redeploys only the agents it changes
  readonly setT3: (
    configPath: string,
    choice: string,
    agentId?: string | null,
    dry?: boolean,
  ) => Effect.Effect<Applied, Fails>;
  // [defaults] cpus: what agents without their own get, 'auto' or a number; apply redeploys the ones it changes
  readonly setDefaultCpus: (configPath: string, cpus: string, dry?: boolean) => Effect.Effect<Applied, Fails>;
  // [builds] share: who may find whose shared builds; Docket reads it from cluster.json, so no agent restarts
  readonly setBuildShare: (configPath: string, choice: string, dry?: boolean) => Effect.Effect<Applied, Fails>;
  // "Instructions for everyone": a file's text ('-' is stdin), or none; the agents read it as it changes, no apply
  readonly setInstructions: (configPath: string, file: string | null) => Effect.Effect<{ characters: number }, Fails>;
  readonly showInstructions: (configPath: string) => Effect.Effect<{ text: string }, Fails>;
  // whether published ports take plain http: [auth.tailscale] http, or with an agent (or "host") its own tailscale_http
  readonly setHttp: (
    configPath: string,
    choice: string,
    agentId?: string | null,
    dry?: boolean,
  ) => Effect.Effect<Applied, Fails>;
  // what becomes of the agent's per-person disk, which `agent remove` keeps: said, so nobody thinks it went
  readonly personDisk: (cfg: Cluster, a: AgentCfg) => Effect.Effect<string[]>;
  readonly remove: (
    configPath: string,
    agentId: string,
    keepData?: boolean,
    yes?: boolean,
    dry?: boolean,
  ) => Effect.Effect<{ plan: string[] }, Fails>;
}

export class AgentsCommand extends Context.Service<AgentsCommand, Agents>()('agentlab/agents/AgentsCommand') {
  static make(
    util: UtilApi,
    config: ConfigApi,
    apply: Apply,
    deploy: StacksDeploy,
    api: NetworkApi,
    setup: NetworkSetup,
    storageDisks: StorageDisks,
  ): Agents {
    const listing = (cfg: Cluster): Effect.Effect<AgentRow[]> =>
      Effect.gen(function* listed() {
        const rows = cfg.agents.map(rowOf);
        for (const r of rows) yield* util.say(rowLine(r));
        return rows;
      });

    const adopt = (cfg: Cluster, agentId: string): Effect.Effect<{ adopted: string | null }, Fails> =>
      Effect.gen(function* adopting() {
        yield* util.needRoot('agentctl agent adopt');
        const a = yield* worked(() => agentOf(cfg, agentId));
        if (yield* apply.adopt(a, new Plan(false, util))) return { adopted: agentId };
        yield* util.say(
          `  ${agentId}: nothing to do (already onboarded, or no Claude / Codex sign-in in ${a.path}/home)`,
        );
        return { adopted: null };
      });

    const cloudflareNames = (configPath: string): Effect.Effect<void, Fails> =>
      Effect.gen(function* naming() {
        const cfg = yield* config.load(configPath);
        if (!(yield* api.configured(cfg))) return;
        if (cfg.auth.ingress !== 'cloudflared' && cfg.auth.mode !== 'cloudflare-access') return;
        yield* util.say('Cloudflare: updating names, routes and who may sign in');
        yield* setup.setup(cfg, new Plan(false, util), configPath).pipe(
          Effect.catchIf(
            (error): error is Failed | ApiError => error instanceof Failed || error instanceof ApiError,
            (error) =>
              util.warn(
                `the agents are up, but Cloudflare was not updated: ${error.message} (agentctl cloudflare setup retries it)`,
              ),
          ),
        );
      });

    const add = (
      configPath: string,
      agentId: string,
      owner: string,
      dry = false,
      memory: string | null = null,
      cpus: string | null = null,
    ): Effect.Effect<Applied, Fails> =>
      Effect.gen(function* adding() {
        const text = yield* Effect.sync(() => readFileSync(configPath, 'utf8'));
        const asked = yield* worked(() => limits(memory, cpus));
        const extra = Object.fromEntries(
          Object.entries(asked).filter((e): e is [string, string | number] => e[1] !== null),
        );
        const current = yield* config.loads(text);
        const ports = yield* worked(() => nextPorts(current));
        const next = yield* edited(() => tomledit.addAgent(text, agentId, owner.toLowerCase(), extra, ports));
        if (Object.keys(ports).length) {
          yield* util.say(
            `${agentId} is published like the others: ${Object.entries(ports)
              .map(([t, p]) => `${t} ${p}`)
              .join(', ')}`,
          );
        }
        const cfg = yield* config.loads(next);
        if (dry) {
          yield* new Plan(true, util).change(`add agent ${agentId} (${owner}) to ${configPath}`);
          return yield* apply.apply(cfg, configPath, true);
        }
        yield* util.needRoot('agentctl agent add');
        yield* util.editKeeping(configPath, next);
        yield* util.say(`added ${agentId} (${owner}) to ${configPath}`);
        const out = yield* apply.apply(cfg, configPath);
        yield* cloudflareNames(configPath);
        return out;
      });

    const setLimits = (
      configPath: string,
      agentId: string,
      memory: string | null = null,
      cpus: string | null = null,
      dry = false,
    ): Effect.Effect<Applied, Fails> =>
      Effect.gen(function* setting() {
        const text = yield* Effect.sync(() => readFileSync(configPath, 'utf8'));
        yield* Effect.flatMap(config.load(configPath), (cfg) => worked(() => agentOf(cfg, agentId)));
        const changes = yield* worked(() => limits(memory, cpus));
        if (!Object.keys(changes).length) return yield* new Needs('nothing to change: give --memory and/or --cpus');
        let next = text;
        for (const [key, value] of Object.entries(changes)) {
          const before = next;
          next = yield* edited(() => tomledit.setAgentKey(before, agentId, key, value));
        }
        const cfg = yield* config.loads(next);
        const a = yield* worked(() => agentOf(cfg, agentId));
        yield* util.say(`${agentId}: ${a.memory} memory, ${a.cpus === 'auto' ? 'shared' : a.cpus} CPUs`);
        if (dry) return yield* apply.apply(cfg, configPath, true);
        yield* util.needRoot('agentctl agent set');
        yield* util.editKeeping(configPath, next);
        return yield* apply.apply(cfg, configPath);
      });

    // [host_agent] t3_connect: off or notifications only; off also unlinks its T3, which no policy does on the host
    const setHostT3 = (configPath: string, choice: string, dry: boolean): Effect.Effect<Applied, Fails> =>
      Effect.gen(function* setting() {
        if (choice !== 'off' && choice !== 'publish') {
          return yield* new Needs(
            'the host agent takes "off" or "publish": it is root on this machine, so it never gets remote access',
          );
        }
        if (!(yield* config.load(configPath)).host_agent.enabled) {
          return yield* new Needs('the host agent is off: set [host_agent] enabled = true first');
        }
        const text = yield* Effect.sync(() => readFileSync(configPath, 'utf8'));
        const next = tomledit.setKey(text, 'host_agent', 't3_connect', t3Allowed(choice));
        const cfg = yield* config.loads(next);
        yield* util.say(`host agent: T3 Connect "${T3_CHOICE_WORDS[choice]}"`);
        if (dry) return yield* apply.apply(cfg, configPath, true);
        yield* util.needRoot('agentctl t3 set');
        yield* util.editKeeping(configPath, next);
        if (choice === 'off') {
          let linked = false;
          for (const file of hostagent.t3LinkFiles(cfg)) linked ||= yield* util.isFile(file);
          if (linked) {
            const [rc, out] = yield* util.run(hostagent.t3Unlink(cfg), { check: false });
            if (rc) yield* util.warn(`the host agent's T3 is still linked to T3 Connect: ${out.trim().slice(-200)}`);
          }
        }
        return yield* apply.apply(cfg, configPath);
      });

    const setT3 = (
      configPath: string,
      choice: string,
      agentId: string | null = null,
      dry = false,
    ): Effect.Effect<Applied, Fails> =>
      Effect.gen(function* setting() {
        if (agentId === HOST_AGENT_ID) return yield* setHostT3(configPath, choice, dry);
        const text = yield* Effect.sync(() => readFileSync(configPath, 'utf8'));
        const allowed = choice === 'default' ? null : t3Allowed(choice as T3Choice); // the CLI takes only these
        if (allowed === null && !agentId)
          return yield* new Needs('"default" drops an agent’s own setting: give --agent');
        if (agentId) yield* Effect.flatMap(config.load(configPath), (cfg) => worked(() => agentOf(cfg, agentId)));
        const next = agentId
          ? yield* edited(() => tomledit.setAgentKey(text, agentId, 't3_connect', allowed))
          : tomledit.setKey(text, 't3', 'connect', allowed);
        const cfg = yield* config.loads(next);
        for (const a of cfg.agents)
          yield* util.say(`${a.id}: T3 Connect "${T3_CHOICE_WORDS[t3Choice(t3ConnectFor(cfg, a))]}"`);
        if (dry) return yield* apply.apply(cfg, configPath, true);
        yield* util.needRoot('agentctl t3 set');
        yield* util.editKeeping(configPath, next);
        return yield* apply.apply(cfg, configPath);
      });

    const setDefaultCpus = (configPath: string, cpus: string, dry = false): Effect.Effect<Applied, Fails> =>
      Effect.gen(function* setting() {
        const value = (yield* worked(() => limits(null, cpus)))['cpus'];
        if (value === null) return yield* new Needs('give a number, or "auto" to share the machine');
        const text = yield* Effect.sync(() => readFileSync(configPath, 'utf8'));
        const next = tomledit.setKey(text, 'defaults', 'cpus', value);
        const cfg = yield* config.loads(next);
        for (const a of cfg.agents) yield* util.say(rowLine(rowOf(a)));
        if (dry) return yield* apply.apply(cfg, configPath, true);
        yield* util.needRoot('agentctl cpus set');
        yield* util.editKeeping(configPath, next);
        return yield* apply.apply(cfg, configPath);
      });

    const setBuildShare = (configPath: string, choice: string, dry = false): Effect.Effect<Applied, Fails> =>
      Effect.gen(function* setting() {
        const text = yield* Effect.sync(() => readFileSync(configPath, 'utf8'));
        const next = tomledit.setKey(text, 'builds', 'share', choice);
        const cfg = yield* config.loads(next);
        yield* util.say(`shared builds: ${BUILD_SHARE_WORDS[cfg.builds.share].title}`);
        if (dry) return yield* apply.apply(cfg, configPath, true);
        yield* util.needRoot('agentctl builds share');
        yield* util.editKeeping(configPath, next);
        return yield* apply.apply(cfg, configPath);
      });

    const setInstructions = (configPath: string, file: string | null): Effect.Effect<{ characters: number }, Fails> =>
      Effect.gen(function* setting() {
        const text = file === null ? '' : yield* worked(() => readFileSync(file === '-' ? 0 : file, 'utf8'));
        const why = tooLong(text);
        if (why) return yield* new Needs(why);
        const cfg = yield* config.load(configPath);
        yield* util.needRoot('agentctl instructions');
        const kept = yield* saveInstructions(cfg.data, text).pipe(
          Effect.mapError((error) => new Failed(`the instructions were not written: ${error.message}`)),
        );
        yield* util.say(
          kept
            ? `instructions for everyone: ${kept.length} characters; new chats get them within a minute`
            : 'instructions for everyone: removed',
        );
        return { characters: kept.length };
      });

    const showInstructions = (configPath: string): Effect.Effect<{ text: string }, Fails> =>
      Effect.gen(function* showing() {
        const cfg = yield* config.load(configPath);
        const text = yield* Effect.sync(() => readInstructions(sharedFile(join(cfg.data, 'rendered'))));
        yield* util.say(text || 'no instructions for everyone');
        return { text };
      });

    const setHttp = (
      configPath: string,
      choice: string,
      agentId: string | null = null,
      dry = false,
    ): Effect.Effect<Applied, Fails> =>
      Effect.gen(function* setting() {
        const to = choice as 'on' | 'off' | 'default'; // the CLI takes only these
        if (to === 'default' && !agentId)
          return yield* new Needs('"default" drops an agent’s own setting: give --agent');
        const now = yield* config.load(configPath);
        if (!now.auth.tailscale?.https) {
          return yield* new Needs(
            'there is nothing to switch: plain http is the only way in until [auth.tailscale] https = true',
          );
        }
        if (agentId === HOST_AGENT_ID) {
          if (!now.host_agent.enabled) {
            return yield* new Needs('the host agent is off: set [host_agent] enabled = true first');
          }
          if (now.host_agent.address_set) {
            return yield* new Needs(
              '[host_agent] address in cluster.toml says where its T3 listens, over this switch: remove that line first',
            );
          }
        } else if (agentId) yield* worked(() => agentOf(now, agentId));
        // refused before anything is written: switching off a port HTTPS does not serve would lock people out
        const seen = publicCluster(now);
        const refusal = httpRefusal(withHostAgent(seen, seen), agentId ?? '', to);
        if (refusal) return yield* new Needs(`${refusal} Run agentctl apply, then agentctl doctor.`);
        const text = yield* Effect.sync(() => readFileSync(configPath, 'utf8'));
        const value = to === 'default' ? null : to === 'on';
        let next: string;
        if (!agentId) next = tomledit.setKey(text, 'auth.tailscale', 'http', value);
        else if (agentId !== HOST_AGENT_ID) {
          next = yield* edited(() => tomledit.setAgentKey(text, agentId, 'tailscale_http', value));
        } else if (value === null) next = tomledit.removeKey(text, 'host_agent', 'tailscale_http');
        else next = tomledit.setKey(text, 'host_agent', 'tailscale_http', value);
        const cfg = yield* config.loads(next);
        const off = cfg.http_off ?? [];
        yield* util.say(off.length ? `https only: ports ${off.join(', ')}` : 'every port takes plain http too');
        if (dry) return yield* apply.apply(cfg, configPath, true);
        yield* util.needRoot('agentctl http set');
        yield* util.editKeeping(configPath, next);
        return yield* apply.apply(cfg, configPath);
      });

    const personDisk = (cfg: Cluster, a: AgentCfg): Effect.Effect<string[]> =>
      Effect.gen(function* disking() {
        if (cfg.storage.mode !== 'per-person') return [];
        const name = person(a.owner);
        const img = `${cfg.data}/disks/${name}.img`;
        const others = cfg.agents.filter((b) => b.id !== a.id && person(b.owner) === name).map((b) => b.id);
        const real = (yield* util.exists(img))
          ? ` (${diskimages.gib((yield* Effect.sync(() => statSync(img))).blocks * 512)})`
          : '';
        return [keptDisk(name, img, others, real, a.owner, diskimages.removeCommand(name))];
      });

    const remove = (
      configPath: string,
      agentId: string,
      keepData = false,
      yes = false,
      dry = false,
    ): Effect.Effect<{ plan: string[] }, Fails> =>
      Effect.gen(function* removing() {
        const text = yield* Effect.sync(() => readFileSync(configPath, 'utf8'));
        const cfg = yield* config.load(configPath);
        yield* worked(() => agentOf(cfg, agentId));
        const tied = cfg.companions.filter((c) => c.agent === agentId).map((c) => c.name);
        if (tied.length)
          return yield* new Needs(
            `${agentId} has companions (${tied.join(', ')}): remove their [[companions]] blocks first`,
          );
        const next = yield* edited(() => tomledit.removeAgent(text, agentId));
        const nextCfg = yield* config.loads(next);
        const a = yield* worked(() => agentOf(cfg, agentId));
        const size = (yield* util.isDir(a.path)) ? diskimages.gib(yield* storageDisks.du(a.path)) : 'missing';
        const planText = [
          `remove the [[agents]] block for ${agentId} from ${configPath}`,
          `stop and delete the stack agentlab-agent-${agentId} (its containers)`,
          `remove the network ${render.network(agentId)}`,
          `remove ${agentId} from the Cloudflare Access policy (if configured)`,
          keepData
            ? `keep ${a.path} (${size})`
            : `DELETE ${a.path} (${size}): their home, workspace, T3 chats, all of it`,
          ...(yield* personDisk(cfg, a)),
        ];
        for (const line of planText) yield* util.say(`  ${line}`);
        if (dry) return { plan: planText };
        if (!keepData && !yes)
          return yield* new Needs(
            `this deletes ${agentId}'s data for good: re-run with --yes, or with --keep-data to keep it`,
          );
        yield* util.needRoot('agentctl agent remove');
        const plan = new Plan(false, util);
        yield* deploy.remove(cfg, `agentlab-agent-${agentId}`, plan);
        yield* deploy.removeNetwork(render.network(agentId), plan);
        yield* util.editKeeping(configPath, next);
        yield* apply.apply(nextCfg, configPath);
        yield* cloudflareNames(configPath);
        if (!keepData) yield* storageDisks.removeAgentFiles(a, plan);
        return { plan: planText };
      });

    return {
      listing,
      adopt,
      add,
      cloudflareNames,
      setLimits,
      setDefaultCpus,
      setT3,
      setBuildShare,
      setInstructions,
      showInstructions,
      setHttp,
      personDisk,
      remove,
    };
  }

  static layer: Layer.Layer<
    AgentsCommand,
    never,
    Util | Config | ApplyCommand | StacksDeployService | NetworkApiService | NetworkSetupService | StorageDisksService
  > = Layer.effect(
    AgentsCommand,
    Effect.gen(function* made() {
      return AgentsCommand.of(
        AgentsCommand.make(
          yield* Util,
          yield* Config,
          yield* ApplyCommand,
          yield* StacksDeployService,
          yield* NetworkApiService,
          yield* NetworkSetupService,
          yield* StorageDisksService,
        ),
      );
    }),
  );
}
