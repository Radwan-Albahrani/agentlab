import type { ChatAppId, Match, NoticeKind, Routing, Rule, RuleAction, Work } from '../api/types';
import { CHAT_APPS } from './companion';

/** Each kind of notice to you (companion/policy.py), as the Routing tab names it. */
export const NOTICE_KINDS: Record<NoticeKind, { label: string; about: string }> = {
  approval: { label: 'Approvals', about: 'A post, a change or a login waiting for your yes' },
  question: { label: 'Questions', about: 'It asked you something in a conversation' },
  finished: { label: 'Finished work', about: "A turn's end, and a poll you can close" },
  failed: { label: 'Failures', about: "Work that didn't go through" },
  review: { label: 'Review batches', about: 'Pull request reviews a colleague or the hub asked for' },
};

/** Each kind of work a rule can match, as a sentence names it. */
export const WORKS: Record<Work, string> = {
  task: 'tasks',
  review: 'reviews',
  errand: 'errands',
  post: 'posts from the hub',
  poll: 'polls',
};

export const FROM: Record<NonNullable<Match['by']>, string> = {
  owner: 'you',
  person: 'someone else',
  access: 'anyone with access',
};

/** Where a notice can go: where its work started, home, or one of its apps. */
export function destinations(r: Routing): { value: string; label: string }[] {
  return [
    { value: 'origin', label: 'Where the work started' },
    { value: 'home', label: `Home (${CHAT_APPS[r.home].name})` },
    ...r.apps.map((a) => ({ value: a, label: CHAT_APPS[a].name })),
  ];
}

const appName = (a: string) => (a in CHAT_APPS ? CHAT_APPS[a as ChatAppId].name : a);

/** "Reviews from someone else that came in on Slack" */
function when(m: Match): string {
  const what = m.work?.length ? m.work.map((w) => WORKS[w]).join(' or ') : 'anything';
  const parts = [what.charAt(0).toUpperCase() + what.slice(1)];
  if (m.by) parts.push(`from ${FROM[m.by]}`);
  if (m.came_in_on) parts.push(`that came in on ${appName(m.came_in_on)}`);
  if (m.project) parts.push(`in ${m.project.replace(/^\/workspace\//, '')}`);
  if (m.words?.length) parts.push(`mentioning ${m.words.map((w) => `"${w}"`).join(' or ')}`);
  return parts.join(' ');
}

function then(a: RuleAction, channelName: (id: string) => string): string {
  if (a.do === 'notify') return `notices go to ${appName(a.to)}`;
  if (a.do === 'instructions') return `run with extra instructions: "${a.text.length > 60 ? `${a.text.slice(0, 60)}…` : a.text}"`;
  if (a.do === 'post') return `its result is offered to ${channelName(a.channel)}, for your preview`;
  return 'every post waits for your approval';
}

/** A rule read as one sentence: "Reviews that came in on Slack: notices go to Telegram". channelName: how a post
 * rule's channel id reads ('#general'). */
export const sentence = (r: Pick<Rule, 'match' | 'action'>, channelName: (id: string) => string = (id) => id) =>
  `${when(r.match)}: ${then(r.action, channelName)}`;
