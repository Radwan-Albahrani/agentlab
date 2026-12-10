// Environment, secrets and paths (read once at start) and the hub-editable settings (re-read on every use).
import { join } from 'node:path';
import { secretsIn } from '@agentlab/platform/chat/secret';
import {
  CompanionStore,
  normalise,
  type Choice,
  type ConfigSnapshot,
  type Field,
  type GithubPair,
} from '@agentlab/platform/companion';
import type { ChannelSetting } from '@agentlab/core/channels';
import { adapter, isChatApp } from '@agentlab/core/chat-apps';
import { logger } from '@agentlab/platform/log';
import { Layer } from 'effect';
import { z } from 'zod';
import { chat } from '@/features/channels/index.ts';
import { bridgeClient, projects } from '@/features/chats/index.ts';
import { CompanionsSettingsRepository, CompanionsSettingsService } from '@/features/companions/index.ts';
import { GithubSecrets, GithubService } from '@/features/github/index.ts';
import { provide, serve, useService } from '@/core/companion-runtime.ts';

const env = process.env;

export const SECRETS = env['COMPANION_SECRETS'] ?? '/secrets';
export const SECRET = secretsIn(SECRETS);

export function secret(name: string): string {
  return SECRET.required(name);
}

// The secret, or '' when the file is missing.
export function optionalSecret(name: string): string {
  return SECRET.optional(name);
}

export const NAME = env['COMPANION_NAME'] || 'Companion';
export const ID = env['COMPANION_ID'] || NAME.toLowerCase();

// Its chat apps are channels on the person's channels service: the service, and the channels it is attached to there,
// its default channel first (agentctl renders both).
export const CHANNELS_URL = env['COMPANION_CHANNELS_URL'] ?? '';
export const CHANNELS_KEY = env['COMPANION_CHANNELS_KEY'] || '/channels/key';
export const CHANNELS_QUEUE_KEY = env['COMPANION_CHANNELS_QUEUE_KEY'] || '/channels/queue-key'; // its Valkey password
export const SPOOL = env['COMPANION_SPOOL'] || '/spool'; // its folder in the service's spool
const Attached = z.array(z.strictObject({ channel: z.string(), app: z.string(), bare: z.boolean() }));
export type Attached = z.infer<typeof Attached>[number];
export const CHANNELS: readonly Attached[] = Attached.parse(JSON.parse(env['COMPANION_CHANNELS'] || '[]'));

// A channel's key, by which the companion keeps everything about it (owners, features, notices, ids' routing): its app
// for a channel whose ids are bare (what the companion stored keys it so), else the channel's id.
export function keyFor(c: Attached): string {
  return c.bare ? c.app : c.channel;
}

// What the companion talks in, its home first (where what belongs to no conversation goes).
export const KEYS: readonly string[] = CHANNELS.map(keyFor);

export function appOfKey(key: string): string {
  return CHANNELS.find((c) => keyFor(c) === key)?.app ?? key;
}
// The owner's user id in each channel, as its transport hands ids out: the only person it works for, whichever app they
// write from. Keyed like KEYS; each channel says its owner (learnOwner).
export const OWNERS = new Map<string, string>();

// The owner in its first app; '' for WhatsApp until they link it.
export function owner(): string {
  return OWNERS.get(KEYS[0] ?? '') ?? '';
}

// The owner, whichever app they write from (each app's ids are its own, so they never collide).
export function isOwner(uid: string | null | undefined): boolean {
  return Boolean(uid) && [...OWNERS.values()].includes(uid ?? '');
}

export function ownerIn(app: string): string {
  return OWNERS.get(app) ?? '';
}

// The owner's id in an app where it is whoever linked their account to the companion (WhatsApp).
export function learnOwner(app: string, uid: string): void {
  if (uid) OWNERS.set(app, uid);
  else OWNERS.delete(app);
}

export const AGENT = env['COMPANION_AGENT'] || 'agent';
export const BRIDGE = env['COMPANION_BRIDGE'] || `http://agent-${AGENT}:8790`; // the agent's Accounts bridge
// The same folder twice: FILES as mounted here, AGENT_FILES as the agent sees it.
export const FILES = join(env['COMPANION_FILES'] || '/files', ID);
export const AGENT_FILES = `/workspace/.companion/${ID}`;
export const DATA = env['COMPANION_DATA'] || '/data';
// Seconds a Telegram guest query is held for the answer itself (Telegram does not say how long one stays answerable);
// past it a bare "…" answers it and the answer replaces that.
export const GUEST_HOLD = Number(env['COMPANION_GUEST_HOLD'] || 8);
export const API_PORT = Number(env['COMPANION_PORT'] || 8792); // the hub's calls (contracts/companion.ts)

// Seconds.
export const POLL = 1.5; // a review's wait for its chat to settle looks this often
export const IDLE = 3; // the pass runs on a change in a followed chat, or after this long without one
export const BEAT = 5; // the hub's heartbeat (what the container's healthcheck reads) is written this often
export const SLOW_POLL = 3;
export const SETTLE = 60; // an orchestrator's wait for more workers before its turn counts as finished
export const RESUME_GRACE = 5 * 60; // T3 resumes runs a restart interrupted; this long it gets
export const AGENT_DOWN_LIMIT = 30 * 60; // while the agent is unreachable nothing is concluded, for at most this long
export const AGENT_RESTART_S = 5 * 60; // an agent gone this long is an outage, not a restart (a reload or a recreate)
export const STATUS_EVERY = 8; // minimum between live edits of a thinking line
export const REQ_SETTLE = 20; // wait for a burst of messages to the owner to finish
export { DM_LINES, RECENT, RECENT_DM } from '@agentlab/platform/chat'; // a new message's context
export const HISTORY_DAYS = 3;

// Team and dry-run modes, and errands, read the owner's own conversations: only Slack's user token can.
export const OWNER_MODES = KEYS.map(appOfKey).some((app) => isChatApp(app) && adapter(app).workspace);
export const ALL_MODES: Choice[] = [
  {
    value: 'tag',
    label: 'Restricted',
    help: `Only when someone tags it.${OWNER_MODES ? " A tag on someone's message runs it as an errand for them." : ''}`,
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
const MODES = OWNER_MODES ? ALL_MODES : ALL_MODES.slice(0, 1);
const REVIEW_CHOICES: Choice[] = [
  { value: 'team', label: 'Everyone on the team', help: 'Not guests or other workspaces.' },
  { value: 'access', label: 'People who can give it work' },
  { value: 'off', label: 'Only you' },
];

// Grouped by the question a person comes to settings with (the hub shows one group at a time); help is one line.
export const SCHEMA: Field[] = [
  { key: 'mode', label: 'When it takes work', type: 'choice', options: MODES, help: '', default: 'tag', group: 'who' },
  {
    key: 'access',
    label: 'People who can give it work',
    type: 'people',
    when: { mode: ['tag', 'team'] },
    default: [],
    help: `Besides you, they can tag or DM @${NAME}. Anything sensitive they ask for waits for your OK.`,
    group: 'who',
  },
  {
    key: 'requests_channel',
    label: 'Requests channel',
    type: 'text',
    source: 'channels',
    default: '',
    when: { mode: ['tag', 'team'] },
    help: `Anyone can tag @${NAME} there (invite it first); you approve each ask, and it answers in the thread.`,
    group: 'who',
  },
  {
    key: 'reviews',
    label: 'Reviews for others',
    type: 'bool',
    default: true,
    help: `Off: ${NAME} turns down review requests from other people and answers that reviews are turned off. You can still start reviews yourself, and reviews already running finish.`,
    group: 'reviews',
  },
  {
    key: 'review_requests',
    label: 'Who can ask for reviews',
    type: 'choice',
    options: REVIEW_CHOICES.filter((o) => OWNER_MODES || o.value !== 'team'),
    when: { mode: ['tag', 'team'] },
    default: OWNER_MODES ? 'team' : 'access',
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

export const COMP = new CompanionStore({ name: ID, agent: AGENT, dir: DATA, schema: SCHEMA });
const github = { appId: () => optionalSecret('github-app-id.txt'), appKey: () => optionalSecret('github-app-key.pem') };
provide({ db: COMP.db, dir: DATA, files: FILES, schema: SCHEMA, github });
serve((opts) =>
  CompanionsSettingsService.layer({ dir: opts.dir, schema: opts.schema }).pipe(
    Layer.provide(CompanionsSettingsRepository.layer),
  ),
);
serve((opts) => GithubService.layer.pipe(Layer.provide(Layer.succeed(GithubSecrets, opts.github))));
export const log = logger(`companion-${ID}`);
bridgeClient.configure({ base: BRIDGE, id: ID, key: () => secret('agent-key.txt'), log, restartS: AGENT_RESTART_S });
projects.configure({ name: NAME, defaultProject: () => defaultProject() });

// A setting's value as the settings rule reads it (else its default).
export function setting(key: string): unknown {
  return useService(CompanionsSettingsService, (s) => s.value(key));
}

// The companion's own change of its settings (the owner's /allow in a chat, a group's new id).
export function setSettings(values: Record<string, unknown>): void {
  useService(CompanionsSettingsService, (s) => s.set(values, 'companion'));
}

function text(key: string): string {
  const v = setting(key);
  return typeof v === 'string' ? v.trim() : '';
}

export function mode(): string {
  return String(setting('mode'));
}

export function config(): ConfigSnapshot {
  return COMP.config();
}

// What the owner set on this companion's attachments, as the channels service keeps it: asked at start, then told
// whenever it changes.
let settings: readonly ChannelSetting[] = [];

export function useSettings(list: readonly ChannelSetting[]): void {
  settings = list;
}

export function useSetting(channel: string, home: boolean, paused: boolean): void {
  settings = settings.map((s) => (s.channel === channel ? { ...s, home, paused } : s));
}

// The key of the channel the owner made home ('' when none is set: chat.home() then takes its first channel).
export function home(): string {
  const made = settings.find((s) => s.home);
  const channel = CHANNELS.find((c) => c.channel === made?.channel);
  return channel ? keyFor(channel) : '';
}

// The keys of the channels the owner turned off (chat reads them as channels plug in, and when told of a change).
export function paused(): string[] {
  return CHANNELS.filter((c) => settings.some((s) => s.channel === c.channel && s.paused)).map(keyFor);
}

export function noticePrefs(): Record<string, string> {
  return COMP.config().notices;
}

export function rules(): Record<string, unknown>[] {
  return COMP.config().rules;
}

// Each channel's features, by the transport capability that makes them possible.
type Capability =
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
export const FEATURES: Readonly<Record<Capability, Field>> = {
  ACTS_AS_OWNER: {
    key: 'errands',
    label: 'Errands from your own conversations',
    help: `${NAME} notices what people ask you directly and offers to handle it as you.`,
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
    help: `In groups, ${NAME} answers just the question, in a teammate's tone, with no footers or helper lines, and @mentions the people its answer names.`,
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
    help: `Anyone who writes in a group you added ${NAME} to can give it work there while this is on. Nobody is added to your access list.`,
    type: 'bool',
    default: false,
  },
  GUEST_FILES: {
    key: 'guest_files_chat',
    label: 'Storage chat for guest reply files',
    help: `A reply to a guest mention can't upload files, so ${NAME} posts each file silently to this chat (the ID of a private group or channel it can post in), keeps Telegram's file ID and deletes the post. Leave it empty and the reply names its files instead.`,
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
    help: `On: a new chat opens in a project other than the default only when the ask names that project. Off: ${NAME} may also pick one from what the thread and the ask are about. A channel's name never picks it.`,
    type: 'bool',
    default: false,
  },
  TRIGGER: {
    key: 'trigger',
    label: 'Word that calls it',
    help: `In any chat, a message of yours that starts with this word calls ${NAME} there. A slash, then 1 to 30 letters.`,
    type: 'text',
    default: `/${ID}`,
  },
};

// A feature's value on one app's channel: the owner's, checked with its Field, else its default.
export function feature(app: string, key: string): unknown {
  const field = Object.values(FEATURES).find((f) => f.key === key);
  if (!field) throw new Error(`no feature ${key}`);
  const stored = COMP.config().features[app] ?? {};
  return normalise(field, key in stored ? stored[key] : field.default)[0];
}

export function instructions(scope: string): string {
  return (COMP.config().instructions[scope] ?? '').trim();
}

// Dry-run mode (stored as 'owner'): the owner plays the colleague and nothing goes to anyone else.
export function dryRun(): boolean {
  return mode() === 'owner';
}

export function accessList(): string[] {
  const v = setting('access');
  return Array.isArray(v) ? v.map(String) : [];
}

// The owner, or someone they gave access to (not in dry run).
export function hasAccess(user: string | null | undefined): boolean {
  return isOwner(user) || (!dryRun() && Boolean(user) && accessList().includes(user ?? ''));
}

// The owner gave `user` access (on) or took it back from a chat app; false when it already was so.
export function giveAccess(user: string, on: boolean): boolean {
  const people = accessList();
  if (people.includes(user) === on) return false;
  setSettings({ access: on ? [...people, user] : people.filter((p) => p !== user) });
  return true;
}

export function autoRetry(): boolean {
  return setting('auto_retry') === true;
}

export function org(): string {
  return text('org') || 'the company';
}

export function defaultProject(): string {
  return text('default_project') || '/workspace';
}

// Rewrite the channel settings that hold `old` to `next` (a Telegram group that became a supergroup got a new id).
export function replaceChannel(old: string, next: string): string[] {
  const keys = SCHEMA.filter((f) => f.source === 'channels' && setting(f.key) === old).map((f) => f.key);
  setSettings(Object.fromEntries(keys.map((k) => [k, next])));
  return keys;
}

export function requestsChannel(): string {
  return text('requests_channel');
}

export function publishChannel(): string {
  return text('publish_channel');
}

export function evidenceRepo(): string {
  return text('qa_evidence_repo');
}

// The Reviews switch (hub setting, applies live): off, a review someone else asks for is turned down; the owner's own run.
export function reviewsOn(): boolean {
  return setting('reviews') !== false;
}

// How many reviews run at once (hub setting, applies live: the reviews queue's global concurrency).
export function reviewSlots(): number {
  const n = Math.trunc(Number(setting('review_slots')));
  return Number.isNaN(n) ? 4 : Math.max(1, n);
}

export function githubUser(): string {
  return text('github_user');
}

export function reviewRequests(): string {
  return String(setting('review_requests'));
}

// The chat app user id linked to this GitHub login (case-insensitive), or ''.
export function slackForGithub(login: string | null | undefined): string {
  const want = (login ?? '').toLowerCase();
  const pairs = setting('github_people') as GithubPair[];
  return (want && pairs.find((p) => p.github.toLowerCase() === want)?.slack) || '';
}

// Prompt text describing the owner's work tools, from the optional secret work-tools.md.
export function workTools(): string {
  return optionalSecret('work-tools.md');
}

// The companion lives in its chat apps (channels' chat) on what is set above; each function is called through its binding.
chat.configure({
  ID,
  NAME,
  log,
  SECRET,
  FILES,
  AGENT_FILES,
  COMP,
  GUEST_HOLD,
  CHANNELS,
  CHANNELS_URL,
  CHANNELS_KEY,
  CHANNELS_QUEUE_KEY,
  SPOOL,
  KEYS,
  FEATURES,
  keyFor: (c) => keyFor(c),
  appOfKey: (key) => appOfKey(key),
  ownerIn: (app) => ownerIn(app),
  learnOwner: (app, uid) => {
    learnOwner(app, uid);
  },
  home: () => home(),
  paused: () => paused(),
  useSettings: (list) => {
    useSettings(list);
  },
  useSetting: (channel, isHome, isPaused) => {
    useSetting(channel, isHome, isPaused);
  },
  feature: (app, key) => feature(app, key),
  dryRun: () => dryRun(),
  accessList: () => accessList(),
  hasAccess: (user) => hasAccess(user),
  giveAccess: (user, on) => giveAccess(user, on),
  replaceChannel: (old, next) => replaceChannel(old, next),
});
