import type { NoticeKind, Routing } from '../api/types';
import { CHAT_APPS } from './companion';

/** Each kind of notice to you (companion/policy.py), as the Routing tab names it. */
export const NOTICE_KINDS: Record<NoticeKind, { label: string; about: string }> = {
  approval: { label: 'Approvals', about: 'A post, a change or a login waiting for your yes' },
  question: { label: 'Questions', about: 'It asked you something in a conversation' },
  finished: { label: 'Finished work', about: "A turn's end, and a poll you can close" },
  failed: { label: 'Failures', about: "Work that didn't go through" },
  review: { label: 'Review batches', about: 'Pull request reviews a colleague or the hub asked for' },
};

/** Where a notice can go: where its work started, home, or one of its apps. */
export function destinations(r: Routing): { value: string; label: string }[] {
  return [
    { value: 'origin', label: 'Where the work started' },
    { value: 'home', label: `Home (${CHAT_APPS[r.home].name})` },
    ...r.apps.map((a) => ({ value: a, label: CHAT_APPS[a].name })),
  ];
}
