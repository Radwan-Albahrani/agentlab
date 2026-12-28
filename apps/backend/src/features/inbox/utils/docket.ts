// The Docket service's notices for a person (contracts' docket-notify): one web push to each of their devices, naming
// the issue but never its text; Home's Needs-you row comes from Docket itself (counts only). An ask (a run waiting on
// them) is also a Bark push to their iPhone, as every other thing waiting on them is.
import type { Input } from '@agentlab/core';
import type { notify } from '@agentlab/core/docket-notify';
import type { ViewServices } from '@/features/display/index.ts';
import { ping } from '@/features/push/index.ts';
import { tell } from './tell.ts';

type Notice = Input<typeof notify>;

const SAID: Record<Notice['kind'], string> = {
  mention: 'Someone mentioned you',
  reply: 'A reply for you',
  assigned: 'An issue is yours now',
  ask: 'Your agent asks you about an issue',
  invite: 'You are invited to a board',
  status: 'An issue you follow is closed',
};

export async function notifyDocket(h: ViewServices, n: Notice): Promise<void> {
  const person = n.person.trim().toLowerCase();
  const message = {
    title: `Docket · ${n.issue || n.board}`,
    body: SAID[n.kind],
    url: n.issue ? `/docket?issue=${encodeURIComponent(n.issue)}` : '/?tab=other',
    tag: `docket/${n.board}/${n.issue || 'invite'}`,
    badge: n.unread,
  };
  const phone =
    n.kind === 'ask'
      ? ping({
          person,
          title: `✋ ${message.title}`,
          body: message.body,
          level: 'timeSensitive',
          group: 'docket',
          kind: 'ask',
          at: Date.now(),
        })
      : undefined;
  await tell(h, person, message, phone);
}
