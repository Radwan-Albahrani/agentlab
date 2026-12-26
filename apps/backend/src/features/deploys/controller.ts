// The Manage page's routes and the stacks' Deploy: add, resize or remove an agent, resize the disks, set the short
// address, deploy a stack.
import { Context, Effect, Layer } from 'effect';
import { Answer } from '@/core/answer.ts';
import { route, type Route } from '@/features/display/index.ts';
import { DeploysService } from './service.ts';
import { instructionsNow } from './utils/actions.ts';
import { manage } from './utils/page.ts';

export class DeploysController extends Context.Service<DeploysController, { readonly routes: readonly Route[] }>()(
  'agentlab/deploys/DeploysController',
  {
    make: Effect.gen(function* make() {
      const deploys = yield* DeploysService;
      const answer = yield* Answer;
      return {
        routes: [
          route('GET', '/api/manage', 'page.manage', (v) => manage(v)),
          route('POST', '/api/manage/(add|resize|remove)', 'page.manage', (v, m, b) =>
            answer.answered('hub.deploys.agent', deploys.agent(v.services, v.ctx, m[0] ?? '', b)),
          ),
          route('POST', '/api/manage/disks', 'page.manage', (v, _m, b) =>
            answer.answered('hub.deploys.disks', deploys.disks(v.services, v.ctx, b)),
          ),
          route('POST', '/api/manage/address', 'page.manage', (v, _m, b) =>
            answer.answered('hub.deploys.address', deploys.address(v.services, v.ctx, b)),
          ),
          route('POST', '/api/manage/t3', 'page.manage', (v, _m, b) =>
            answer.answered('hub.deploys.t3', deploys.t3(v.services, v.ctx, b)),
          ),
          route('POST', '/api/manage/cpus', 'page.manage', (v, _m, b) =>
            answer.answered('hub.deploys.cpus', deploys.cpus(v.services, v.ctx, b)),
          ),
          route('POST', '/api/manage/builds', 'page.manage', (v, _m, b) =>
            answer.answered('hub.deploys.builds', deploys.builds(v.services, v.ctx, b)),
          ),
          route('POST', '/api/manage/http', 'page.manage', (v, _m, b) =>
            answer.answered('hub.deploys.http', deploys.http(v.services, v.ctx, b)),
          ),
          // every signed-in person reads what their agent is told; only an admin changes it
          route('GET', '/api/instructions', null, (v) => instructionsNow(v.services)),
          route('POST', '/api/manage/instructions', 'page.manage', (v, _m, b) =>
            answer.answered('hub.deploys.instructions', deploys.instructions(v.services, v.ctx, b)),
          ),
          route('POST', '/api/config/deploy', 'page.config', (v, _m, b) =>
            answer.answered('hub.deploys.stack', deploys.stack(v.services, v.ctx, b)),
          ),
        ],
      };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(Answer.layer));
}
