// agentctl CLI: exit 0 done, 1 failed, 2 needs --yes, sudo or a manual step.
import { CHAT_APPS } from '@agentlab/core/chat-apps';
import { initWideEvents } from '@agentlab/platform/log';
import { Effect, Layer } from 'effect';
import { AgentsCommand, type Agents } from './features/agents/command.ts';
import { AgentsLayer } from './features/agents/index.ts';
import * as apply from './features/apply/index.ts';
import { ApplyLayer } from './features/apply/index.ts';
import { HelpShown, ParseError, parse, type Args, type Command } from '@/core/utils/args.ts';
import { backup } from './features/backups/index.ts';
import { NetworkCommand, type NetworkAddress } from './features/network/command.ts';
import { cloudflare } from './features/network/index.ts';
import { ChannelsCommand, type ChannelOps } from './features/channels/command.ts';
import { ChannelsLayer } from './features/channels/index.ts';
import { CompanionsCommand, type CompanionsCommandApi } from './features/companions/command.ts';
import { CompanionsLayer } from './features/companions/index.ts';
import * as config from '@/core/config.ts';
import { StorageCommand } from './features/storage/command.ts';
import { convert, diskimages, poolfolders } from './features/storage/index.ts';
import { doctor } from './features/doctor/index.ts';
import { hostagent } from './features/host-agent/index.ts';
import { images, StacksLayer, type Check } from './features/stacks/index.ts';
import { SetupCommand, type SetupRun } from './features/setup/command.ts';
import { init, install, REACH, SetupLayer, type Flags } from './features/setup/index.ts';
import * as lock from '@/core/lock.ts';
import { privileges } from './features/privileges/index.ts';
import { UpdatesCommand, type UpdatesCommandApi } from './features/updates/command.ts';
import {
  UpdatesLayer,
  UpdatesReloadService,
  type UpdateOptions,
  type UpdatesReload,
} from './features/updates/index.ts';
import { secret } from './features/secrets/index.ts';
import { StatusCommand, type StatusRun } from './features/status/command.ts';
import { StatusLayer } from './features/status/index.ts';
import * as steps from '@/core/steps.ts';
import { Treehash } from '@/core/treehash.ts';
import { edge } from '@/core/utils/edge.ts';
import { Verified } from '@/core/verified.ts';
import { storagegc, wslhost } from './features/safeguards/index.ts';
import {
  clock,
  errorText,
  Failed,
  LOCK,
  lockHolder,
  LOCK_HOLDER_ENV,
  lockPid,
  NEEDS,
  OK,
  OUT,
  Plan,
  say,
  Util,
  warn,
  type Json,
  type Sleep,
} from '@/core/util.ts';

export type Result = Json; // a command's --json result

const core = Layer.mergeAll(
  steps.Steps.layer,
  Verified.layer,
  Treehash.layer,
  config.Config.layer,
  lock.Lock.layer,
).pipe(Layer.provideMerge(Util.layer));
const updating = UpdatesCommand.layer.pipe(
  Layer.provideMerge(ApplyLayer),
  Layer.provideMerge(UpdatesLayer),
  Layer.provideMerge(StacksLayer),
  Layer.provideMerge(core),
);

const agenting = AgentsCommand.layer.pipe(
  Layer.provideMerge(AgentsLayer),
  Layer.provideMerge(ApplyLayer),
  Layer.provideMerge(UpdatesLayer),
  Layer.provideMerge(StacksLayer),
  Layer.provideMerge(core),
);

const channeling = ChannelsLayer.pipe(
  Layer.provideMerge(ApplyLayer),
  Layer.provideMerge(UpdatesLayer),
  Layer.provideMerge(StacksLayer),
  Layer.provideMerge(core),
);

let command: UpdatesCommandApi | undefined;
let agentsCommand: Agents | undefined;
let channelsCommand: ChannelOps | undefined;
let reloading: UpdatesReload | undefined;

// The channels command over the live core, made on first use.
const channelOps = (): ChannelOps =>
  (channelsCommand ??= edge.sync(
    Effect.gen(function* making() {
      return yield* ChannelsCommand;
    }).pipe(Effect.provide(channeling)),
  ));

// The reload over the live core, made on first use.
const reloads = (): UpdatesReload =>
  (reloading ??= edge.sync(
    Effect.gen(function* making() {
      return yield* UpdatesReloadService;
    }).pipe(Effect.provide(updating)),
  ));

// The agents command over the live core, made on first use.
const agentOps = (): Agents =>
  (agentsCommand ??= edge.sync(
    Effect.gen(function* making() {
      return yield* AgentsCommand;
    }).pipe(Effect.provide(agenting)),
  ));

// The update command over the live core, made on first use.
const updates = (): UpdatesCommandApi =>
  (command ??= edge.sync(
    Effect.gen(function* making() {
      return yield* UpdatesCommand;
    }).pipe(Effect.provide(updating)),
  ));

const hostingLayer = Layer.mergeAll(SetupCommand.layer, CompanionsCommand.layer, StatusCommand.layer).pipe(
  Layer.provideMerge(Layer.mergeAll(SetupLayer, CompanionsLayer, StatusLayer)),
  Layer.provideMerge(ApplyLayer),
  Layer.provideMerge(UpdatesLayer),
  Layer.provideMerge(StacksLayer),
  Layer.provideMerge(core),
);

interface Hosting {
  setup: SetupRun;
  companions: CompanionsCommandApi;
  status: StatusRun;
}

let hosted: Hosting | undefined;

// The setup, companion and status commands over the live core, made on first use.
const hosting = (): Hosting =>
  (hosted ??= edge.sync(
    Effect.gen(function* making() {
      return { setup: yield* SetupCommand, companions: yield* CompanionsCommand, status: yield* StatusCommand };
    }).pipe(Effect.provide(hostingLayer)),
  ));

// What the commands call, and what a test replaces to leave the real setup alone.
export const commands = {
  setup: (path: string, flags: Flags) => edge.promise(hosting().setup.setup(path, flags)),
  createCompanion: (path: string, agent: string, name: string, displayName: string) =>
    edge.promise(hosting().companions.create(path, agent, name, displayName)),
  removeCompanion: (path: string, agent: string, name: string) =>
    edge.promise(hosting().companions.remove(path, agent, name)),
  ownerOf: (cfg: config.Cluster, name: string): string => edge.sync(hosting().companions.ownerOf(cfg, name)),
  status: (cfg: config.Cluster) => edge.promise(hosting().status.show(cfg)),
};

// What the commands call, and what a test replaces to leave the real update alone.
export const update = {
  pull: (branch: string): [string, string] => edge.sync(updates().pull(branch)),
  rerun: (argv: string[]): never => edge.sync(updates().rerun(argv)),
  preview: (cfg: config.Cluster) => edge.promise(updates().preview(cfg)),
  runUpdate: (cfg: config.Cluster, path: string, opts: UpdateOptions) =>
    edge.promise(updates().runUpdate(cfg, path, opts)),
  shown: (error: object): boolean => updates().shown.has(error),
};

const addressing = NetworkCommand.layer.pipe(Layer.provide(updating));

let addressCommand: NetworkAddress | undefined;

// The address command over the live core, made on first use (the network feature's index cannot import the command).
const addresses = (): NetworkAddress =>
  (addressCommand ??= edge.sync(
    Effect.gen(function* making() {
      return yield* NetworkCommand;
    }).pipe(Effect.provide(addressing)),
  ));

const address = {
  show: (cfg: config.Cluster) => edge.sync(addresses().show(cfg)),
  set: (path: string, name: string, dry: boolean) => edge.promise(addresses().set(path, name, dry)),
};

const sizing = StorageCommand.layer.pipe(
  Layer.provideMerge(ApplyLayer),
  Layer.provideMerge(UpdatesLayer),
  Layer.provideMerge(StacksLayer),
  Layer.provideMerge(core),
);

// `agentctl storage set` over the live core.
const setSizes = (
  path: string,
  personSize: string | null,
  hostReserve: string | null,
  dry: boolean,
): Promise<apply.Applied> =>
  edge.promise(
    Effect.gen(function* setting() {
      return yield* (yield* StorageCommand).setSizes(path, personSize, hostReserve, dry);
    }).pipe(Effect.provide(sizing)),
  );

const dryRun = { flag: '--dry-run', kind: 'flag' } as const;
const yes = (help: string) => ({ flag: '--yes', kind: 'flag', help }) as const;

export const CLI: Command = {
  help: 'agentctl CLI: exit 0 done, 1 failed, 2 needs --yes, sudo or a manual step.',
  opts: [
    { flag: '--config', kind: 'value', help: `cluster.toml (default ${config.DEFAULT_PATH})` },
    { flag: '--json', kind: 'flag', help: 'machine-readable output on stdout' },
  ],
  sub: {
    setup: {
      help: 'guided setup: asks a few questions, then installs and starts everything',
      opts: [
        { flag: '--reach', kind: 'value', choices: Object.keys(REACH), help: 'how people reach the agents' },
        { flag: '--no-pull', kind: 'flag', help: "don't fetch the latest agentlab first" },
        { flag: '--pulled', kind: 'flag', hidden: true }, // the re-run after a pull
        { flag: '--admin', kind: 'value', help: 'your email (the admin)' },
        {
          flag: '--domain',
          kind: 'value',
          help: 'the address of the agents (a machine name on your own network)',
        },
        { flag: '--hub-domain', kind: 'value', help: 'the address of the dashboard (cloudflare, tinyauth)' },
        { flag: '--tinyauth-domain', kind: 'value', help: 'the address of the sign-in page (tinyauth)' },
        { flag: '--people', kind: 'value', help: 'who gets agents: "sara@example.com=2, omar@example.com"' },
        { flag: '--agents', kind: 'value', help: 'just me: your agents\' names, e.g. "work, personal"' },
        { flag: '--allow-domains', kind: 'value', help: 'also let everyone at these email domains sign in' },
        { flag: '--storage', kind: 'value', choices: ['shared', 'per-person'] },
        { flag: '--android', kind: 'toggle' },
        { flag: '--deploy', kind: 'value', choices: ['compose', 'coolify'] },
        {
          flag: '--network',
          kind: 'value',
          choices: ['private', 'public'],
          help: 'cloudflare: private = only devices on the Cloudflare One (WARP) client; public = a sign-in page',
        },
        {
          flag: '--https',
          kind: 'toggle',
          help: "cloudflare private: HTTPS with a Let's Encrypt certificate (default); --no-https keeps plain HTTP",
        },
        { flag: '--isolation', kind: 'value', choices: ['sysbox', 'unconfined'] },
        { flag: '--name', kind: 'value', help: 'a short name for this cluster (default: the machine name)' },
        yes('replace an existing cluster.toml with the new answers'),
        { flag: '--config-only', kind: 'flag', help: 'write cluster.toml and stop' },
      ],
    },
    secret: {
      help: 'save a secret where agentlab reads it',
      sub: {
        set: {
          help: 'save a secret from stdin (hidden prompt at a terminal)',
          pos: [
            {
              name: 'name',
              help: 'e.g. cloudflare-api, coolify, tailscale-authkey, companion/<name>/work-tools.md',
            },
          ],
        },
        list: { help: 'the secrets this cluster uses and whether each is saved' },
      },
    },
    init: { help: 'first command on a new server: agentctl on PATH, the agentlab group, a starter config' },
    doctor: { help: 'check the host and the config; every problem comes with its fix' },
    install: {
      help: 'one-time host setup (Docker, Sysbox, cloudflared, Coolify, KVM, units)',
      opts: [
        { flag: '--only', kind: 'many', metavar: 'STEP', help: 'run only these steps (e.g. units firewall)' },
        { flag: '--skip-images', kind: 'flag', help: 'do not build or pull images' },
      ],
    },
    apply: {
      help: 'render and deploy everything to match cluster.toml (idempotent)',
      opts: [
        { flag: '--dry-run', kind: 'flag', help: 'print the changes, make none' },
        { flag: '--stack', kind: 'value', help: 'redeploy this stack even if its file did not change' },
        { flag: '--build', kind: 'flag', help: 'rebuild (or re-pull) the images first' },
        {
          flag: '--force',
          kind: 'flag',
          help: 'redeploy every stack, even agents in the middle of a T3 turn',
        },
      ],
    },
    reload: {
      help: "restart in place the services whose code the current release changed (apply and update do it; a rollback's first move)",
      opts: [{ flag: '--dry-run', kind: 'flag', help: 'print the restarts, make none' }],
    },
    agent: {
      help: 'add, remove or list agents',
      sub: {
        add: {
          help: 'add an agent for one person',
          pos: [{ name: 'id' }, { name: 'email' }],
          opts: [
            { flag: '--memory', kind: 'value', help: 'memory cap, e.g. 12g (default: [defaults] memory)' },
            { flag: '--cpus', kind: 'value', help: 'CPU cap, e.g. 4 (default: [defaults] cpus)' },
            dryRun,
          ],
        },
        set: {
          help: "change an agent's memory or CPUs ('default' drops the override)",
          pos: [{ name: 'id' }],
          opts: [{ flag: '--memory', kind: 'value' }, { flag: '--cpus', kind: 'value' }, dryRun],
        },
        remove: {
          help: 'remove an agent (prints the plan; deleting data needs --yes)',
          pos: [{ name: 'id' }],
          opts: [
            { flag: '--keep-data', kind: 'flag', help: "keep the agent's disk image" },
            yes("confirm deleting the agent's data"),
            dryRun,
          ],
        },
        list: { help: 'every agent with its owner and limits' },
        adopt: { help: 'mark an agent that already has AI sign-ins as onboarded', pos: [{ name: 'id' }] },
      },
    },
    storage: {
      help: 'disk sizes (per-person storage), and cleaning what agentlab left in Docker',
      sub: {
        clean: {
          help: "remove agentlab's unused images and volumes and prune the build cache to its cap (apply does it too)",
          opts: [dryRun],
        },
        set: {
          help: 'set person_size (a size or "auto") and host_reserve, then apply',
          opts: [{ flag: '--person-size', kind: 'value' }, { flag: '--host-reserve', kind: 'value' }, dryRun],
        },
        convert: {
          help: 'move an ext4 disk to btrfs (the background job apply starts; no need to run it)',
          pos: [{ name: 'disk' }],
          opts: [{ flag: '--start', kind: 'flag', help: 'start it as the background job, as apply does (a retry)' }],
        },
        'into-pool': {
          help: "move a folder (host-agent, backups) into the agents' pool (the job apply starts; no need to run it)",
          pos: [{ name: 'name' }],
        },
      },
    },
    address: {
      help: "the machine's short tailnet name, which links use in place of its full name",
      sub: {
        show: { help: 'the short name, where it came from, and the hub on it' },
        set: {
          help: 'set [cluster] short_host (a name, or "auto" to find it), then apply',
          pos: [{ name: 'name' }],
          opts: [dryRun],
        },
      },
    },
    disk: {
      help: 'the disk images, and those no agent uses',
      sub: {
        list: { help: 'every disk image: its real size, last change and who uses it' },
        peek: { help: "an unused disk's top folders, through a read-only mount", pos: [{ name: 'person' }] },
        remove: {
          help: 'delete (or --archive) a disk image no agent uses',
          pos: [{ name: 'person' }],
          opts: [
            yes('confirm'),
            dryRun,
            { flag: '--archive', kind: 'maybe', metavar: 'DIR', help: 'move it into DIR (default <data>/archive)' },
          ],
        },
      },
    },
    cloudflare: {
      help: 'Cloudflare tunnel, DNS and Access',
      sub: {
        setup: {
          help: 'create or update the tunnel, DNS records and the Access application',
          opts: [
            dryRun,
            {
              flag: '--readd-idp',
              kind: 'flag',
              help: 'tunnel_idp: add back login provider hosts someone removed from a device profile',
            },
          ],
        },
      },
    },
    backup: {
      help: 'backups of T3 chats, companion databases, queues and the config',
      sub: {
        run: { help: 'back up now (the host does this nightly)' },
        list: { help: 'backups on this server' },
        restore: {
          help: "restore one agent's T3 databases from a backup",
          pos: [{ name: 'date' }, { name: 'agent' }],
          opts: [yes("confirm overwriting the agent's current chats")],
        },
      },
    },
    images: {
      help: 'build or pull the agentlab images',
      sub: {
        build: {
          help: 'build images from this repo',
          pos: [
            {
              name: 'names',
              nargs: '*',
              metavar: 'NAME',
              help: `any of: ${images.IMAGE_NAMES.join(' ')} (default: all needed)`,
            },
          ],
        },
        pull: { help: 'pull images from [images] registry', pos: [{ name: 'names', nargs: '*', metavar: 'NAME' }] },
      },
    },
    companion: {
      help: 'companions an agent creates for itself (the watcher runs these)',
      sub: {
        create: {
          help: 'create a companion for an agent',
          pos: [{ name: 'agent' }, { name: 'name' }],
          opts: [{ flag: '--display-name', kind: 'value' }],
        },
        remove: {
          help: 'remove an agent-created companion (its data is archived)',
          pos: [
            { name: 'agent', help: "the companion's agent ('-': whichever agent it belongs to)" },
            { name: 'name' },
          ],
        },
      },
    },
    channel: {
      help: "a person's chat-app connections, run by their channels service, and the companions listening on them",
      sub: {
        add: {
          help: 'add a channel (then set its secrets and attach a companion)',
          pos: [{ name: 'id' }],
          opts: [
            { flag: '--app', kind: 'value', choices: CHAT_APPS, help: 'its chat app' },
            { flag: '--owner', kind: 'value', help: "the person's email, or one of their agents" },
            { flag: '--label', kind: 'value', help: 'its name on the hub (default: the app)' },
          ],
        },
        remove: {
          help: 'remove a channel (a WhatsApp one logs out; secrets and session are archived)',
          pos: [{ name: 'id' }],
        },
        list: { help: 'the channels and who listens on each' },
        attach: {
          help: 'a companion listens on a channel',
          pos: [{ name: 'id' }, { name: 'companion' }],
          opts: [
            { flag: '--name', kind: 'value', help: "the name it answers to there (default: the companion's)" },
            { flag: '--default', kind: 'flag', help: 'it answers what addresses the channel itself' },
            { flag: '--trigger', kind: 'append', help: 'a word that calls it, such as /leafy (repeatable)' },
            { flag: '--access', kind: 'append', help: 'a person who may give it work there (repeatable)' },
          ],
        },
        detach: { help: 'a companion stops listening on a channel', pos: [{ name: 'id' }, { name: 'companion' }] },
        move: {
          help: "a bot channel's companion is swapped for another of the person's",
          pos: [{ name: 'id' }, { name: 'companion' }],
        },
        rename: {
          help: "a channel's name on the hub, such as 'Family WhatsApp' (40 characters at most)",
          pos: [{ name: 'id' }, { name: 'label' }],
        },
        pause: { help: 'pause a channel (its service stops listening there)', pos: [{ name: 'id' }] },
        resume: { help: 'resume a paused channel', pos: [{ name: 'id' }] },
        restart: { help: 'reconnect a channel (after its secrets changed)', pos: [{ name: 'id' }] },
      },
    },
    update: {
      help: 'pull agentlab, rebuild the images, apply; busy agents are waited for',
      opts: [
        { flag: '--scheduled', kind: 'flag', help: "run by the host's update schedule (recorded as such)" },
        { flag: '--pulled', kind: 'flag', hidden: true }, // the re-run after a pull
        {
          flag: '--resume',
          kind: 'flag',
          help: "don't wait for busy agents: restart them now and resume their chats",
        },
        { flag: '--force', kind: 'flag', help: 'deploy even while heavy work (checks, builds, low memory) runs' },
        {
          flag: '--verbose',
          kind: 'flag',
          help: 'print every step in detail, not one line per step (or set AGENTLAB_VERBOSE=1)',
        },
        {
          ...dryRun,
          help: 'print the accepted dependency upgrades the next release would take, whether heavy work would hold it, change nothing',
        },
      ],
    },
    'host-agent': {
      help: 'the host agent ([host_agent]): T3 as root on the host, for admins',
      sub: {
        pair: {
          help: 'a one-time T3 pairing link',
          opts: [{ flag: '--label', kind: 'value', help: "the device's name in T3's list" }],
        },
        setup: {
          help: 'its part of apply alone: folders, tools, T3 defaults and projects, git, context, unit',
          opts: [
            { ...dryRun, help: 'print every change, with a diff of each file, and write nothing' },
            {
              flag: '--root',
              kind: 'value',
              help: 'write a fresh setup under this folder instead (its home and unit), starting nothing',
            },
          ],
        },
      },
    },
    wsl: {
      help: "on WSL: agentlab's Windows boot task and freeze watchdog ([cluster] wsl_autostart, [wsl])",
      sub: {
        setup: {
          help: 'its part of apply alone: write the scripts, register the tasks, retire the hand-made ones',
          opts: [{ ...dryRun, help: 'print every change, with a diff of each script, and change nothing' }],
        },
        remove: { help: "unregister agentlab's Windows tasks and delete their scripts", opts: [dryRun] },
      },
    },
    status: { help: 'agents, health, memory and disk at a glance' },
    config: {
      help: 'print the resolved config, or `config edit` to change it',
      pos: [{ name: 'action', nargs: '?', choices: ['show', 'edit'], default: 'show' }],
    },
  },
};

export const CHANGES = new Set([
  'apply',
  'reload',
  'agent',
  'storage',
  'address',
  'disk',
  'companion',
  'channel',
  'update',
  'install',
  'backup',
  'cloudflare',
  'host-agent',
  'wsl',
]);
export const LOCK_WAIT_S = 8 * 3600; // longer than any healthy change (an update waits up to wait_hours for idle agents)

// Changes wait for each other (the hub, the nightly update and a person can all start one); reads never wait. A change
// that waits past waitS fails, naming the holder, instead of queueing behind a stuck one forever.
export async function oneAtATime(
  args: Args,
  argv: string[],
  waitS: number = LOCK_WAIT_S,
  sleep: Sleep = clock.sleep,
  path: string = LOCK,
): Promise<number | undefined> {
  if (
    !CHANGES.has(args.cmd) ||
    args.flag('dry_run') ||
    ['list', 'adopt', 'convert', 'pair', 'show'].includes(args.action)
  ) {
    return undefined;
  }
  const fd = lock.openLock(path);
  if (fd === undefined) return undefined; // not root: the command itself will ask for sudo
  const deadline = clock.monotonic() + waitS;
  let said = false;
  while (!lock.tryExclusive(fd)) {
    const holderPid = lockPid(path);
    if (holderPid === process.ppid || String(holderPid) === process.env[LOCK_HOLDER_ENV]) {
      // the change that started this run holds the lock, waiting for it (a re-run on pulled code, a rollback's apply)
      lock.close(fd);
      return undefined;
    }
    const holder = lockHolder(path);
    if (clock.monotonic() >= deadline) {
      lock.close(fd);
      throw new Failed(
        `gave up after ${String(Number((waitS / 3600).toPrecision(6)))} h waiting for another agentctl change` +
          (holder ? `: ${holder}` : '') +
          '. If it is stuck, stop that process and run this again.',
      );
    }
    if (!said) {
      say(`waiting for another agentctl change to finish${holder ? ` (${holder})` : ''}…`);
      said = true;
    }
    await sleep(5);
  }
  lock.record(fd, `${process.pid} ${argv.join(' ')}\n`);
  lock.hold(fd);
  return fd;
}

export class DoctorFailed extends Failed {
  constructor(checks: Check[]) {
    super(`${checks.filter((ch) => ch.severity === 'error').length} checks failed`);
    this.result = { checks };
  }
}

// Fast-forward the checkout and re-run on the new code; a failed pull is only a note.
export function freshCodeThenRerun(argv: string[]): void {
  let before: string;
  let after: string;
  try {
    [before, after] = update.pull('main');
  } catch (error) {
    if (!(error instanceof Failed)) throw error;
    warn(`not fetching the latest agentlab: ${error.message}`);
    return;
  }
  if (before !== after) {
    say(`agentlab ${before} -> ${after}; continuing with the new code`);
    update.rerun(argv);
  }
}

export async function runDoctor(cfg: config.Cluster): Promise<{ checks: Check[] }> {
  const checks = await doctor.runAll(cfg);
  if (!OUT.json) {
    const marks = { ok: 'ok  ', info: 'note', warning: 'warn', error: 'FAIL' } as const;
    for (const ch of checks) {
      const fix = ch.fix ? `\n       fix: ${ch.fix}` : '';
      process.stdout.write(`${marks[ch.severity]} ${ch.message}${fix}\n`);
    }
  }
  if (checks.some((ch) => ch.severity === 'error')) throw new DoctorFailed(checks);
  return { checks };
}

function need(args: Args, name: string): string {
  const v = args.value(name);
  if (v === null) throw new Failed(`missing ${name}`);
  return v;
}

export async function dispatch(args: Args, argv: string[]): Promise<Result | undefined> {
  const { cmd, action } = args;
  const path = args.config;
  const dry = args.flag('dry_run');
  if (cmd === 'agent' && action === 'add') {
    const added = agentOps().add(
      path,
      need(args, 'id'),
      need(args, 'email'),
      dry,
      args.value('memory'),
      args.value('cpus'),
    );
    return { ...(await edge.promise(added)) };
  }
  if (cmd === 'agent' && action === 'set') {
    const set = agentOps().setLimits(path, need(args, 'id'), args.value('memory'), args.value('cpus'), dry);
    return { ...(await edge.promise(set)) };
  }
  if (cmd === 'storage' && action === 'convert' && args.flag('start')) {
    const disk = need(args, 'disk');
    const launched = await convert.retry(config.load(path), disk, path);
    if (!launched.started) throw new Failed(`the ${disk} disk conversion did not start: ${launched.why}`);
    return { ...launched };
  }
  if (cmd === 'storage' && action === 'convert') {
    await convert.job(config.load(path), need(args, 'disk'));
    return undefined;
  }
  if (cmd === 'storage' && action === 'into-pool') {
    await poolfolders.job(config.load(path), need(args, 'name'));
    return undefined;
  }
  if (cmd === 'storage' && action === 'clean') return { ...(await storagegc.clean(config.load(path), new Plan(dry))) };
  if (cmd === 'storage') {
    return { ...(await setSizes(path, args.value('person_size'), args.value('host_reserve'), dry)) };
  }
  if (cmd === 'address' && action === 'set') return { ...(await address.set(path, need(args, 'name'), dry)) };
  if (cmd === 'agent' && action === 'remove') {
    return edge.promise(agentOps().remove(path, need(args, 'id'), args.flag('keep_data'), args.flag('yes'), dry));
  }
  if (cmd === 'companion' && action === 'create') {
    return commands.createCompanion(path, need(args, 'agent'), need(args, 'name'), args.value('display_name') ?? '');
  }
  if (cmd === 'channel' && action === 'add') {
    const added = channelOps().add(
      path,
      need(args, 'id'),
      need(args, 'app'),
      need(args, 'owner'),
      args.value('label') ?? '',
    );
    return edge.promise(added);
  }
  if (cmd === 'channel' && action === 'remove') return edge.promise(channelOps().remove(path, need(args, 'id')));
  if (cmd === 'channel' && action === 'list') return edge.sync(channelOps().list(path));
  if (cmd === 'channel' && action === 'attach') {
    const attached = channelOps().attach(path, need(args, 'id'), need(args, 'companion'), {
      name: args.value('name') ?? '',
      default: args.flag('default'),
      triggers: args.list('trigger'),
      access: args.list('access'),
    });
    return edge.promise(attached);
  }
  if (cmd === 'channel' && action === 'detach') {
    return edge.promise(channelOps().detach(path, need(args, 'id'), need(args, 'companion')));
  }
  if (cmd === 'channel' && action === 'move') {
    return edge.promise(channelOps().move(path, need(args, 'id'), need(args, 'companion')));
  }
  if (cmd === 'channel' && action === 'rename') {
    return edge.promise(channelOps().rename(path, need(args, 'id'), need(args, 'label')));
  }
  if (cmd === 'channel' && (action === 'pause' || action === 'resume' || action === 'restart')) {
    const event = action === 'pause' ? 'PAUSE' : action === 'resume' ? 'RESUME' : 'RESTART';
    return edge.promise(channelOps().control(path, need(args, 'id'), event));
  }
  if (cmd === 'companion') {
    const name = need(args, 'name');
    const agent = need(args, 'agent');
    // the hub's remove: the companion's own agent
    return commands.removeCompanion(path, agent === '-' ? commands.ownerOf(config.load(path), name) : agent, name);
  }
  if (cmd === 'init') return { ...(await init.init(path)) };
  if (cmd === 'setup') {
    if (!(args.flag('pulled') || args.flag('no_pull'))) freshCodeThenRerun(argv);
    const flags: Flags = {
      reach: args.value('reach'),
      admin: args.value('admin'),
      domain: args.value('domain'),
      hub_domain: args.value('hub_domain'),
      tinyauth_domain: args.value('tinyauth_domain'),
      people: args.value('people'),
      agents: args.value('agents'),
      allow_domains: args.value('allow_domains'),
      storage: args.value('storage'),
      android: args.toggle('android'),
      deploy: args.value('deploy'),
      isolation: args.value('isolation'),
      name: args.value('name'),
      network: args.value('network'),
      https: args.toggle('https'),
      yes: args.flag('yes'),
      config_only: args.flag('config_only'),
    };
    return { ...(await commands.setup(path, flags)) };
  }
  if (cmd === 'config' && action === 'edit') return { ...init.edit(path) };
  if (cmd === 'update' && dry) return update.preview(config.load(path));
  if (cmd === 'update' && !args.flag('pulled')) {
    try {
      config.load(path);
    } catch (error) {
      if (!(error instanceof Failed)) throw error;
      freshCodeThenRerun(argv); // a config may use options only newer code knows: get that code first
    }
  }
  const cfg = config.load(path);
  if (cmd === 'doctor') return runDoctor(cfg);
  if (cmd === 'disk' && action === 'list') return diskimages.show(cfg);
  if (cmd === 'disk' && action === 'peek') return { ...(await diskimages.peek(cfg, need(args, 'person'))) };
  if (cmd === 'disk') {
    const given = args.value('archive');
    const archive = given === null ? null : given || `${cfg.data}/${diskimages.ARCHIVE}`;
    return { ...(await diskimages.remove(cfg, need(args, 'person'), args.flag('yes'), dry, archive)) };
  }
  if (cmd === 'install') {
    const only = args.list('only');
    return install.install(cfg, path, only.length ? only : null, args.flag('skip_images'));
  }
  if (cmd === 'apply') {
    return {
      ...(await apply.apply(cfg, path, dry, args.value('stack'), args.flag('build'), null, args.flag('force'))),
    };
  }
  if (cmd === 'reload') return { ...(await edge.promise(reloads().reload(cfg, new Plan(dry)))) };
  if (cmd === 'secret' && action === 'set') return secret.setSecret(cfg, need(args, 'name'));
  if (cmd === 'secret') {
    const rows = secret.listing(cfg);
    if (!OUT.json) {
      for (const r of rows) process.stdout.write(`${r.set ? 'set    ' : 'missing'} ${r.name}: ${r.about}\n`);
    }
    return { secrets: rows };
  }
  if (cmd === 'agent' && action === 'adopt') return edge.promise(agentOps().adopt(cfg, need(args, 'id')));
  if (cmd === 'agent') return { agents: await edge.promise(agentOps().listing(cfg)) };
  if (cmd === 'cloudflare') {
    await cloudflare.setup(cfg, new Plan(dry), path, undefined, args.flag('readd_idp'));
    return {};
  }
  if (cmd === 'backup') {
    if (action === 'run') return { ...(await backup.runBackup(cfg, path)) };
    if (action === 'list') return { backups: backup.listing(cfg) };
    return backup.restore(cfg, need(args, 'date'), need(args, 'agent'), args.flag('yes'));
  }
  if (cmd === 'images') {
    const names = args.list('names');
    const known: readonly string[] = images.IMAGE_NAMES;
    const unknown = [...new Set(names.filter((n) => !known.includes(n)))].sort();
    if (unknown.length) {
      throw new Failed(`unknown image ${unknown.join(', ')}: choose from ${images.IMAGE_NAMES.join(', ')}`);
    }
    const chosen = names.length ? (names as images.ImageName[]) : undefined;
    const plan = new Plan(false);
    if (action === 'build') {
      await storagegc.guard(cfg, plan, 'The image build', storagegc.growth(cfg, chosen ?? images.needed(cfg)));
      await images.build(cfg, plan, chosen, true);
      await storagegc.clean(cfg, plan);
    } else await images.pull(cfg, plan, chosen);
    return {};
  }
  if (cmd === 'update') {
    return {
      ...(await update.runUpdate(cfg, path, {
        scheduled: args.flag('scheduled'),
        pulled: args.flag('pulled'),
        argv: argv.filter((a) => a !== '--pulled'),
        resumeNow: args.flag('resume'),
        force: args.flag('force'),
        verbose: steps.verbose(args.flag('verbose')),
      })),
    };
  }
  if (cmd === 'status') return { ...(await commands.status(cfg)) };
  if (cmd === 'address') return { ...address.show(cfg) };
  if (cmd === 'host-agent' && action === 'setup') {
    return { ...(await hostagent.setup(cfg, { dry, root: args.value('root') ?? '' })) };
  }
  if (cmd === 'host-agent') return { ...(await hostagent.pair(cfg, args.value('label') ?? 'host agent')) };
  if (cmd === 'wsl') {
    if (!wslhost.isWsl()) throw new Failed('not a WSL host');
    if (action === 'remove') await wslhost.remove(new Plan(dry), 'agentctl wsl remove');
    else await wslhost.ensure(cfg, new Plan(dry));
    return {};
  }
  if (cmd === 'config') {
    if (!OUT.json) process.stdout.write(`${JSON.stringify(cfg, null, 2)}\n`);
    return { config: cfg };
  }
  return {};
}

// Move global options to the front, so `--json` works anywhere on the command line.
export function globalFirst(argv: string[]): string[] {
  const front: string[] = [];
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? '';
    if (a === '--json' || a.startsWith('--config=')) front.push(a);
    else if (a === '--config' && i + 1 < argv.length) front.push(a, argv[++i] ?? '');
    else rest.push(a);
  }
  return [...front, ...rest];
}

export function parseArgs(argv: string[]): Args {
  const args = parse(CLI, argv);
  args.config = args.value('config') ?? config.DEFAULT_PATH;
  args.json = args.flag('json');
  if (args.cmd === 'config') args.action = args.value('action') ?? 'show';
  return args;
}

export interface Report {
  ok: boolean;
  exit: number;
  error: string;
  result: Result;
  changes: typeof OUT.changes;
  messages: string[];
  warnings: string[];
}

export async function main(given: string[] = process.argv.slice(2)): Promise<number> {
  const argv = globalFirst(given);
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    if (error instanceof HelpShown) {
      process.stdout.write(error.text);
      return OK;
    }
    if (error instanceof ParseError) {
      process.stderr.write(`${error.usage}\n${error.prog}: error: ${error.message}\n`);
      return NEEDS; // argparse's exit code for a bad command line
    }
    throw error;
  }
  OUT.json = args.json;
  let result: Result = {};
  let code = OK;
  let error = '';
  let shown = false;
  try {
    privileges.elevate(args, argv);
    await oneAtATime(args, argv);
    result = (await dispatch(args, argv)) ?? {};
  } catch (e) {
    if (!(e instanceof Failed)) throw e;
    code = e.code;
    error = e.message;
    result = e.result;
    shown = command?.shown.has(e) ?? false;
  }
  if (OUT.json) {
    const report: Report = {
      ok: code === OK,
      exit: code,
      error,
      result,
      changes: OUT.changes,
      messages: OUT.messages,
      warnings: OUT.warnings,
    };
    process.stdout.write(`${JSON.stringify(report, null, 1)}\n`);
  } else if (error && !shown) {
    process.stderr.write(`${code === NEEDS ? 'needs action: ' : 'error: '}${error}\n`);
  }
  return code;
}

if (import.meta.main) {
  initWideEvents('agentctl', { quietInTerminal: true });
  let interrupted = false;
  process.on('SIGINT', () => {
    if (interrupted) process.exit(130);
    interrupted = true;
    steps.interrupted();
    if (OUT.json) {
      process.stdout.write(
        `${JSON.stringify({ ok: false, exit: 1, error: 'interrupted', result: {}, changes: OUT.changes, messages: OUT.messages, warnings: OUT.warnings }, null, 1)}\n`,
      );
    } else process.stderr.write('error: interrupted\n');
    process.exit(1);
  });
  main().then(
    (code) => process.exit(code),
    (e: unknown) => {
      process.stderr.write(`error: ${errorText(e)}\n${e instanceof Error ? (e.stack ?? '') : ''}\n`);
      process.exit(1);
    },
  );
}
