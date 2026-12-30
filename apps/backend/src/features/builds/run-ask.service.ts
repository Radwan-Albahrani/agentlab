// `shared-build run|runs|log|cancel`, and `gate`, which the image's shims and gradle check send a build tool to. The
// host does the running (run.service.ts): this asks through files under the agent's home and follows the job's log
// there, so a chat that was restarted, or a second one, picks the same run up again.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  Ack,
  ACK_DIR,
  HOST_FILE,
  HOST_STALE_MS,
  HostInfo,
  IN_DIR,
  LOG_DIR,
  RUN_ENV,
  RUN_EXIT,
  RUN_NAME,
  runOver,
  RunState,
  RUNS_DIR,
  STATE_DIR,
  type Ask,
} from '@agentlab/core/build-runs';
import { writeJsonAtomic } from '@agentlab/platform/files';
import { errorText } from '@agentlab/platform/utils/text';
import { Context, Effect, Layer } from 'effect';
import { forwarded, gateName, isQuick, toolArgs } from './utils/gate.ts';
import { runLine, wanted, type Wanted } from './utils/run-args.ts';

const HERE_ENV = 'AGENTLAB_BUILD_HERE'; // gradle's check lets this call and what it starts run in the agent
const ANSWER_MS = 60_000; // an update restarts the watcher for about a minute

export interface RunsRun {
  cwd: string;
  env: Record<string, string | undefined>;
  out: (t: string | Uint8Array) => void;
  err: (t: string) => void;
  home?: string;
  pollMs?: number;
  answerMs?: number;
}

interface Asks {
  readonly run: (args: string[], run: RunsRun) => Effect.Effect<number>;
}

export class BuildsAskService extends Context.Service<BuildsAskService, Asks>()('agentlab/builds/BuildsAskService') {
  static make(): Asks {
    const readJson = (path: string): unknown => {
      try {
        return JSON.parse(readFileSync(path, 'utf8')) as unknown;
      } catch {
        return undefined;
      }
    };

    const files = (run: RunsRun) => {
      const root = join(run.home ?? homedir(), RUNS_DIR);
      return {
        root,
        host: () => HostInfo.safeParse(readJson(join(root, HOST_FILE))).data,
        state: (name: string) => RunState.safeParse(readJson(join(root, STATE_DIR, `${name}.json`))).data,
        log: (id: string) => join(root, LOG_DIR, `${id}.log`),
      };
    };

    const fail = (run: RunsRun, why: string, code: number = RUN_EXIT.error): number => {
      run.err(`shared-build: ${why}\n`);
      return code;
    };

    // What the host says of build runs, waiting out a restart: 'off', 'silent', or its settings.
    const hostSays = (run: RunsRun): Effect.Effect<HostInfo | 'off' | 'silent'> =>
      Effect.gen(function* saying() {
        const until = Date.now() + (run.answerMs ?? ANSWER_MS);
        for (;;) {
          const info = files(run).host();
          if (!info?.enabled) return 'off';
          if (Date.now() - info.at <= HOST_STALE_MS) return info;
          if (Date.now() >= until) return 'silent';
          yield* Effect.sleep(run.pollMs ?? 500);
        }
      });

    // One request to the host, and its answer.
    const ask = (run: RunsRun, body: Ask): Effect.Effect<Ack> =>
      Effect.gen(function* asking() {
        const { root } = files(run);
        const file = `${randomBytes(8).toString('hex')}.json`;
        const inbox = join(root, IN_DIR);
        yield* Effect.sync(() => {
          mkdirSync(inbox, { recursive: true });
          writeJsonAtomic(join(inbox, file), body, { mode: 0o600 });
        });
        const until = Date.now() + (run.answerMs ?? ANSWER_MS);
        for (;;) {
          const answer = Ack.safeParse(readJson(join(root, ACK_DIR, file))).data;
          if (answer) {
            yield* Effect.sync(() => {
              rmSync(join(root, ACK_DIR, file), { force: true });
            });
            return answer;
          }
          if (Date.now() >= until) {
            yield* Effect.sync(() => {
              rmSync(join(inbox, file), { force: true });
            });
            return { error: 'the host did not answer, so nothing was started: try again in a minute' };
          }
          yield* Effect.sleep(run.pollMs ?? 250);
        }
      });

    // The log from `from` on, written out; returns where it now ends.
    const copy = (run: RunsRun, path: string, from: number): number => {
      let fd: number;
      try {
        fd = openSync(path, 'r');
      } catch {
        return from;
      }
      try {
        const chunk = Buffer.alloc(1 << 16);
        let at = from;
        for (;;) {
          const n = readSync(fd, chunk, 0, chunk.length, at);
          if (!n) return at;
          run.out(new Uint8Array(chunk.subarray(0, n))); // a copy: the chunk is read into again
          at += n;
        }
      } finally {
        closeSync(fd);
      }
    };

    // Follows the run to its end -> its exit code. Leaving early leaves it running.
    const attach = (run: RunsRun, name: string, id: string): Effect.Effect<number> =>
      Effect.gen(function* attaching() {
        const at = files(run);
        let read = 0;
        let said = '';
        for (;;) {
          const state = at.state(name);
          read = copy(run, at.log(id), read);
          if (state && state.id !== id) return fail(run, `a newer run of "${name}" replaced this one`);
          if (state && runOver(state)) {
            copy(run, at.log(id), read);
            if (state.note) run.err(`shared-build: ${state.note}\n`);
            if (state.state === 'cancelled') return RUN_EXIT.cancelled;
            return state.exit ?? (state.state === 'succeeded' ? RUN_EXIT.ok : RUN_EXIT.error);
          }
          if (state?.note && state.note !== said) {
            said = state.note;
            run.err(`shared-build: ${said}\n`);
          }
          yield* Effect.sleep(run.pollMs ?? 500);
        }
      });

    const submit = (run: RunsRun, what: Wanted): Effect.Effect<number> =>
      Effect.gen(function* submitting() {
        const { name, command, memoryMb, key, file } = what;
        const got = yield* ask(run, {
          run: {
            name,
            command,
            cwd: run.cwd,
            env: forwarded(run.env, what.env),
            ...(memoryMb !== undefined && { memoryMb }),
            ...(key && file && { key, file }),
          },
        });
        if (!got.id) {
          const code = got.error === 'build runs are off' ? RUN_EXIT.off : RUN_EXIT.error;
          return fail(run, got.error ?? 'the host did not take it', code);
        }
        if (what.detach) {
          run.out(`Started "${name}". Follow it: shared-build log ${name} -f\n`);
          return RUN_EXIT.ok;
        }
        run.err(`shared-build: "${name}" runs beside this container; stopping this command leaves it running\n`);
        return yield* attach(run, name, got.id);
      });

    // The command in this container, as if nothing had been in between.
    const here = (run: RunsRun, argv: readonly string[]): Effect.Effect<number> =>
      Effect.callback<number>((resume) => {
        const [program = '', ...args] = argv;
        const child = spawn(program, args, { stdio: 'inherit', env: { ...run.env, [HERE_ENV]: '1' } });
        const pass = (signal: NodeJS.Signals): void => {
          child.kill(signal);
        };
        process.on('SIGINT', pass);
        process.on('SIGTERM', pass);
        child.on('error', (error) => {
          run.err(`shared-build: ${errorText(error)}\n`);
          resume(Effect.succeed(127));
        });
        child.on('close', (code, signal) => {
          process.off('SIGINT', pass);
          process.off('SIGTERM', pass);
          resume(Effect.succeed(code ?? (signal === 'SIGINT' ? 130 : 143)));
        });
      });

    const gate = (run: RunsRun, tool: string, argv: string[]): Effect.Effect<number> =>
      Effect.gen(function* gating() {
        const args = toolArgs(argv);
        const inside = run.env[RUN_ENV] !== undefined || run.env[HERE_ENV] !== undefined;
        const info = files(run).host();
        if (inside || !info?.enabled || !info.tools.includes(tool) || isQuick(tool, args))
          return yield* here(run, argv);
        const says = yield* hostSays(run);
        if (says === 'off') return yield* here(run, argv);
        if (says === 'silent')
          return fail(run, `the host isn't answering, so this ${tool} build was not started: run it again in a minute`);
        const name = gateName(tool, run.cwd, args);
        // its daemon would end with the job's container, and be looked for from this one
        const command = tool === 'gradle' ? [...argv, '--no-daemon'] : argv;
        return yield* submit(run, { name, command, env: [], detach: false });
      });

    const list = (run: RunsRun): number => {
      const at = files(run);
      let names: string[] = [];
      try {
        names = readdirSync(join(at.root, STATE_DIR)).filter((f) => f.endsWith('.json'));
      } catch {
        // nothing ran yet
      }
      const states = names
        .flatMap((f) => at.state(f.slice(0, -'.json'.length)) ?? [])
        .toSorted((a, b) => b.createdMs - a.createdMs);
      if (!states.length) run.out('No build runs.\n');
      for (const s of states) run.out(`${runLine(s)}\n`);
      return RUN_EXIT.ok;
    };

    const dispatch = (args: string[], run: RunsRun): Effect.Effect<number> =>
      Effect.gen(function* dispatching() {
        const [command, ...rest] = args;
        if (command === 'gate') {
          const [tool = '', dash, ...argv] = rest;
          if (dash !== '--' || !argv.length) return fail(run, 'gate <tool> -- <command...>');
          return yield* gate(run, tool, argv);
        }
        if (command === 'runs') return list(run);
        if (command === 'run') {
          const what = wanted(rest);
          if ('error' in what) return fail(run, what.error);
          const says = yield* hostSays(run);
          if (says === 'off') return fail(run, 'build runs are off here: run the command yourself', RUN_EXIT.off);
          if (says === 'silent') return fail(run, "the host isn't answering: try again in a minute");
          return yield* submit(run, what);
        }
        const [name = '', ...flags] = rest;
        if (!RUN_NAME.test(name)) return fail(run, `${command} needs the run's name (shared-build runs lists them)`);
        if (command === 'cancel') {
          const got = yield* ask(run, { cancel: name });
          if (!got.id) return fail(run, got.error ?? 'not cancelled');
          run.out(`Cancelled "${name}".\n`);
          return RUN_EXIT.ok;
        }
        const state = files(run).state(name);
        if (!state) return fail(run, `no run "${name}"`);
        if (flags.includes('-f') || flags.includes('--follow')) return yield* attach(run, name, state.id);
        copy(run, files(run).log(state.id), 0);
        return RUN_EXIT.ok;
      });

    return { run: dispatch };
  }

  static layer = Layer.sync(this, () => this.make());
}
