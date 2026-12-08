// The person's channels, run: an actor per channel, applied live from what the cluster says (a new channel starts, a
// removed one stops, an attach, detach or move changes routing at once without reconnecting; a companion that leaves
// gives up its threads there). Attachments a channel can't take (a second companion or a trigger word on a bot channel;
// on a shared one a trigger word for two companions, two defaults) are refused before anything changes.
import { collision, type Channel, type ChannelStatus } from '@agentlab/core/channels';
import type { Logger } from '@agentlab/platform/log';
import type { Worker } from 'bullmq';
import { ChannelActor, type ActorDeps } from './actor.ts';
import { dropThreads } from './db/index.ts';
import { Refused } from './errors.ts';

// Why this set of channels can't be applied, or ''.
export function invalid(list: readonly Channel[]): string {
  const ids = new Set<string>();
  for (const c of list) {
    if (ids.has(c.id)) return `channel ${c.id} is listed twice`;
    ids.add(c.id);
    const why = collision(c.app, c.attach);
    if (why) return `${c.id}: ${why}`;
  }
  return '';
}

export interface ServiceDeps extends ActorDeps {
  // an attached companion's send worker on a channel, kept while it is attached (none in tests that drive sends
  // directly)
  worker?: (actor: ChannelActor, companion: string) => Worker;
}

export class ChannelsService {
  readonly actors = new Map<string, ChannelActor>();
  private readonly workers = new Map<string, Map<string, Worker>>(); // channel -> companion -> its send worker
  private readonly deps: ServiceDeps;
  private readonly log: Logger;

  constructor(deps: ServiceDeps) {
    this.deps = deps;
    this.log = deps.log;
  }

  // The person's channels as the cluster now has them: refused whole when invalid, else applied.
  async apply(list: readonly Channel[]): Promise<void> {
    const why = invalid(list);
    if (why) throw new Refused(why);
    const wanted = new Map(list.map((c) => [c.id, c]));
    for (const [id, actor] of this.actors) {
      if (wanted.has(id)) continue;
      if (actor.life.can({ type: 'REMOVE' })) await actor.control('REMOVE');
      await this.drop(id);
    }
    for (const c of list) {
      const had = this.actors.get(c.id);
      if (had && had.channel.app !== c.app) throw new Refused(`${c.id} is a ${had.channel.app} channel, not ${c.app}`);
      if (had) {
        const attachedBefore = JSON.stringify(had.channel.attach);
        for (const a of had.channel.attach)
          if (!c.attach.some((x) => x.companion === a.companion)) dropThreads(this.deps.db, c.id, a.companion);
        had.channel = c; // routing, policy and identity read it at each event
        await this.sendWorkers(had);
        if (JSON.stringify(c.attach) !== attachedBefore) void had.tellDirectory(true); // a new companion learns it
        continue;
      }
      const actor = new ChannelActor(c, { ...this.deps, log: this.log });
      this.actors.set(c.id, actor);
      await this.sendWorkers(actor);
      await actor.start();
    }
  }

  // A send worker for each companion attached to the channel now, and none for one detached.
  private async sendWorkers(actor: ChannelActor): Promise<void> {
    const make = this.deps.worker;
    if (!make) return;
    const id = actor.channel.id;
    const mine = this.workers.get(id) ?? new Map<string, Worker>();
    this.workers.set(id, mine);
    const attached = new Set(actor.channel.attach.map((a) => a.companion));
    for (const [companion, w] of mine) {
      if (attached.has(companion)) continue;
      await w.close();
      mine.delete(companion);
    }
    for (const companion of attached) if (!mine.has(companion)) mine.set(companion, make(actor, companion));
  }

  private async drop(id: string): Promise<void> {
    for (const w of this.workers.get(id)?.values() ?? []) await w.close();
    this.workers.delete(id);
    await this.actors.get(id)?.stop();
    this.actors.delete(id);
  }

  get(id: string): ChannelActor {
    const actor = this.actors.get(id);
    if (!actor) throw new Refused(`no channel ${id}`);
    return actor;
  }

  // Every channel's state, or only those `companion` is attached to.
  list(companion?: string): ChannelStatus[] {
    return [...this.actors.values()]
      .filter((a) => !companion || a.channel.attach.some((x) => x.companion === companion))
      .map((a) => a.status());
  }

  async stop(): Promise<void> {
    for (const id of this.actors.keys()) await this.drop(id);
  }
}
