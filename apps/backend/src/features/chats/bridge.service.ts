// The companion bridge's rules: which companion a key is, which chats it owns, and how it starts a chat. A chat a
// companion bot starts speaks for that companion's record: it gets the companion's Docket tools and the role the owner
// wrote for it.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Cause, Context, Effect, Layer } from 'effect';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { COMPANION_NAME } from '@agentlab/core/names';
import { keyMatches } from '@/core/key.ts';
import { Runner } from '@/core/runner.ts';
import type { ChatsService } from './service.ts';
import { bridgeError } from './utils/answer.ts';
import { modelOf, type StartInput } from './utils/bridge.ts';
import { companions } from './utils/companions.ts';

// The tag T3's lists hide a companion's chats by.
export const HIDDEN_TAG = 'bot';
// How many chats one `hide` call tags or untags: each is a T3 command on a token of its own (about a second), and the
// companion's call must not time out over a long history.
export const HIDE_BATCH = 20;

type Chats = Context.Service.Shape<typeof ChatsService>;

export class ChatsBridgeService extends Context.Service<
  ChatsBridgeService,
  {
    // The companion whose key `key` is (constant time); '' when it is none of theirs.
    readonly companionOf: (key: string) => Effect.Effect<string>;
    // Whether `companion` started chat `thread` through the bridge, or Docket granted it to that companion's record.
    readonly owns: (chats: Chats, companion: string, thread: string) => Effect.Effect<boolean>;
    // The chat for a start: the one this companion's request id already opened, or a new one.
    readonly start: (chats: Chats, companion: string, input: StartInput) => Effect.Effect<string, unknown>;
    // Makes T3's lists leave out (or show again) the chats this companion started over the bridge, HIDE_BATCH a call,
    // from the tags T3 has now: safe to repeat, and what a failed tag is retried by.
    readonly hide: (chats: Chats, companion: string, hidden: boolean) => Effect.Effect<void, unknown>;
  }
>()('agentlab/chats/ChatsBridgeService', {
  make: Effect.gen(function* chatsBridge() {
    const ctx = yield* AgentCtx;
    const run = (yield* Runner).promise;
    const inFlight = new Map<string, Promise<string>>();

    const warned = (what: string) =>
      Effect.catchCause((cause: Cause.Cause<unknown>) =>
        Effect.sync(() => {
          ctx.log.warn(what, Cause.pretty(cause));
        }),
      );

    // On its own: a tag that fails or is slow never fails, delays or repeats the start (the companion's next `hide`
    // tags it then).
    const tagStarted = (thread: string) => {
      void run(
        ctx.t3
          .client()
          .tag(thread, HIDDEN_TAG, true)
          .pipe(warned(`new chat ${thread} not hidden yet:`)),
      );
    };

    const startNew = (chats: Chats, companion: string, request: string, input: StartInput) => {
      const p = companions.ofContainer(ctx, companion);
      const role = p?.prompt ? `You work as ${p.name}. The owner describes your role:\n${p.prompt}\n\n` : '';
      const open = ctx.t3
        .client()
        .start({
          project: input.project,
          title: input.title ?? '',
          prompt: role + input.message,
          model: modelOf(ctx.t3.modelSettings(), input.tier, input.effort),
        })
        .pipe(
          Effect.mapError((error) => bridgeError(ctx, error, 'T3 did not start the chat')),
          Effect.tap((threadId) =>
            chats.startedOverBridge({
              threadId,
              companionId: companion,
              personaId: p?.id,
              requestId: request,
              atMs: ctx.now(),
            }),
          ),
          Effect.tap((threadId) =>
            Effect.sync(() => {
              if (input.hidden) tagStarted(threadId);
            }),
          ),
        );
      return chats.granting(open);
    };

    return {
      companionOf: (key) =>
        Effect.sync(() => {
          let names: string[];
          try {
            names = readdirSync(ctx.paths.bridgeKeys);
          } catch {
            return '';
          }
          for (const file of names) {
            const name = file.endsWith('.key') ? file.slice(0, -4) : '';
            if (COMPANION_NAME.test(name) && keyMatches(join(ctx.paths.bridgeKeys, file), key)) return name;
          }
          return '';
        }),
      owns: (chats, companion, thread) => chats.owns(companion, companions.ofContainer(ctx, companion)?.id, thread),
      hide: (chats, companion, hidden) =>
        Effect.gen(function* hide() {
          const t3 = ctx.t3.client();
          const own = yield* chats.bridgedBy(companion);
          if (hidden) yield* t3.hideTagged(HIDDEN_TAG).pipe(warned("T3's lists don't hide tagged chats yet:"));
          const tagged = yield* t3.tagged(own, HIDDEN_TAG);
          const wrong = own.filter((thread) => tagged.has(thread) && tagged.get(thread) !== hidden);
          for (const thread of wrong.slice(0, HIDE_BATCH)) {
            yield* t3.tag(thread, HIDDEN_TAG, hidden).pipe(
              // one chat T3 refuses never holds up the rest; a T3 that is away fails the call
              Effect.catchTag('T3Refused', (error) =>
                Effect.sync(() => {
                  ctx.log.warn(`chat ${thread} not ${hidden ? 'hidden' : 'shown again'}:`, error.why);
                }),
              ),
            );
          }
        }).pipe(Effect.mapError((error) => bridgeError(ctx, error))),
      start: (chats, companion, input) =>
        Effect.gen(function* start() {
          const request = `${companion}/${input.requestId}`;
          const kept = yield* chats.keptStart(request, ctx.now());
          if (kept) return kept;
          const running = inFlight.get(request);
          const work =
            running ?? run(startNew(chats, companion, request, input)).finally(() => inFlight.delete(request));
          if (!running) inFlight.set(request, work);
          return yield* Effect.tryPromise({ try: () => work, catch: (error) => error });
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
