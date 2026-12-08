// T3 driven from the host (agentctl, the watcher), where no T3 client of an agent's own runs: a project and a chat
// started in an agent's T3 through docker exec, a notice into its chat. Each is an Effect with one evlog wide event,
// like the client's.
import { join } from 'node:path';
import { newestOwnerChat, readT3 } from './db/index.ts';
import { Effect } from 'effect';
import * as cli from './cli.ts';
import { failure, type T3Refused, type T3Unreachable } from './errors.ts';
import { op } from './op.ts';
import { asScalarString as str } from '@agentlab/platform/utils/json';

// Makes `path` a T3 project (T3 takes it whether or not its server runs).
export function addProject(c: cli.Cli, title: string, path: string): Effect.Effect<void, T3Unreachable | T3Refused> {
  const args = ['project', 'add', '--title', title, path];
  return op('project-add', { project: path, via: c.via }, Effect.asVoid(cli.ran(c, 'add a project', args, 60_000)));
}

export interface HostStart {
  project: string;
  title: string;
  provider: string; // a provider instance T3 has on
  model: string;
  prompt: string;
}

// A chat started in the project on the named model: its thread ('' when T3 did not say).
export function startChat(c: cli.Cli, s: HostStart): Effect.Effect<string, T3Unreachable | T3Refused> {
  const label = 'start a chat';
  const args = cli.startArgs({
    project: s.project,
    title: s.title,
    model: ['--provider', s.provider, '--model', s.model],
  });
  return op(
    'start',
    { project: s.project, via: c.via },
    Effect.flatMap(
      Effect.tryPromise({ try: () => cli.thread(c, args, s.prompt, 120_000), catch: (e) => failure(label, e) }),
      (t) =>
        t.ok
          ? Effect.succeed(str(t.out['threadId']))
          : Effect.fail(failure(label, cli.threadFailure(t, 'T3 did not start it'))),
    ),
  );
}

// The chat the owner was in last, from T3's database under `home` (its ~/.t3 as the host sees it); '' when T3 has no
// database or no chat yet.
export function activeChat(home: string): string {
  try {
    return readT3(join(home, 'userdata', 'statev2.sqlite'), newestOwnerChat);
  } catch {
    return '';
  }
}

// A short notice into the agent's most recently active chat: the chat it went to, or '' when it has none to tell.
export function notice(c: cli.Cli, home: string, text: string): Effect.Effect<string, T3Unreachable | T3Refused> {
  const label = 'send a notice';
  return Effect.flatMap(
    Effect.sync(() => activeChat(home)),
    (chat) =>
      chat
        ? op(
            'notice',
            { chat, via: c.via },
            Effect.flatMap(
              Effect.tryPromise({
                try: () => cli.thread(c, cli.sendArgs(chat), text),
                catch: (e) => failure(label, e),
              }),
              (t) =>
                t.ok ? Effect.succeed(chat) : Effect.fail(failure(label, cli.threadFailure(t, 'T3 did not take it'))),
            ),
          )
        : Effect.succeed(''),
  );
}
