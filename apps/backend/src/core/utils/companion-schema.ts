// What a companion's settings and features are, as data: the hub-editable settings (grouped by the question a person
// comes to settings with), the choices of its modes, and the features each chat app's transport makes possible.
import {
  PLACE_DMS,
  VACATION_HOURS_FROM,
  VACATION_HOURS_TO,
  VACATION_MATTERS,
  VACATION_NOTE,
  VACATION_ON,
  VACATION_PER_DAY,
  VACATION_PLACES,
  VACATION_REPEAT_DAYS,
  VACATION_TEAM,
  VACATION_TZ,
  VACATION_UNTIL,
  VACATION_WEEKENDS,
} from '@agentlab/core/vacation-rules';
import type { Choice, Field } from '@agentlab/platform/companion';
import { z } from 'zod';

export const Attached = z.array(z.strictObject({ channel: z.string(), app: z.string(), bare: z.boolean() }));
export type Attached = z.infer<typeof Attached>[number];

// A channel's key, by which the companion keeps everything about it (owners, features, notices, ids' routing): its app
// for a channel whose ids are bare (what the companion stored keys it so), else the channel's id.
export function keyFor(c: Attached): string {
  return c.bare ? c.app : c.channel;
}

// Team and dry-run modes, and errands, read the owner's own conversations: only Slack's user token can.
export function allModes(ownerModes: boolean): Choice[] {
  return [
    {
      value: 'tag',
      label: 'Restricted',
      help: `Only when someone tags it.${ownerModes ? " A tag on someone's message runs it as an errand for them." : ''}`,
    },
    {
      value: 'team',
      label: 'Team',
      help: 'Also picks up small errands people send you; replies still wait for your Send.',
    },
    {
      value: 'owner',
      label: 'Dry run',
      help: 'Practice: you play the colleague, and nothing is ever sent to anyone else.',
    },
  ];
}

const REVIEW_CHOICES: Choice[] = [
  { value: 'team', label: 'Everyone on the team', help: 'Not guests or other workspaces.' },
  { value: 'access', label: 'People who can give it work' },
  { value: 'off', label: 'Only you' },
];

// Vacation mode: the companion answers for its person while they are away, in the places they choose, as itself.
function vacationFields(name: string): Field[] {
  return [
    {
      key: VACATION_ON,
      label: 'Vacation mode',
      type: 'bool',
      default: false,
      help: `While you are away, ${name} answers people who write to you in the places you choose, in its own name, and tells you what it said. A quick check reads each reply first, and it goes straight out, with a summary to you in your direct messages. Only a sensitive matter (a commitment, money, a contract, HR, legal, security, something personal) comes to you to approve, in Slack and in Needs you, and the sender is told you are away meanwhile.`,
      group: 'vacation',
    },
    {
      key: VACATION_UNTIL,
      label: 'Back on',
      type: 'text',
      default: '',
      help: 'It turns itself off at the end of this day. Empty: it stays on until you turn it off.',
      group: 'vacation',
    },
    {
      key: VACATION_NOTE,
      label: 'Note for the people who write',
      type: 'text',
      default: '',
      help: `${name} uses it in its replies: when you are back, who to ask for urgent things.`,
      group: 'vacation',
    },
    {
      key: VACATION_PLACES,
      label: 'Where it answers',
      type: 'places',
      default: [PLACE_DMS],
      help: `Direct messages, and the channels you pick (${name} has to be in each). Nothing outside them is answered.`,
      group: 'vacation',
    },
    ...vacationTeamFields(name),
  ];
}

const hours = (from: number, to: number): Choice[] =>
  Array.from({ length: to - from + 1 }, (_, i) => ({
    value: String(from + i),
    label: `${String(from + i).padStart(2, '0')}:00`,
  }));

// The team the companion keeps moving while the person is away: who, what matters, and how often it may nudge them.
function vacationTeamFields(name: string): Field[] {
  return [
    {
      key: VACATION_TEAM,
      label: 'Your team',
      type: 'people',
      default: [],
      help: `${name} watches their Linear issues and GitHub pull requests while you are away, and reminds them of what matters.`,
      group: 'vacation',
    },
    {
      key: VACATION_MATTERS,
      label: 'What matters while you are away',
      type: 'text',
      default: '',
      help: `${name} reminds the team only of what this covers (and of anything clearly urgent: a broken main, a blocker).`,
      group: 'vacation',
    },
    {
      key: VACATION_PER_DAY,
      label: 'Nudges a day, per person',
      type: 'choice',
      options: [1, 2, 3].map((n) => ({ value: String(n), label: String(n) })),
      default: '1',
      help: 'Everything for one person is sent as one batched message.',
      group: 'vacation',
    },
    {
      key: VACATION_HOURS_FROM,
      label: 'Working day starts',
      type: 'choice',
      options: hours(0, 23),
      default: '9',
      help: 'Nudges go only inside these hours.',
      group: 'vacation',
    },
    {
      key: VACATION_HOURS_TO,
      label: 'Working day ends',
      type: 'choice',
      options: hours(1, 24),
      default: '18',
      help: '',
      group: 'vacation',
    },
    {
      key: VACATION_TZ,
      label: 'Timezone',
      type: 'text',
      default: '',
      help: 'The working hours are in this timezone (for example Europe/Berlin).',
      group: 'vacation',
    },
    {
      key: VACATION_WEEKENDS,
      label: 'Nudge on weekends',
      type: 'bool',
      default: false,
      help: 'Off: Saturday and Sunday stay quiet.',
      group: 'vacation',
    },
    {
      key: VACATION_REPEAT_DAYS,
      label: 'Do not repeat a reminder for',
      type: 'choice',
      options: [1, 2, 3, 5, 7].map((n) => ({ value: String(n), label: n === 1 ? '1 day' : `${n} days` })),
      default: '3',
      help: 'The same reminder to the same person waits this long before it is sent again.',
      group: 'vacation',
    },
  ];
}

// Grouped by the question a person comes to settings with (the hub shows one group at a time); help is one line.
export function settingsSchema(name: string, ownerModes: boolean): Field[] {
  const modes = ownerModes ? allModes(ownerModes) : allModes(ownerModes).slice(0, 1);
  return [
    {
      key: 'mode',
      label: 'When it takes work',
      type: 'choice',
      options: modes,
      help: '',
      default: 'tag',
      group: 'who',
    },
    {
      key: 'access',
      label: 'People who can give it work',
      type: 'people',
      when: { mode: ['tag', 'team'] },
      default: [],
      help: `Besides you, they can tag or DM @${name}. Anything sensitive they ask for waits for your OK.`,
      group: 'who',
    },
    {
      key: 'requests_channel',
      label: 'Requests channel',
      type: 'text',
      source: 'channels',
      default: '',
      when: { mode: ['tag', 'team'] },
      help: `Anyone can tag @${name} there (invite it first); you approve each ask, and it answers in the thread.`,
      group: 'who',
    },
    {
      key: 'reviews',
      label: 'Reviews for others',
      type: 'bool',
      default: true,
      help: `Off: ${name} turns down review requests from other people and answers that reviews are turned off. You can still start reviews yourself, and reviews already running finish.`,
      group: 'reviews',
    },
    {
      key: 'review_requests',
      label: 'Who can ask for reviews',
      type: 'choice',
      options: REVIEW_CHOICES.filter((o) => ownerModes || o.value !== 'team'),
      when: { mode: ['tag', 'team'] },
      default: ownerModes ? 'team' : 'access',
      help: 'They send it a pull request link; the review joins your batch and they get the result.',
      group: 'reviews',
    },
    {
      key: 'review_slots',
      label: 'Reviews at a time',
      type: 'choice',
      options: [1, 2, 3, 4, 5, 6].map((n) => ({ value: String(n), label: String(n) })),
      default: '4',
      help: 'More finishes a batch sooner and uses more memory.',
      group: 'reviews',
    },
    {
      key: 'github_user',
      label: 'Your GitHub username',
      type: 'text',
      source: 'github_people',
      default: '',
      help: 'Your own pull requests are listed first.',
      group: 'reviews',
    },
    {
      key: 'github_people',
      label: 'GitHub people',
      type: 'links',
      default: [],
      help: 'Pair someone with their GitHub name and they get their review results.',
      group: 'reviews',
    },
    {
      key: 'qa_evidence_repo',
      label: 'QA screenshots repository',
      type: 'text',
      default: '',
      source: 'github_repos',
      help: 'A private repository for QA screenshots, never the reviewed one; pruned after 60 days.',
      group: 'reviews',
    },
    {
      key: 'publish_channel',
      label: 'Product updates channel',
      type: 'text',
      source: 'channels',
      default: '',
      help: 'Where approved product-update drafts are posted.',
      group: 'posts',
    },
    // Vacation mode reads the owner's own conversations (Slack's user token), so only an app with a workspace has it.
    ...(ownerModes ? vacationFields(name) : []),
    {
      key: 'org',
      label: 'Where you work',
      type: 'text',
      default: 'the company',
      help: 'Tells the agent who counts as a colleague and what is outside.',
      group: 'advanced',
    },
    {
      key: 'default_project',
      label: 'Default project',
      type: 'text',
      default: '/workspace',
      help: "The folder in the agent's /workspace for tasks that name no project.",
      group: 'advanced',
    },
    {
      key: 'auto_retry',
      label: 'Retry when the model is busy',
      type: 'bool',
      default: true,
      help: 'Says "continue" after 30 s, 90 s and 3 min when a run fails on capacity or rate limits.',
      group: 'advanced',
    },
  ];
}

// Each channel's features, by the transport capability that makes them possible.
export type Capability =
  | 'ACTS_AS_OWNER'
  | 'TOPICS'
  | 'GROUP_TOPICS'
  | 'TRIGGER'
  | 'NATIVE'
  | 'GROUP_DIRECT'
  | 'TEAM_GROUPS'
  | 'GROUP_ACCESS'
  | 'GUEST_FILES'
  | 'AUTO_SETTLE'
  | 'ROUTE_BY_NAME';

export function featureTable(name: string, id: string): Readonly<Record<Capability, Field>> {
  return {
    ACTS_AS_OWNER: {
      key: 'errands',
      label: 'Errands from your own conversations',
      help: `${name} notices what people ask you directly and offers to handle it as you.`,
      type: 'bool',
      default: true,
    },
    TOPICS: {
      key: 'topics',
      label: 'Topics as task threads',
      help: 'Each task gets a topic of its own in your private chat.',
      type: 'bool',
      default: true,
    },
    GROUP_TOPICS: {
      key: 'group_topics',
      label: 'Topics in groups as task threads',
      help: "In a group with topics, each topic is a task: an ask in General opens a new topic, and '@bot done' closes it. The bot needs the right to manage topics.",
      type: 'bool',
      default: false,
    },
    NATIVE: {
      key: 'native',
      label: 'Answer groups like a member',
      help: `In groups, ${name} answers just the question, in a teammate's tone, with no footers or helper lines, and @mentions the people its answer names.`,
      type: 'bool',
      default: false,
    },
    GROUP_DIRECT: {
      key: 'group_direct',
      label: 'Answer colleagues in the group',
      help: `A colleague's ask in a group is answered right there instead of becoming a case in your private chat; only approvals reach you. Only the group's admins can give it work there; anyone else gets a polite no.`,
      type: 'bool',
      default: false,
    },
    TEAM_GROUPS: {
      key: 'team_groups',
      label: 'Team groups',
      help: 'Chat IDs of groups, comma-separated, where everyone counts as an admin, so anyone there can give it work.',
      type: 'text',
      default: '',
    },
    GROUP_ACCESS: {
      key: 'group_access',
      label: 'Everyone in your groups has access',
      help: `Anyone who writes in a group you added ${name} to can give it work there while this is on. Nobody is added to your access list.`,
      type: 'bool',
      default: false,
    },
    GUEST_FILES: {
      key: 'guest_files_chat',
      label: 'Storage chat for guest reply files',
      help: `A reply to a guest mention can't upload files, so ${name} posts each file silently to this chat (the ID of a private group or channel it can post in), keeps Telegram's file ID and deletes the post. Leave it empty and the reply names its files instead.`,
      type: 'text',
      default: '',
    },
    AUTO_SETTLE: {
      key: 'auto_settle',
      label: 'Settle each task chat when its turn ends',
      help: "At the end of every turn, the agent settles that task's T3 chat itself (its own t3_thread_organize).",
      type: 'bool',
      default: false,
    },
    ROUTE_BY_NAME: {
      key: 'route_by_name',
      label: 'Pick a project only when it is named',
      help: `On: a new chat opens in a project other than the default only when the ask names that project. Off: ${name} may also pick one from what the thread and the ask are about. A channel's name never picks it.`,
      type: 'bool',
      default: false,
    },
    TRIGGER: {
      key: 'trigger',
      label: 'Word that calls it',
      help: `In any chat, a message of yours that starts with this word calls ${name} there. A slash, then 1 to 30 letters.`,
      type: 'text',
      default: `/${id}`,
    },
  };
}
