// The watch's routes: the owner's (the hub and the agent's `watch` command, with the Accounts key) and a companion's
// (the bridge, its own key). A companion starts watches as itself, relays only the owner's button presses (merge, undo,
// decline, confirm, stop) and takes the notices of the watches it was called for. A confirm, merge or undo needs the
// owner's signed approval (approval.ts, checked in engine.act) on either route: the agent's own chats share its key,
// so a key proves nothing.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { BUTTON_ACTIONS, WatchView, watchBridge, watchOwner } from '@agentlab/core/watch';
import { issuesText, refuse, serve } from '@agentlab/platform/rpc/fastify';
import * as engine from './engine.ts';
import * as store from './store.ts';
import { viewOf } from './view.ts';
import { watchOver } from '@/features/watches/accounts/watch.machine.ts';

// One watch's view, or null (logged) when it can't be built or breaks the contract: the others still answer.
async function shownView(d: engine.WatchDeps, w: store.WatchRow): Promise<WatchView | null> {
  try {
    const shown = WatchView.safeParse(await viewOf(d, w));
    if (shown.success) return shown.data;
    d.ctx.log.error(`watch ${w.id} left out of the list, its view breaks the contract: ${issuesText(shown.error)}`);
  } catch (error) {
    d.ctx.log.error(`watch ${w.id} left out of the list, its view failed:`, error);
  }
  return null;
}

export function serveWatchOwner(app: FastifyInstance, d: engine.WatchDeps): void {
  serve(app, watchOwner.list, async () => {
    const rows = store.allWatches(d);
    const views = await Promise.all(rows.map((w) => shownView(d, w)));
    return { watches: views.filter((v) => v !== null), connectors: engine.connectorList(d.ctx).map((c) => c.name) };
  });
  serve(app, watchOwner.needs, () => Promise.resolve({ asks: engine.asksOf(d) }));
  serve(app, watchOwner.start, (input) => engine.start(d, { ...input, by: input.by || 'the owner on the hub' }));
  serve(app, watchOwner.act, async (input) => ({ message: await engine.act(d, input) }));
}

export function serveWatchBridge(
  scope: FastifyInstance,
  d: engine.WatchDeps,
  caller: (req: FastifyRequest) => string,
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
    const w = store.watchRow(d, input.id);
    if (!w || watchOver(w.state)) throw refuse(409, 'That watch is over.');
    if (w.called?.companion !== caller(req)) throw refuse(403, 'not a watch of this companion');
    return { message: await engine.act(d, input) };
  });
}
