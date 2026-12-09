// A request's viewer, from the gate's proof (checked here, never taken from a parameter): one of the cluster's people.
import { headerOf, identify, type Trust } from '@agentlab/platform/auth';
import { refuse } from '@agentlab/platform/rpc/fastify';
import type { FastifyRequest } from 'fastify';
import type { PersonWho } from '../../features/boards/index.ts';
import type { Ctx } from './ctx.ts';

export function viewerOf(ctx: Ctx, deps: { trust: () => Trust }, req: FastifyRequest): PersonWho {
  const found = identify(ctx.cluster(), headerOf(req.headers), deps.trust());
  if (!found.ok) throw refuse(401, found.why);
  if (!found.viewer.email || found.viewer.email === 'local') throw refuse(403, 'Docket is for the cluster’s people.');
  return { kind: 'person', email: found.viewer.email, admin: found.viewer.admin };
}
