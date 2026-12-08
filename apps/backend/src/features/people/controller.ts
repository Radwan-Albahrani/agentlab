// People's own routes (contracts' `docket`): their handle and name.
import { docket } from '@agentlab/core/docket';
import { serve } from '@agentlab/platform/rpc/fastify';
import { Effect } from 'effect';
import { useLogger } from 'evlog/effect';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { answeredWith } from '../../utils/answer.ts';
import type { PeopleApi } from './service.ts';

const REFUSED = { NotInCluster: 403, BadHandle: 400, HandleTaken: 400 } as const;

export class PeopleController {
  private readonly people: PeopleApi;
  private readonly viewer: (req: FastifyRequest) => { email: string };

  constructor(people: PeopleApi, viewer: (req: FastifyRequest) => { email: string }) {
    this.people = people;
    this.viewer = viewer;
  }

  register(app: FastifyInstance): void {
    serve(app, docket.setHandle, async (i, req) => {
      const who = this.viewer(req);
      const { people } = this;
      const work = Effect.gen(function* setHandle() {
        const log = yield* useLogger();
        log.set({ person: { handle: i.handle } });
        const me = yield* people.setHandle(who.email, i.handle, i.name);
        return { message: `You are @${me.handle}.`, issue: null };
      });
      return answeredWith('docket.people.set-handle', work, REFUSED);
    });
  }
}
