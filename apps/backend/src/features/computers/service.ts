// The computers agents use through agentlab-local, as the relay and the hub's sheet see them: a pairing code, the
// computer that redeems it, its reports of where its quick tunnel is, and a request passed on to that tunnel. Nothing
// here knows who is signed in: the code and the computer's token are the only credentials.
import { PAIRING_CODE, PAIRING_TTL_S, QUICK_TUNNEL } from '@agentlab/core/local-rules';
import type { PairRequest, Paired, ReportRequest } from '@agentlab/core/local';
import type { ComputerPage } from '@agentlab/core/hub-computer';
import { bearerIs, sameKey } from '@agentlab/platform/auth';
import { errorText } from '@agentlab/platform/utils/text';
import { Context, Effect, Layer } from 'effect';
import { set, type EvlogLogger } from 'evlog/effect';
import { TooManyTries, UnknownComputer, Unreachable, WrongCode, WrongToken } from './errors.ts';
import { ComputersRepository } from './repository.ts';
import type { Stored } from './schema.ts';
import { forwarded, type Call, type Forwarded } from './utils/forward.ts';
import { newComputer, pageOf, pairingCode, Strikes } from './utils/pairing.ts';
import { NO_ADDRESS, NOT_ANSWERING, REFUSED, TOO_MANY, UNKNOWN, WRONG_CODE } from './utils/words.ts';

type NotReached = UnknownComputer | WrongToken | TooManyTries;

export interface ComputersApi {
  // a code for the agent's next pairing: the one waiting if it still has time, else a new one
  startPairing(agent: string): Effect.Effect<Stored>;
  // the computer that ran the command: the code is spent, and it gets its id and token
  redeem(request: PairRequest): Effect.Effect<Paired, WrongCode | TooManyTries>;
  // the computer by its id, when this bearer is its token
  reach(id: string, authorization: string): Effect.Effect<Stored, NotReached>;
  report(id: string, authorization: string, request: ReportRequest): Effect.Effect<void, NotReached>;
  forget(agent: string): Effect.Effect<void>;
  page(agent: string, relay: string): Effect.Effect<ComputerPage>;
  // the call passed on to the computer's tunnel; only a quick tunnel's address is ever called
  forward(computer: Stored, call: Call): Effect.Effect<Forwarded, Unreachable, EvlogLogger>;
}

export interface ComputersOptions {
  now?: () => number; // seconds
  fetch?: typeof fetch; // tests: the fake tunnels
}

export class ComputersService extends Context.Service<ComputersService, ComputersApi>()(
  'agentlab/computers/ComputersService',
) {
  static layer(options: ComputersOptions = {}): Layer.Layer<ComputersService, never, ComputersRepository> {
    return Layer.effect(
      ComputersService,
      Effect.gen(function* computers() {
        const repo = yield* ComputersRepository;
        const now = options.now ?? (() => Date.now() / 1000);
        const strikes = new Strikes(now);
        const reach = (id: string, authorization: string): Effect.Effect<Stored, NotReached> =>
          Effect.gen(function* reached() {
            if (strikes.throttled()) return yield* new TooManyTries({ message: TOO_MANY });
            const c = repo.byId(id);
            if (!c?.paired) return yield* new UnknownComputer({ message: UNKNOWN });
            if (!bearerIs(authorization, c.token)) {
              strikes.add();
              return yield* new WrongToken({ message: REFUSED });
            }
            return c;
          });
        return ComputersService.of({
          startPairing: (agent) =>
            Effect.sync(() => {
              const c = repo.get(agent) ?? newComputer(agent);
              if (c.pairing && c.pairing.expires > now()) return c;
              const next = { ...c, pairing: { code: pairingCode(), expires: now() + PAIRING_TTL_S } };
              repo.save(next);
              return next;
            }),
          redeem: (request) =>
            Effect.gen(function* redeem() {
              if (strikes.throttled()) return yield* new TooManyTries({ message: TOO_MANY });
              const c = repo.get(request.agent);
              const waiting = c?.pairing;
              if (
                !c ||
                !waiting ||
                waiting.expires <= now() ||
                !PAIRING_CODE.test(request.code) ||
                !sameKey(request.code, waiting.code)
              ) {
                strikes.add();
                return yield* new WrongCode({ message: WRONG_CODE });
              }
              const token = request.token ?? c.token;
              repo.save({
                ...c,
                paired: true,
                name: request.name,
                token,
                url: '',
                seen: now(),
                why: '',
                pairing: null,
              });
              return { id: c.id, token };
            }),
          reach,
          report: (id, authorization, request) =>
            reach(id, authorization).pipe(
              Effect.flatMap((c) =>
                Effect.sync(() => {
                  repo.save({ ...c, url: request.url, why: request.why, seen: now(), token: request.token ?? c.token });
                }),
              ),
            ),
          forget: (agent) =>
            Effect.sync(() => {
              repo.remove(agent);
            }),
          page: (agent, relay) => Effect.sync(() => pageOf(repo.get(agent), relay, now())),
          forward: (computer, call) =>
            Effect.gen(function* forward() {
              // only a quick tunnel's address was ever stored (the report is checked), and checked again before it is called
              if (!QUICK_TUNNEL.test(computer.url)) return yield* new Unreachable({ message: NO_ADDRESS });
              return yield* Effect.tryPromise({
                try: () => forwarded(options.fetch ?? fetch, computer.url, call),
                catch: (error) => error,
              }).pipe(
                Effect.catch((error) =>
                  Effect.gen(function* unreachable() {
                    yield* set({ computer: computer.id, unreachable: errorText(error) });
                    return yield* new Unreachable({ message: NOT_ANSWERING });
                  }),
                ),
              );
            }),
        });
      }),
    );
  }
}
