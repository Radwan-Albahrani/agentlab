// What an agent's PR watches tell their owner outside the hub's pages: each ask once, as web push and Bark; and, for an
// agent with no companion, the outcomes a companion would have posted, from the same notice rows.
import type { Output } from '@agentlab/core';
import type { watchOwner } from '@agentlab/core/watch';
import { companions, hubUrls, isHostAgent, ownerOf } from '@agentlab/platform/cluster';
import { short } from '@/core/utils/text.ts';
import { now } from '@/core/utils/clock.ts';
import { DAY_MS } from '@agentlab/platform/utils/time';
import type { ViewServices } from '@/features/display/index.ts';
import { ping } from '@/features/push/index.ts';
import { askedBy } from './needs.ts';
import { tell } from './tell.ts';

type Notice = Output<typeof watchOwner.notices>['items'][number];

// A notice worth a push: what broke, what didn't hold, a fix that failed and how it ended. Not progress, and not what a
// watch asks (that is pushed as an ask).
function outcome(n: Notice): boolean {
  if (n.kind === 'needs' || !n.text) return false;
  return ['severe', 'hit', 'summary'].includes(n.kind) || ['bad', 'look', 'warn'].includes(n.tone);
}

// The watch's card: a path for the web app, a full link for the iPhone.
function card(h: ViewServices, agent: string, watch: string): { path: string; url: string } {
  const path = `/agents/${agent}?watch=${encodeURIComponent(watch)}#watches`;
  return { path, url: `${hubUrls(h.cluster()).url}${path}` };
}

async function asks(h: ViewServices, agent: string, person: string): Promise<void> {
  // nobody to tell yet: what waits is told once a device is there
  if (!h.push.subscriptions(person).length && !h.push.settings(person).device_key) return;
  const { watches } = await h.agents.watches(agent); // no answer: what was told stays told
  const told = new Set(h.sent.watchAsked(agent));
  const waiting = watches.flatMap((w) => askedBy(agent, w));
  for (const a of waiting.filter((x) => !told.has(x.told))) {
    const to = card(h, agent, a.watch);
    const title = short(a.title, 80);
    const message = { title, body: a.detail, url: to.path, tag: `watch/${agent}/${a.watch}/${a.slot}` };
    const phone = ping({
      person,
      title: `✋ ${title}`,
      body: a.detail,
      level: 'timeSensitive',
      group: agent,
      kind: 'ask',
      profile: agent,
      url: to.url,
    });
    await tell(h, person, message, phone);
  }
  h.sent.setWatchAsked(
    agent,
    waiting.map((a) => a.told),
  );
}

async function notices(h: ViewServices, agent: string, person: string): Promise<void> {
  const at = now();
  let since = h.sent.watchSince(agent);
  if (since === undefined) {
    since = at; // the first look starts here: no backlog
    h.sent.setWatchSince(agent, since);
  }
  const items = await h.agents.watchNotices(agent);
  if (!items.length) return;
  // older ones waited through an outage, or a companion that is gone: dropped, never sent in a burst
  const floor = Math.max(since, at - DAY_MS);
  for (const n of items.filter((x) => x.created > floor && outcome(x))) {
    const to = card(h, agent, n.watch);
    const pr = `${n.pr.repo}#${n.pr.number}`;
    const body = n.owner || n.text;
    const message = { title: `Watch · ${pr}`, body, url: to.path, tag: `watch/${agent}/${n.id}` };
    const phone = ping({
      person,
      title: `👀 ${pr}`,
      subtitle: short(n.pr.title, 42),
      body,
      level: n.kind === 'severe' ? 'timeSensitive' : 'active',
      group: agent,
      kind: 'watch',
      profile: agent,
      url: to.url,
    });
    await tell(h, person, message, phone);
    // the floor moves past what was told: a mark that never reaches the agent tells nothing twice
    h.sent.setWatchSince(agent, n.created);
  }
  await h.agents.watchTaken(
    agent,
    items.map((n) => n.id),
  );
}

// One look at one agent's watches for its owner. A companion carries its own agent's notices: the hub leaves them be.
export async function carryWatches(h: ViewServices, agent: string): Promise<void> {
  const cluster = h.cluster();
  const person = ownerOf(cluster, agent);
  if (!person || isHostAgent(cluster, agent)) return;
  await asks(h, agent, person);
  if (![...companions(cluster).values()].includes(agent)) await notices(h, agent, person);
}
