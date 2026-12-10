// The agent's own model calls for a companion: one read-only call on T3's default provider, and a finished review's
// chat letting go of its worktrees.
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { levelOf, type Effort, type Tier } from '@agentlab/core/models';
import { readJsonLoose } from '@agentlab/platform/files';
import { asScalarString as str, isRecord } from '@agentlab/platform/utils/json';
import type { T3Client } from '@agentlab/t3';
import { Context, Effect, Layer } from 'effect';
import { AgentCtx } from '@/entry/accounts/ctx.ts';
import { claudeArgv, codexArgv, effortFor, type TriageAnswer } from './utils/triage.ts';

export class ChatsTriageService extends Context.Service<
  ChatsTriageService,
  {
    // One read-only model call on T3's default provider, on a tier (the owner's triage tier unless asked) at an effort.
    readonly triage: (prompt: string, tier?: Tier, effort?: Effort) => Effect.Effect<TriageAnswer>;
    // One such call on a provider's driver, with a model and effort level already chosen.
    readonly call: (
      driver: string,
      model: string,
      level: string | undefined,
      prompt: string,
    ) => Effect.Effect<TriageAnswer>;
    // The release job: the worktrees of a finished review's chat and its workers, dropped keeping nothing.
    readonly release: (thread: string) => ReturnType<T3Client['release']>;
  }
>()('agentlab/chats/ChatsTriageService', {
  make: Effect.gen(function* chatsTriage() {
    const ctx = yield* AgentCtx;
    // a bare `claude` call misses Claude's own settings env (the account pool's address): --setting-sources '' drops it
    const claudeEnv = Effect.sync(() => {
      const settings = readJsonLoose(ctx.paths.claudeSettings);
      const extra = isRecord(settings) && isRecord(settings['env']) ? settings['env'] : {};
      const env: Record<string, string | undefined> = { ...process.env };
      for (const [k, v] of Object.entries(extra)) env[k] = str(v);
      return env;
    });
    const call = (driver: string, model: string, level: string | undefined, prompt: string) =>
      Effect.gen(function* call() {
        if (driver === 'claudeAgent') {
          const env = yield* claudeEnv;
          const r = yield* Effect.promise(() =>
            ctx.sh.exec(claudeArgv(model, level), { input: prompt, cwd: '/tmp', env, timeoutMs: 120_000 }),
          );
          const text = r.stdout.trim();
          return { ok: r.code === 0 && Boolean(text), text: text || r.stderr.slice(-300) };
        }
        if (driver !== 'codex') return { ok: false, text: `no headless model call for the ${driver} provider` };
        const out = join('/tmp', `triage-${process.pid}-${crypto.randomUUID()}.txt`);
        return yield* Effect.promise(() =>
          ctx.sh.exec(codexArgv(model, level, out), { input: prompt, cwd: '/tmp', timeoutMs: 120_000 }),
        ).pipe(
          Effect.map((r) => {
            const text = existsSync(out) ? readFileSync(out, 'utf8') : '';
            return { ok: r.code === 0 && Boolean(text), text: text || r.stderr.slice(-300) };
          }),
          Effect.ensuring(
            Effect.sync(() => {
              rmSync(out, { force: true });
            }),
          ),
        );
      });
    return {
      triage: (prompt, tier, effort) =>
        Effect.gen(function* triage() {
          const resolved = yield* ctx.t3.client().tiers;
          const asked = tier ?? ctx.t3.modelSettings().uses.triage;
          if (!resolved) return { ok: false, text: 'T3 reports no model yet' };
          const chosen = resolved.tiers[asked];
          return yield* call(resolved.driver, chosen.model, levelOf(chosen, effortFor(asked, effort)), prompt);
        }),
      call,
      release: (thread) => ctx.t3.client().release(thread),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
