// The agent's notes to its owner: kept until the hub takes them (a restart of either loses none), taken once, gone after
// a day.
import { randomUUID } from 'node:crypto';
import {
  LINK_MAX,
  NOTES_PER_CHAT_HOUR,
  NOTES_PER_HOUR,
  PENDING_MAX,
  TEXT_MAX,
  TITLE_MAX,
  type Note,
  type Outcome,
} from '@agentlab/core/notify';
import { DAY_MS, HOUR_MS } from '@agentlab/platform/utils/time';
import { Context, Effect, Layer } from 'effect';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { TooManyNotes, NotifyFailed } from './errors.ts';
import { NotifyRepository } from './repository.ts';
import { cleanLink, plainLine } from './utils/text.ts';

export type NewNote = Pick<Note, 'thread' | 'title' | 'text' | 'urgent' | 'quiet' | 'link'>;

export class NotifyService extends Context.Service<
  NotifyService,
  {
    readonly send: (note: NewNote) => Effect.Effect<string, TooManyNotes | NotifyFailed>; // its id
    readonly outcome: (id: string) => Effect.Effect<Outcome | null>;
    readonly pending: Effect.Effect<Note[]>;
    readonly taken: (id: string, outcome: Outcome) => Effect.Effect<void>;
  }
>()('agentlab/notify/NotifyService', {
  make: Effect.gen(function* make() {
    const ctx = yield* AgentCtx;
    const repo = yield* NotifyRepository;
    return {
      send: (note) =>
        Effect.gen(function* sending() {
          const now = ctx.now();
          const title = plainLine(note.title);
          const text = plainLine(note.text);
          const link = note.link ? cleanLink(note.link) : '';
          if (!text) return yield* new NotifyFailed({ message: 'say what happened: notify "<text>"' });
          if (text.length > TEXT_MAX)
            return yield* new NotifyFailed({ message: `the text is over ${TEXT_MAX} characters: say it shorter` });
          if (title.length > TITLE_MAX)
            return yield* new NotifyFailed({ message: `the title is over ${TITLE_MAX} characters` });
          if (link === null || link.length > LINK_MAX)
            return yield* new NotifyFailed({ message: 'the link must be an http(s) or t3code address' });
          yield* repo.drop(now - DAY_MS);
          if ((yield* repo.made(now - HOUR_MS, note.thread)) >= NOTES_PER_CHAT_HOUR)
            return yield* new TooManyNotes({
              message: `not sent: this chat sent ${NOTES_PER_CHAT_HOUR} notes in the last hour, the most it may`,
            });
          if ((yield* repo.made(now - HOUR_MS)) >= NOTES_PER_HOUR)
            return yield* new TooManyNotes({
              message: `not sent: your chats sent ${NOTES_PER_HOUR} notes in the last hour, the most they may`,
            });
          const id = randomUUID();
          const { thread, urgent, quiet } = note;
          yield* repo.add({ id, thread, title, text, urgent, quiet, link, createdMs: now });
          return id;
        }),
      outcome: repo.outcome,
      pending: Effect.suspend(() =>
        Effect.map(repo.pending(ctx.now() - DAY_MS, PENDING_MAX), (rows) =>
          rows.map(({ createdMs, outcome: _none, ...note }) => ({ ...note, created: createdMs })),
        ),
      ),
      taken: repo.taken,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(NotifyRepository.layer));
}
