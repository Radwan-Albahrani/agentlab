// What the host asks of an agent's T3 through its Accounts app (agentctl, the watcher): a project, a chat started in
// one on a model T3 has on, a notice into the owner's chat. Each is an Effect with one evlog wide event, like the
// client's.
import { Effect } from 'effect';
import * as cli from './cli.ts';
import { failure, T3Refused, type T3Unreachable } from './errors.ts';
import { chatModel } from './models.ts';
import { op } from './op.ts';
import { manifest, settings } from './runtime.ts';
import { asScalarString as str } from '@agentlab/platform/utils/json';

// Makes `path` a T3 project (T3 takes it whether or not its server runs).
export function addProject(c: cli.Cli, title: string, path: string): Effect.Effect<void, T3Unreachable | T3Refused> {
  const args = ['project', 'add', '--title', title, path];
  return op('project-add', { project: path }, Effect.asVoid(cli.ran(c, 'add a project', args, 60_000)));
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
    { project: s.project },
    Effect.flatMap(
      Effect.tryPromise({ try: () => cli.thread(c, args, s.prompt, 120_000), catch: (e) => failure(label, e) }),
      (t) =>
        t.ok
          ? Effect.succeed(str(t.out['threadId']))
          : Effect.fail(failure(label, cli.threadFailure(t, 'T3 did not start it'))),
    ),
  );
}

export interface ProjectChat {
  project: string; // a folder, made a T3 project first (already one is fine)
  projectTitle: string;
  title: string;
  prompt: string;
}

// A chat in a project on chatModel's pick (T3's userdata folder `userdata`): its thread; refused when T3 has no model
// to run it on.
export function startInProject(
  c: cli.Cli,
  userdata: string,
  s: ProjectChat,
): Effect.Effect<string, T3Unreachable | T3Refused> {
  return Effect.gen(function* startInProject() {
    yield* Effect.ignore(addProject(c, s.projectTitle, s.project));
    const model = chatModel(settings(userdata), manifest(userdata));
    if (!model)
      return yield* Effect.fail(
        T3Refused.of('T3 has no enabled provider with a known model (turn one on in T3 Code settings → Providers)'),
      );
    const [provider, name] = model;
    return yield* startChat(c, { project: s.project, title: s.title, provider, model: name, prompt: s.prompt });
  });
}

// A short notice into the chat the owner was in last (`newest`, '' when T3 has none): the chat it went to, or ''.
export function notice(
  c: cli.Cli,
  newest: Effect.Effect<string, T3Unreachable>,
  text: string,
): Effect.Effect<string, T3Unreachable | T3Refused> {
  const label = 'send a notice';
  return Effect.flatMap(
    newest,
    (chat) =>
      chat
        ? op(
            'notice',
            { chat },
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
