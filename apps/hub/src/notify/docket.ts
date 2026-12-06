// The Docket service's notices for a person (contracts' docket-notify): one web push to each of their devices, naming
// the issue but never its text; Home's Needs-you row comes from Docket itself (counts only).
import type { Input } from '@agentlab/contracts';
import type { notify } from '@agentlab/contracts/docket-notify';
import type { Hub } from '../hub.ts';

type Notice = Input<typeof notify>;

const SAID: Record<Notice['kind'], string> = {
  mention: 'Someone mentioned you',
  reply: 'A reply for you',
  assigned: 'An issue is yours now',
  ask: 'Your agent asks you about an issue',
  invite: 'You are invited to a board',
  status: 'An issue you follow is closed',
};

export async function notifyDocket(h: Hub, n: Notice): Promise<void> {
  const person = n.person.trim().toLowerCase();
  const message = {
    title: `Docket · ${n.issue || n.board}`,
    body: SAID[n.kind],
    url: n.issue ? `/docket?issue=${encodeURIComponent(n.issue)}` : '/docket?inbox=1',
    tag: `docket/${n.board}/${n.issue || 'invite'}`,
    badge: n.unread,
  };
  for (const sub of h.webpush.subscriptions(person)) {
    await h.background.webPush({ person, endpoint: sub.endpoint, case: message.tag, message });
  }
}
