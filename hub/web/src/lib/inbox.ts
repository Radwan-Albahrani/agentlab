import type { Decision, NeedItem } from '../api/types';

/** One row of the Needs you inbox: one of your decisions, or a counted item that has none (a chat asking, a
 * companion down, a disk filling). */
export interface InboxRow {
  need: NeedItem;
  d?: Decision;
}

/** Who a decision is for, or who asked for it ('' when it is your own). */
export const askedBy = (d: Decision) => (d.who ? (d.kind === 'request' ? `${d.who} asked` : `For ${d.who}`) : '');

/** The person a row keeps waiting ('' when only you). */
export const whoWaits = ({ need, d }: InboxRow) => (d ? d.who : (need.who ?? ''));

const since = ({ need, d }: InboxRow) => (d ? d.at : (need.since ?? Infinity));

/** Everything waiting on you, one row each: what keeps someone else waiting first, then the oldest first. An item
 * stands for its decisions; one without decisions is a row when it counts. */
export function inbox(needs: NeedItem[]): InboxRow[] {
  const rows = needs.flatMap((need): InboxRow[] =>
    need.decisions?.length ? need.decisions.map((d) => ({ need, d })) : need.count > 0 ? [{ need }] : [],
  );
  return rows.sort((a, b) => Number(!whoWaits(a)) - Number(!whoWaits(b)) || since(a) - since(b));
}

/** What is worth a look but waits on no one: the uncounted items without a decision. */
export const worthALook = (needs: NeedItem[]) => needs.filter((n) => n.count === 0 && !n.decisions?.length);
