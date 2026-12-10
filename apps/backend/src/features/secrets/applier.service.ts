// The host's side: changed secret files applied where they are used, by secrets-map.json's rules (and the extra
// secrets' narrow ones).
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { writeFileAtomic } from '@agentlab/platform/files';
import { SafeFolder } from '@agentlab/platform/files/safe';
import { wide } from '@agentlab/platform/log/wide';
import { Context, Effect, Layer } from 'effect';
import { HostContext, type Host } from '@/entry/host/context.ts';
import { AGENT_UID } from '@/entry/host/settings.ts';
import { failing, type CheckFailed } from '@/core/errors.ts';
import { containersOf } from '@/features/stacks/index.ts';
import {
  changes,
  detailOf,
  fill,
  homesOf,
  match,
  readMap,
  type Result,
  type Rule,
  type SecretsMap,
  type SecretsState,
  withAgent,
} from './utils/apply.ts';

type Step = (name: string, target: string) => Promise<Result>;

export interface SecretsApplier {
  // {relative path: sha256} of every file under root, hidden entries and .tmp files left out
  readonly fingerprints: (root: string) => Effect.Effect<Record<string, string>>;
  readonly apply: (name: string, rule: Rule, names?: Record<string, string>) => Effect.Effect<Result>;
  readonly checkExtra: (state: SecretsState) => Effect.Effect<void, CheckFailed>;
  readonly check: (state: SecretsState) => Effect.Effect<void, CheckFailed>;
}

export class SecretsApplierService extends Context.Service<SecretsApplierService, SecretsApplier>()(
  'agentlab/secrets/SecretsApplierService',
) {
  static make(host: Host): SecretsApplier {
    // {relative path: sha256} of every file under root, hidden entries and .tmp files left out.
    const fingerprintsOf = (root: string): Record<string, string> => {
      const out: Record<string, string> = {};
      const walk = (folder: string): void => {
        let entries: string[];
        try {
          entries = readdirSync(folder).sort();
        } catch {
          return;
        }
        for (const name of entries) {
          if (name.startsWith('.')) continue;
          const full = join(folder, name);
          let dir: boolean;
          try {
            const own = lstatSync(full);
            if (own.isDirectory()) {
              walk(full);
              continue;
            }
            dir = own.isSymbolicLink() && statSync(full).isDirectory(); // a linked folder is not walked
          } catch {
            continue;
          }
          if (!dir && !name.endsWith('.tmp')) {
            out[relative(root, full).split(sep).join('/')] = createHash('sha256')
              .update(readFileSync(full))
              .digest('hex');
          }
        }
      };
      walk(root);
      return out;
    };

    // The file installed for the agent: its own, 0600, replaced whole. Inside an agent's home (a folder the agent
    // controls) it is written through SafeFolder, so a link the agent planted on the way never sends root's write
    // elsewhere.
    const install = (from: string, dst: string, homes: readonly string[]): void => {
      const data = readFileSync(from);
      const home = homes.find((h) => dst.startsWith(`${h}/`));
      if (home === undefined) {
        writeFileAtomic(dst, data, { mode: 0o600, owner: { uid: AGENT_UID, gid: AGENT_UID } });
        return;
      }
      using folder = new SafeFolder(home, relative(home, dirname(dst)));
      folder.write(basename(dst), data, { mode: 0o600, uid: AGENT_UID });
    };

    // The path with every link resolved, as far as it exists (a file not installed yet: its folder's real path).
    const realish = (path: string): string => {
      try {
        return realpathSync(path);
      } catch {
        try {
          return join(realpathSync(dirname(path)), basename(path));
        } catch {
          return path;
        }
      }
    };

    const steps = (): Record<'copy' | 'restart' | 'redeploy', Step> => ({
      copy: async (name, dst) => {
        await Promise.resolve();
        if (dst.includes('{')) return [false, `no place to install it (${dst})`];
        if (!existsSync(dirname(dst))) return [false, `${dirname(dst)} missing (agent disk not mounted?)`];
        install(join(host.paths.secrets, name), dst, homesOf(host.cluster()));
        return [true, `installed for the agent (${basename(dst)})`];
      },
      restart: async (_name, target) => {
        const stack = `agentlab-${target}`;
        const names = (containersOf(host.store)?.items ?? []).filter((c) => c.stack === stack).map((c) => c.name);
        // not created yet (a new companion waiting for its setup): it reads the secret when it starts
        if (!names.length) return [true, `applies when ${stack} starts`];
        const { code, out } = await host.run(['docker', 'restart', ...names]);
        return code === 0 ? [true, `restarted ${stack}`] : [false, `restarting ${stack} failed: ${out.slice(-200)}`];
      },
      // a deploy takes minutes: a job of its own, followed on the hub's Jobs list
      redeploy: async (_name, target) => {
        const ref = await host.enqueue.manage({ op: 'stack.deploy', stack: `agentlab-${target}` }, 'secrets');
        return [true, `recreating agentlab-${target} (job ${ref.id})`];
      },
    });

    const apply = async (name: string, rule: Rule, names: Record<string, string> = {}): Promise<Result> => {
      const all = steps();
      const kind = (['copy', 'restart', 'redeploy'] as const).find((k) => k in rule);
      if (!kind) return [false, `unknown rule ${JSON.stringify(rule)}`];
      try {
        return await all[kind](name, fill(String(rule[kind]), names));
      } catch (error) {
        return [false, `${(error as Error).name}: ${(error as Error).message}`]; // one failed rule is reported, the rest run
      }
    };

    // check() for [hub] extra_secrets: its map lives outside agentlab, so only narrow restart/copy rules.
    const checkExtra = async (state: SecretsState): Promise<void> => {
      const extra = host.cluster().hub.extra_secrets;
      const folder = extra.folder;
      if (!folder || !existsSync(folder)) {
        delete state.extra_secrets;
        return;
      }
      let rules: SecretsMap = {};
      if (extra.map) {
        try {
          rules = readMap(extra.map);
        } catch (error) {
          host.events.record('secret', 'extra secrets map unreadable', String(error), false);
        }
      }
      const restart: Step = async (_name, prefix) => {
        const names = (containersOf(host.store)?.items ?? [])
          .filter((c) => c.name.startsWith(prefix) && !['', 'coolify'].includes(c.stack))
          .map((c) => c.name);
        if (!prefix || !names.length) return [false, `no container ${prefix}* the hub may restart`];
        const { code, out } = await host.run(['docker', 'restart', ...names]);
        return code === 0 ? [true, `restarted ${names.join(', ')}`] : [false, out.slice(-200)];
      };
      const copy: Step = async (name, dst) => {
        await Promise.resolve();
        const homes = host.cluster().agents.flatMap((a) => {
          try {
            return [realpathSync(`${a.path}/home`)];
          } catch {
            return [];
          }
        });
        const real = realish(dst);
        if (!homes.some((h) => real.startsWith(h + sep))) return [false, `${dst} is not inside an agent's home`];
        if (!existsSync(dirname(real))) return [false, `${dirname(dst)} missing`];
        install(join(folder, name), real, homes);
        return [true, `installed for the agent (${basename(real)})`];
      };
      const allowed: Record<string, Step> = { restart, copy };
      const current = fingerprintsOf(folder);
      const [changed, removed] = changes(state.extra_secrets ?? {}, current);
      for (const [name, what] of changed) {
        const results: Result[] = [];
        for (const rule of rules[name]?.apply ?? []) {
          const kind = Object.keys(allowed).find((k) => k in rule);
          const step = kind ? allowed[kind] : undefined;
          if (!kind || !step) {
            results.push([false, `rule ${JSON.stringify(rule)} is not allowed for extra secrets`]);
            continue;
          }
          try {
            results.push(await step(name, String(rule[kind])));
          } catch (error) {
            results.push([false, `${(error as Error).name}: ${(error as Error).message}`]);
          }
        }
        const ok = results.every(([g]) => g);
        host.events.record(
          'secret',
          `extra/${name} ${what}`,
          detailOf(results) || 'nothing to apply (read when used)',
          ok,
        );
      }
      for (const name of removed) host.events.record('secret', `extra/${name} removed`);
      state.extra_secrets = current;
    };

    const check = async (state: SecretsState): Promise<void> => {
      let rules: SecretsMap;
      try {
        rules = readMap(host.secretsMap);
      } catch (error) {
        host.events.record('secret', 'secrets-map.json unreadable', String(error), false);
        return;
      }
      const current = fingerprintsOf(host.paths.secrets);
      const [changed, removed] = changes(state.secrets ?? {}, current);
      for (const [name, what] of changed) {
        const [entry, found] = match(rules, name);
        const names = withAgent(found, host.cluster());
        const results: Result[] = [];
        for (const rule of entry?.apply ?? []) results.push(await apply(name, rule, names));
        const ok = results.every(([g]) => g);
        host.events.record('secret', `${name} ${what}`, detailOf(results) || 'nothing to apply (read when used)', ok);
      }
      for (const name of removed) host.events.record('secret', `${name} removed`);
      state.secrets = current;
      await checkExtra(state);
    };

    return {
      fingerprints: (root) => Effect.sync(() => fingerprintsOf(root)),
      apply: (name, rule, names) => Effect.promise(() => apply(name, rule, names)),
      checkExtra: (state) => Effect.tryPromise({ try: () => checkExtra(state), catch: failing('secrets') }),
      check: (state) =>
        Effect.tryPromise({ try: () => check(state), catch: failing('secrets') }).pipe(wide('host.secrets.check')),
    };
  }

  static readonly layer: Layer.Layer<SecretsApplierService, never, HostContext> = Layer.effect(
    SecretsApplierService,
    Effect.map(HostContext, (host) => SecretsApplierService.make(host)),
  );
}
