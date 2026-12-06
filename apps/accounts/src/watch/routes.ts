// The watch's routes: the owner's (the hub and the agent's `watch` command, with the Accounts key) and a companion's
// (the bridge, its own key). A companion starts watches as itself, relays only the owner's button presses (merge, undo,
// decline, confirm, stop) and takes the notices of the watches it was called for. A watch's plan is approved only from
// outside the agent's container (the hub, or a companion's button): its own chats share the agent's files, its key
// included, so a confirm from inside is refused.
import { networkInterfaces } from 'node:os';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { BUTTON_ACTIONS, watchBridge, watchOwner } from '@agentlab/contracts/watch';
import { refuse, serve } from '@agentlab/contracts/fastify';
import * as engine from './engine.ts';
import * as store from './store.ts';
import { viewOf } from './view.ts';
import { watchOver } from './watch-machine.ts';

export type Outside = (req: FastifyRequest) => boolean;

// Whether a request came from outside the agent's container: not loopback and not one of the container's own addresses
// (a process inside it reaching its own network address).
export function fromOutside(req: FastifyRequest): boolean {
  const ip = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
  if (!ip || ip === '::1' || ip.startsWith('127.')) return false;
  const own = Object.values(networkInterfaces())
    .flat()
    .map((a) => a?.address);
  return !own.includes(ip);
}

const INSIDE = 'Approve a watch on the hub, or with its button in chat.';

export function serveWatchOwner(app: FastifyInstance, d: engine.WatchDeps, outside: Outside = fromOutside): void {
  serve(app, watchOwner.list, async () => {
    const rows = store.allWatches(d);
    return {
      watches: await Promise.all(rows.map((w) => viewOf(d, w))),
      connectors: engine.connectorList(d.ctx).map((c) => c.name),
    };
  });
  serve(app, watchOwner.needs, () => Promise.resolve({ asks: engine.asksOf(d) }));
  serve(app, watchOwner.start, (input) => engine.start(d, { ...input, by: input.by || 'the owner on the hub' }));
  serve(app, watchOwner.act, async (input, req) => {
    if (input.action === 'confirm' && !outside(req)) throw refuse(403, INSIDE);
    return { message: await engine.act(d, input) };
  });
}

export function serveWatchBridge(
  scope: FastifyInstance,
  d: engine.WatchDeps,
  caller: (req: FastifyRequest) => string,
  outside: Outside = fromOutside,
): void {
  serve(scope, watchBridge.start, (input, req) => {
    if (input.called && input.called.companion !== caller(req))
      throw refuse(403, 'a companion starts watches as itself');
    return engine.start(d, { ...input, by: input.by || 'the owner' });
  });
  serve(scope, watchBridge.notices, (_input, req) => {
    const items = store
      .waitingNotices(d)
      .filter((n) => n.called === null || n.called.companion === caller(req))
      .map((n) => ({ id: n.id, watch: n.watchId, kind: n.kind, text: n.text, called: n.called, buttons: n.buttons }));
    return Promise.resolve({ items });
  });
  serve(scope, watchBridge.taken, (input, req) => {
    const n = store.waitingNotices(d).find((x) => x.id === input.id);
    if (n && n.called !== null && n.called.companion !== caller(req))
      throw refuse(403, 'not a notice of this companion');
    store.noticeTaken(d, input.id);
    return Promise.resolve({ ok: true as const });
  });
  serve(scope, watchBridge.act, async (input, req) => {
    if (!(BUTTON_ACTIONS as readonly string[]).includes(input.action))
      throw refuse(403, 'a companion relays buttons only');
    if (input.action === 'confirm' && !outside(req)) throw refuse(403, INSIDE);
    const w = store.watchRow(d, input.id);
    if (!w || watchOver(w.state)) throw refuse(409, 'That watch is over.');
    if (w.called?.companion !== caller(req)) throw refuse(403, 'not a watch of this companion');
    return { message: await engine.act(d, input) };
  });
}
