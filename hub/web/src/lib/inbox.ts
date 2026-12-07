import type { NeedItem } from '@agentlab/contracts/hub';
import type { Decision } from '@agentlab/contracts/hub-companions';
import { timeOfDay } from './format';

/** One row of the Needs you inbox: one of your decisions, or a counted item that has none (a chat asking, a
 * companion down, a disk filling). */
export interface InboxRow {
  need: NeedItem;
  d?: Decision;
}

/** Who a decision is for, or who asked for it ('' when it is your own). */
export const askedBy = (d: Decision) => (d.who ? (d.kind === 'request' ? `${d.who} asked` : `For ${d.who}`) : '');

/** The person a row keeps waiting ('' when only you). */
export const whoWaits = ({ need, d }: InboxRow) => (d ? d.who : need.who);

const since = ({ need, d }: InboxRow) => (d ? d.at : (need.since ?? Infinity));

/** Whether an item without decisions needs you: it waits on you (counted), or something failed. */
const priority = (n: NeedItem) => n.count > 0 || n.tone === 'bad';

/** Everything waiting on you, one row each: what keeps someone else waiting first, then the oldest first. An item
 * stands for its decisions; one without decisions is a row when it waits on you or failed. */
export function inbox(needs: NeedItem[]): InboxRow[] {
  const rows = needs.flatMap((need): InboxRow[] =>
    need.decisions?.length ? need.decisions.map((d) => ({ need, d })) : priority(need) ? [{ need }] : [],
  );
  return rows.toSorted((a, b) => Number(!whoWaits(a)) - Number(!whoWaits(b)) || since(a) - since(b));
}

/** A row's key, the same across reloads and devices: its companion and decision, else the item's own. */
export const rowKey = (r: InboxRow) => (r.d ? `${r.need.companion?.name}/${r.d.id}` : r.need.key);

/** When a row can be put off till (epoch s): in an hour, in three, tomorrow at 9. */
export function laterChoices(now: number): { label: string; until: number }[] {
  const morning = new Date(now * 1000);
  morning.setDate(morning.getDate() + 1);
  morning.setHours(9, 0, 0, 0);
  return [
    { label: 'In 1 hour', until: now + 3600 },
    { label: 'In 3 hours', until: now + 3 * 3600 },
    { label: `Tomorrow ${timeOfDay(morning.getTime() / 1000)}`, until: morning.getTime() / 1000 },
  ];
}

/** The rows waiting on the same person as `r` at the same companion, `r` among them: what "Approve all" sends. A
 * sign-in is never approved in bulk. */
export const samePerson = <R extends InboxRow>(rows: R[], r: R): R[] =>
  r.d?.who
    ? rows.filter(
        (x) =>
          !!x.d &&
          x.d.who === r.d?.who &&
          x.d.state === 'waiting' &&
          x.d.kind !== 'login' &&
          x.need.companion?.name === r.need.companion?.name,
      )
    : [];

/** What is worth a look but waits on no one (mentions, comments, done; a setup to finish), newest first. */
export const worthALook = (needs: NeedItem[]) =>
  needs.filter((n) => !priority(n) && !n.decisions?.length).toSorted((a, b) => (b.since ?? 0) - (a.since ?? 0));
