// A companion as the hub shows and sets it (hub/tests/test_hub.py's companion tests in Screens, and CompanionDb): its
// chat apps and their states, home and paused apps, notices, rules, instructions, features, settings, cases and tasks.
import {
  CHANNEL_STATES,
  DECISION_KINDS,
  DECISION_STATES,
  FILE_STATES,
  ITEM_KINDS,
  ITEM_STATES,
  PHASES,
  policy,
  ROUTE_BY,
} from '@agentlab/companion-store';
import { beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as actions from '../src/actions.ts';
import { apps } from '../src/cluster.ts';
import { addBusyTasks, olderCompanionDb, rowsOf } from '../src/db/testing.ts';
import { TASK_KINDS, TASK_OUTCOMES, TASKS_SHOWN } from '../src/db/companion.ts';
import { agent, agents, overview } from '../src/screens/home.ts';
import {
  companionCases,
  companionPage,
  companionRouting,
  companionRoutingTry,
  companionSecrets,
  companionTask,
  faces,
  LEDGER_SHOWN,
  OUTCOMES,
} from '../src/screens/companion.ts';
import { checked, type Companion } from '../src/store/companions.ts';
import { cluster, COMPANION, iso, NOW, OMAR, PYTHON } from './fixtures.ts';
import { editCluster, get, proved, refusal, testHub, viewAs, type TestHub } from './harness.ts';

type Json = Record<string, unknown>;
const ADMIN = proved('admin@example.com');
const REPO = join(import.meta.dir, '..', '..', '..');
const SETTINGS_TABLE = JSON.parse(readFileSync(join(PYTHON, 'settings_table.json'), 'utf8')) as {
  fields: { key: string }[];
  rows: { key: string; value: unknown; hub: unknown }[];
  file: { values: Record<string, unknown>; text: string };
};

// the companion page's key paths (a list's items under '[]'), as the web app's types read them
const CONVERSATION = ['app', 'at', 'avatar', 'files', 'kind', 'link', 'side', 'state', 'text', 'ts', 'where', 'who'];
const ITEM = ['action', 'at', 'details', 'history', 'kind', 'label', 'note', 'private', 'seq', 'state', 'text', 'to'];
const TASK = [
  'approvedBy',
  'caseLink',
  'clearing',
  'conversation',
  'copied',
  'endedAt',
  'id',
  'items',
  'kind',
  'outcome',
  'party',
  'phase',
  'poll',
  'requester',
  'resumesAt',
  'route',
  'route.by',
  'route.project',
  'route.why',
  'slack',
  'source',
  'startedAt',
  'startedBy',
  'status',
  'summary',
  't3',
  'thread',
  'title',
  'via',
  'waiting',
  'where',
];
const POLL = [
  'channel',
  'closed',
  'closes',
  'id',
  'link',
  'multiple',
  'open',
  'options',
  'options.[].label',
  'options.[].voters',
  'options.[].voters.[].avatar',
  'options.[].voters.[].name',
  'options.[].votes',
  'question',
  'task',
];
const FINDING = ['body', 'excerpt', 'lane', 'line', 'link', 'path', 'severity', 'start_line', 'title'];
const REVIEW = [
  'at',
  'counts',
  'counts.blocking',
  'counts.findings',
  'counts.open',
  'counts.open_blocking',
  'counts.qa',
  'detail',
  'detail.findings',
  ...FINDING.map((k) => `detail.findings.[].${k}`),
  'detail.qa',
  'detail.qa.text',
  'detail.qa.url',
  'detail.qa.verdict',
  'detail.review_url',
  'head',
  'outcome',
  'run',
  'run.done',
  'run.n',
  'run.of',
  'slack',
  'status',
  't3',
  'task',
];
const PULL = [
  'additions',
  'author',
  'avatar',
  'ci',
  'created',
  'deletions',
  'draft',
  'head',
  'id',
  'labels',
  'labels.[].color',
  'labels.[].name',
  'number',
  'outcome',
  'repo',
  'review',
  ...REVIEW.map((k) => `review.${k}`),
  'title',
  'updated',
  'url',
];
const GITHUB = ['github', ...['accounts', 'at', 'bot', 'error', 'ready', 'repos'].map((k) => `github.${k}`)];
const PAGE_SHAPE: Record<string, string[]> = {
  tasks: [
    ...TASK.map((k) => `[].${k}`),
    ...CONVERSATION.map((k) => `[].conversation.[].${k}`),
    ...ITEM.map((k) => `[].items.[].${k}`),
  ].sort(),
  polls: POLL.map((k) => `[].${k}`),
  pulls: [...GITHUB, 'items', ...PULL.map((k) => `items.[].${k}`), 'me'].sort(),
  decisions: ['at', 'body', 'change', 'id', 'kind', 'no', 'result', 'state', 'task', 'title', 'who', 'yes'].map(
    (k) => `[].${k}`,
  ),
  health: ['agentUp', 'channels', 'connected', 'down', 'people', 'workspace'],
};

let t: TestHub;
beforeEach(() => {
  t = testHub();
});

const local = (): ReturnType<typeof viewAs> => viewAs(t);
const page = (name: string, email = ''): Json => companionPage(viewAs(t, email), name);
const act = (name: string, what: string, b: Json): Promise<string> =>
  actions.companion(t.hub, local().ctx, name, what, b);
const folder = (name: string): string => t.hub.companions.folder(name);

// cluster.json with the Slack companion scout and the Telegram companion helper on one agent, admin; `more` gives
// some of them other apps.
function bothOnAdmin(more: Record<string, string[]> = {}): void {
  const example = new Map(cluster().companions.map((c) => [c.name, c.apps]));
  editCluster(t, (conf) => {
    conf['companions'] = (conf['companions'] as Json[]).map((c) => ({
      ...c,
      agent: 'admin',
      apps: more[String(c['name'])] ?? example.get(String(c['name'])),
    }));
  });
}

describe('chat apps', () => {
  test("the chat apps come from the config, and each one's link from the heartbeat", async () => {
    expect([page('scout')['app'], page('helper')['app']]).toEqual(['slack', 'telegram']);
    const tile = ((await overview(local())) as { tiles: { companions: Json } }).tiles.companions;
    expect(tile['apps']).toEqual(['Slack', 'Telegram']);
    expect(tile['appIds']).toEqual(['slack', 'telegram']); // their icons
    expect(page('helper')['apps']).toEqual([
      {
        id: 'telegram',
        name: 'Telegram',
        connected: true,
        state: 'needs_setup', // its token is missing, so it is not configured
        detail: 'missing telegram-bot-token.txt',
        since: null,
        link: '',
        home: true,
        paused: false,
        features: [], // its bot hasn't said what Telegram can do there yet
      },
    ]);
    expect(await act('helper', 'ask', { text: 'hi' })).toContain('your Telegram chat with it');
    expect(await act('scout', 'ask', { text: 'hi' })).toContain('your Slack DM');
  });

  test('one companion on two apps shows each, and its secrets', async () => {
    bothOnAdmin({ scout: ['slack', 'telegram'] });
    expect(apps(t.hub.cluster(), 'scout')).toEqual(['slack', 'telegram']);
    const [slack, telegram] = page('scout')['apps'] as Json[];
    expect([slack?.['id'], slack?.['state'], slack?.['link']]).toEqual(['slack', 'live', 'https://example.slack.com/']);
    // just added: the bot hasn't said yet, and its secrets aren't there
    expect([telegram?.['connected'], telegram?.['state']]).toEqual([null, 'needs_setup']);
    const groups = Object.fromEntries<unknown>(
      (companionSecrets(t.hub, 'scout') as { items: Json[] }).items.map((s) => [String(s['file']), s['group']]),
    );
    expect(groups).toEqual({
      'owner.txt': 'slack',
      'bot-token.txt': 'slack',
      'app-token.txt': 'slack',
      'user-token.txt': 'slack',
      'telegram-owner.txt': 'telegram',
      'telegram-bot-token.txt': 'telegram',
      'github-app-id.txt': 'github',
      'github-app-key.pem': 'github',
      'work-tools.md': 'notes',
    });
    // work from the hub for a Telegram group is followed in Telegram, whatever the home app
    const hb = join(folder('scout'), 'heartbeat.json');
    const beat = JSON.parse(readFileSync(hb, 'utf8')) as { channels: Json[] };
    beat.channels.push({ id: '-100777', name: 'Team', member: true, app: 'telegram' });
    beat.channels.push({ id: 'C_OLD', name: 'old', member: true }); // a heartbeat from before 'app'
    writeFileSync(hb, JSON.stringify(beat));
    expect(await act('scout', 'ask', { text: 'hi', channel: '-100777' })).toContain('your Telegram chat with it');
    expect(await act('scout', 'ask', { text: 'hi', channel: 'C1' })).toContain('your Slack DM');
    expect(await act('scout', 'ask', { text: 'hi', channel: 'C_OLD' })).toContain('your Slack DM');
  });

  test("a channel's state is the bot's row, else what the heartbeat, runner and secrets say", () => {
    const states = (beat: Json, runner: Json, rows: Json, name = 'scout'): [unknown, unknown][] =>
      t.hub.companions
        .appLinks(name, beat as never, runner as never, new Map(Object.entries(rows)) as never)
        .map((a) => [a.state, a.detail]);
    const fresh = { at: Date.now() / 1000, connected: true };
    const running = { state: 'running' };
    const row = { slack: { app: 'slack', state: 'pairing', detail: '', since: 5.0, link: '', features: [] } };
    const missing = t.hub.secrets.missingRequired.bind(t.hub.secrets);
    t.hub.secrets.missingRequired = () => [];
    expect(states(fresh, running, row)).toEqual([['pairing', '']]);
    // a bot older than the channels table: the heartbeat's connections, as before
    expect(states({ ...fresh, connections: { slack: true } }, running, {})).toEqual([['live', '']]);
    expect(states({ ...fresh, connections: { slack: false } }, running, {})).toEqual([['down', '']]);
    expect(states(fresh, running, {})).toEqual([['connecting', '']]); // it hasn't said yet
    // a stopped companion's last row is stale: down, with the runner's reason
    expect(states({ at: Date.now() / 1000 - 3600 }, { state: 'failed', error: 'boom' }, row)).toEqual([
      ['down', 'boom'],
    ]);
    t.hub.secrets.missingRequired = missing;
    expect(states(fresh, running, {}, 'helper')).toEqual([['needs_setup', 'missing telegram-bot-token.txt']]);
  });

  test('the home is the first app until the owner picks another', async () => {
    const db = join(folder('scout'), 'config.db');
    const homes = (): unknown[] => (page('scout')['apps'] as Json[]).filter((a) => a['home']).map((a) => a['id']);
    bothOnAdmin({ scout: ['slack', 'telegram'] });
    expect([homes(), existsSync(db)]).toEqual([['slack'], false]); // read without making config.db
    expect(await act('scout', 'home', { app: 'telegram' })).toContain('Telegram is home');
    expect(homes()).toEqual(['telegram']);
    for (const refused of ['whatsapp', '']) await refusal(act('scout', 'home', { app: refused }));
    expect(rowsOf(db, 'select app, home, by from channel_settings order by app')).toEqual([
      ['slack', 0, 'local'],
      ['telegram', 1, 'local'],
    ]);
    bothOnAdmin(); // telegram taken off: the first app is home again, as the bot reads it
    expect(t.hub.companions.config('scout').read(apps(t.hub.cluster(), 'scout'))).toEqual({
      home: 'slack',
      paused: [],
    });
  }, 20_000); // making config.db runs its migrations, which a loaded run can hold past 5 s

  test('pausing a channel writes config and restarts, and never takes the home or the last', async () => {
    const db = join(folder('scout'), 'config.db');
    bothOnAdmin({ scout: ['slack', 'telegram'] });
    expect(await refusal(act('scout', 'pause', { app: 'slack' }))).toContain('home');
    expect(await act('scout', 'pause', { app: 'telegram' })).toContain('Telegram is paused');
    expect(t.up.restarted).toEqual(['companion-scout']);
    const telegram = (page('scout')['apps'] as Json[])[1];
    expect([telegram?.['paused'], telegram?.['state']]).toEqual([true, 'paused']);
    expect(await refusal(act('scout', 'home', { app: 'telegram' }))).toContain('paused');
    expect(rowsOf(db, 'select app, home, paused from channel_settings order by app')).toEqual([
      ['slack', 1, 0],
      ['telegram', 0, 1],
    ]);
    expect(await act('scout', 'pause', { app: 'telegram', paused: false })).toContain('Telegram is on again');
    expect(t.hub.companions.config('scout').read(['slack', 'telegram']).paused).toEqual([]);
    // a home no longer among its apps: pausing the one app left is still refused
    bothOnAdmin({ scout: ['slack'] });
    await refusal(act('scout', 'pause', { app: 'slack' }));
  });

  test('Discord is added from the hub: connect, then its secrets by the registry rules, then it is to set up', async () => {
    bothOnAdmin();
    expect(await act('helper', 'connect', { app: 'discord' })).toContain('Adding Discord to Helper');
    expect(t.up.manageAsked.at(-1)?.job).toEqual({ op: 'companion.connect', companion: 'helper', app: 'discord' });
    // agentctl has added it: the card is waiting for its two secrets
    bothOnAdmin({ helper: ['telegram', 'discord'] });
    expect(await refusal(act('helper', 'connect', { app: 'discord' }))).toContain('on Discord already');
    const discord = (page('helper')['apps'] as Json[])[1];
    expect([discord?.['id'], discord?.['name'], discord?.['state']]).toEqual(['discord', 'Discord', 'needs_setup']);
    const items = new Map((companionSecrets(t.hub, 'helper') as { items: Json[] }).items.map((s) => [s['file'], s]));
    expect(items.get('discord-owner.txt')?.['label']).toBe('Helper · You (Discord user ID)');
    expect(items.get('discord-bot-token.txt')?.['group']).toBe('discord');
    // the owner is a raw snowflake (15–21 digits), the token is never empty
    for (const bad of ['', '12345', 'discord:1093456789012345678', '@ali', '1'.repeat(22)])
      expect(await refusal(act('helper', 'secret', { file: 'discord-owner.txt', value: bad }))).toContain(
        'Discord user ID',
      );
    expect(await refusal(act('helper', 'secret', { file: 'discord-bot-token.txt', value: '  ' }))).toContain('token');
    expect(await act('helper', 'secret', { file: 'discord-owner.txt', value: '1093456789012345678' })).toContain(
      'Saved',
    );
    expect(await act('helper', 'secret', { file: 'discord-bot-token.txt', value: 'MTA5.example.token' })).toContain(
      'Saved',
    );
    expect(t.hub.secrets.value('companions/helper/discord-owner.txt')).toBe('1093456789012345678');
    // Telegram's owner keeps its own rule
    expect(await refusal(act('helper', 'secret', { file: 'telegram-owner.txt', value: 'U_ALI' }))).toContain(
      'Telegram user ID',
    );
  });

  test('each kind of notice goes where the owner sends it', async () => {
    const db = join(folder('scout'), 'config.db');
    bothOnAdmin({ scout: ['slack', 'telegram'] });
    const routing = companionRouting(local(), 'scout') as {
      notices: Record<string, string>;
      apps: unknown;
      home: unknown;
    };
    expect(new Set(Object.values(routing.notices))).toEqual(new Set(['origin'])); // nothing set: where it started
    expect([routing.apps, routing.home, existsSync(db)]).toEqual([['slack', 'telegram'], 'slack', false]);
    expect(await act('scout', 'notice', { kind: 'approval', dest: 'telegram' })).toContain(
      'approval notices go to Telegram',
    );
    await act('scout', 'notice', { kind: 'review', dest: 'home' });
    for (const bad of [{ kind: 'digest', dest: 'home' }, { kind: 'question', dest: 'whatsapp' }, {}]) {
      await refusal(act('scout', 'notice', bad));
    }
    const notices = (companionRouting(local(), 'scout') as { notices: Record<string, string> }).notices;
    expect([notices['approval'], notices['review'], notices['question']]).toEqual(['telegram', 'home', 'origin']);
    expect(rowsOf(db, 'select kind, dest, by from notice_prefs order by kind')).toEqual([
      ['approval', 'telegram', 'local'],
      ['review', 'home', 'local'],
    ]);
    bothOnAdmin(); // telegram taken off: its notices go where the work started again, as the bot reads them
    expect((companionRouting(local(), 'scout') as { notices: Record<string, string> }).notices['approval']).toBe(
      'origin',
    );
  });

  test('rules are saved, checked, ordered and dry-run as the bot decides', async () => {
    const reviews = { match: { work: ['review'], came_in_on: 'slack' }, action: { do: 'notify', to: 'telegram' } };
    bothOnAdmin({ scout: ['slack', 'telegram'] });
    expect(await act('scout', 'rule', { ...reviews, note: 'Reviews from Slack' })).toContain('Rule added');
    await act('scout', 'rule', { match: {}, action: { do: 'approval' } });
    for (const [bad, why] of [
      [{ match: { came_in_on: 'whatsapp' }, action: { do: 'approval' } }, 'does not run'],
      [{ match: {}, action: { do: 'shout' } }, 'then must be'],
      [{ match: {}, action: { do: 'post' } }, 'a post needs a channel'],
      [{ match: {}, action: { do: 'instructions', text: 'x'.repeat(4001) } }, 'longer than 4000'],
    ] as const) {
      expect(await refusal(act('scout', 'rule', bad))).toContain(why);
    }
    const rules = (): Json[] => (companionRouting(local(), 'scout') as { rules: Json[] }).rules;
    const [first = {}, second = {}] = rules();
    expect([first['note'], second['action'], second['position']]).toEqual([
      'Reviews from Slack',
      { do: 'approval' },
      1,
    ]);
    await act('scout', 'rule-move', { id: second['id'], up: true });
    expect(rules().map((r) => r['id'])).toEqual([second['id'], first['id']]);
    await act('scout', 'rule', { ...first, enabled: false }); // saved again, by its id
    expect(rules()[1]?.['enabled']).toBe(false);
    await act('scout', 'rule', { ...first, enabled: true });
    const live = (ids: string[]): void => {
      const real = t.hub.companions.companion.bind(t.hub.companions);
      t.hub.companions.companion = (name: string, detail?: boolean): Companion => ({
        ...real(name, detail),
        apps: ids.map((id) => ({ id, state: 'live' }) as Companion['apps'][number]),
      });
    };
    live(['slack', 'telegram']);
    const example = { kind: 'review', origin: 'slack', work: 'review' };
    let tried = companionRoutingTry(local(), 'scout', example);
    const where = { to: 'telegram', origin: false, why: 'rule "Reviews from Slack"' };
    expect(tried).toEqual({
      ...where,
      notices: Object.fromEntries(policy.KINDS.map((k) => [k, where])),
      first: { notify: first['id'], instructions: null, approval: second['id'], post: null },
    });
    tried = companionRoutingTry(local(), 'scout', { ...example, work: 'task' });
    expect([tried['to'], tried['origin'], tried['why']]).toEqual(['slack', true, 'kind review']);
    expect((tried['notices'] as Record<string, Json>)['question']?.['why']).toBe('kind question');
    // an unsaved rule: tried in place of its saved self, or after the others with no id yet
    tried = companionRoutingTry(local(), 'scout', { ...example, rule: { ...first, enabled: false } });
    expect([tried['to'], (tried['first'] as Json)['notify']]).toEqual(['slack', null]);
    const fresh = { match: { work: ['task'] }, action: { do: 'notify', to: 'telegram' } };
    tried = companionRoutingTry(local(), 'scout', { ...example, kind: 'failed', work: 'task', rule: fresh });
    expect([tried['to'], (tried['first'] as Json)['notify'], tried['why']]).toEqual(['telegram', '', 'rule 3']);
    expect(() =>
      companionRoutingTry(local(), 'scout', { kind: 'failed', rule: { match: {}, action: { do: 'post' } } }),
    ).toThrow('a post needs a channel');
    live(['slack']); // Telegram down
    expect(companionRoutingTry(local(), 'scout', example)['why']).toBe('fallback: telegram is not reachable');
    await act('scout', 'rule-delete', { id: second['id'] });
    const left = rules();
    expect(left.map((r) => [r['id'], r['position']])).toEqual([[first['id'], 0]]);
    bothOnAdmin(); // telegram taken off: the bot leaves the rule out, and the hub says why
    const routing = companionRouting(local(), 'scout') as { rules: Json[]; broken: Json[] };
    expect(routing.rules).toEqual([]);
    expect(String(routing.broken[0]?.['why'])).toContain('notices go home or to an app it runs');
  });

  test("instructions are the companion's and each app's", async () => {
    bothOnAdmin({ scout: ['slack', 'telegram'] });
    const config = t.hub.companions.config('scout');
    expect(config.instructions(['slack', 'telegram'])).toEqual({ companion: '', slack: '', telegram: '' });
    await act('scout', 'instructions', { scope: 'companion', text: ' Be brief. ' });
    await act('scout', 'instructions', { scope: 'telegram', text: 'Answer in German.' });
    expect(await refusal(act('scout', 'instructions', { scope: 'whatsapp', text: 'x' }))).toContain('not on that app');
    expect(await refusal(act('scout', 'instructions', { scope: 'slack', text: 'x'.repeat(4001) }))).toContain('4000');
    expect(config.instructions(['slack', 'telegram'])).toEqual({
      companion: 'Be brief.',
      slack: '',
      telegram: 'Answer in German.',
    });
  });

  test("a channel's features are the ones its bot names, and the owner turns them on or off", async () => {
    const errands = { key: 'errands', label: 'Errands', help: '', type: 'bool' as const, default: true };
    const row = { app: 'slack', state: 'live' as const, detail: '', since: 1.0, link: '', features: [errands] };
    const beat = { at: Date.now() / 1000, connected: true };
    t.hub.secrets.missingRequired = () => [];
    const slack = () =>
      t.hub.companions.appLinks('scout', beat, { state: 'running' } as never, new Map([['slack', row]]))[0];
    expect(slack()?.features).toEqual([{ ...errands, value: true }]); // its default until the owner says
    const real = t.hub.companions.companion.bind(t.hub.companions);
    t.hub.companions.companion = (name: string, detail?: boolean): Companion => ({
      ...real(name, detail),
      apps: [slack() as Companion['apps'][number]],
    });
    expect(await act('scout', 'feature', { app: 'slack', key: 'errands', value: false })).toContain('Errands: off');
    expect(await refusal(act('scout', 'feature', { app: 'slack', key: 'topics', value: true }))).toContain(
      'no such feature',
    );
    expect(await refusal(act('scout', 'feature', { app: 'slack', key: 'errands', value: 'yes' }))).toContain(
      'on or off',
    );
    expect(slack()?.features[0]?.value).toBe(false);
    expect(rowsOf(join(folder('scout'), 'config.db'), 'select app, feature, value from channel_features')).toEqual([
      ['slack', 'errands', 'false'],
    ]);
  });

  test('a new config is seeded with the first app', () => {
    expect(t.hub.companions.config('helper').read(apps(t.hub.cluster(), 'helper'))).toEqual({
      home: 'telegram',
      paused: [],
    });
  });

  test('a Slack and a Telegram companion on one agent, side by side', async () => {
    const fields = [
      {
        key: 'mode',
        label: 'Mode',
        type: 'choice',
        options: [
          { value: 'tag', label: 'Restricted' },
          { value: 'auto', label: 'Send on its own' },
          { value: 'owner', label: 'Dry run' },
        ],
        default: 'tag',
      },
    ];
    for (const n of ['scout', 'helper']) writeFileSync(join(folder(n), 'settings-schema.json'), JSON.stringify(fields));
    bothOnAdmin();
    const pair = (list: Json[]): string[][] =>
      list.map((c) => [String(c['name']), String(c['app'])]).sort((a, b) => (a[0] ?? '').localeCompare(b[0] ?? ''));
    expect(pair(((await agent(local(), 'admin')) as { companions: Json[] }).companions)).toEqual([
      ['helper', 'telegram'],
      ['scout', 'slack'],
    ]);
    const card = ((await agents(local())) as { agents: Json[] }).agents.find((a) => a['name'] === 'admin');
    expect(pair(card?.['companions'] as Json[])).toEqual([
      ['helper', 'telegram'],
      ['scout', 'slack'],
    ]);
    const tile = ((await overview(local())) as { tiles: { companions: Json } }).tiles.companions;
    expect([tile['total'], tile['apps']]).toEqual([2, ['Slack', 'Telegram']]);
    // each one's own wording and settings choices
    expect([page('scout')['app'], page('helper')['app']]).toEqual(['slack', 'telegram']);
    const options = (name: string): unknown[] =>
      (t.hub.companions.settings(name)[0]?.[0].options ?? []).map((o) => o.value);
    expect(options('scout')).toEqual(['tag', 'auto', 'owner']);
    expect(options('helper')).toEqual(['tag', 'auto']);
    const items = (name: string): Map<unknown, Json> =>
      new Map((companionSecrets(t.hub, name) as { items: Json[] }).items.map((s) => [s['file'], s]));
    expect(items('scout').has('app-token.txt')).toBe(true);
    expect(items('helper').has('app-token.txt')).toBe(false);
    expect(items('scout').get('bot-token.txt')?.['label']).toBe('Scout · Bot token (xoxb-)');
    expect(items('helper').get('telegram-bot-token.txt')?.['label']).toBe('Helper · Bot token');
    expect(await act('scout', 'ask', { text: 'hi' })).toContain('your Slack DM');
    expect(await act('helper', 'ask', { text: 'hi' })).toContain('your Telegram chat with it');
    await refusal(act('helper', 'secret', { file: 'app-token.txt', value: 'xapp-example' }));
  });

  test('Telegram drops Slack-only modes and takes numeric people', () => {
    const schema = join(folder('helper'), 'settings-schema.json');
    const modes = [
      { value: 'tag', label: 'Restricted' },
      { value: 'team', label: 'Team' },
      { value: 'owner', label: 'Dry run' },
    ];
    const fields: Json[] = [
      { key: 'mode', label: 'Mode', type: 'choice', options: modes, default: 'tag' },
      { key: 'access', label: 'People', type: 'people', default: [] },
      {
        key: 'review_requests',
        label: 'Who can ask',
        type: 'choice',
        options: [
          { value: 'team', label: 'Everyone' },
          { value: 'access', label: 'Listed' },
          { value: 'off', label: 'Only you' },
        ],
        default: 'team',
      },
      { key: 'github_people', label: 'GitHub people', type: 'links', default: [] },
    ];
    writeFileSync(schema, JSON.stringify(fields));
    const c = t.hub.companions;
    expect(c.settings('helper').map(([f]) => f.key)).toEqual(['access', 'review_requests', 'github_people']);
    const asks = c.settings('helper')[1]?.[0];
    expect([asks?.options?.map((o) => o.value), asks?.default]).toEqual([['access', 'off'], 'access']);
    expect(() => c.setSetting('helper', 'review_requests', 'team')).toThrow('Not one of the options');
    expect(() => c.setSetting('helper', 'mode', 'team')).toThrow('Unknown setting');
    c.setSetting('helper', 'access', ['123456789']);
    expect(c.setSetting('helper', 'github_people', [{ github: 'octo', slack: '123456789' }]).key).toBe('github_people');
    expect(() => c.setSetting('helper', 'github_people', [{ github: 'octo', slack: '12 34' }])).toThrow(
      'a Telegram person',
    );
    modes.push({ value: 'auto', label: 'Send on its own' });
    writeFileSync(schema, JSON.stringify(fields));
    expect(c.settings('helper')[0]?.[0].options?.map((o) => o.value)).toEqual(['tag', 'auto']);
  });

  test('the people setting offers the workspace and takes ids', () => {
    const field = (page('scout')['settings'] as Json[]).find((f) => f['key'] === 'access') ?? {};
    expect((field['options'] as unknown[])[0]).toEqual({ value: 'U0ALI', label: 'Ali', avatar: '' });
    expect(field['when']).toEqual({ mode: ['review'] });
    t.hub.companions.setSetting('scout', 'access', ['U0ALI', 'U0ALI']);
    const saved = new Map(t.hub.companions.settings('scout').map(([f, v]) => [f.key, v]));
    expect(saved.get('access')).toEqual(['U0ALI']); // the same person twice is kept once
    expect(() => t.hub.companions.setSetting('scout', 'access', 'U0ALI')).toThrow();
  });

  test('the settings rule table: any refused entry refuses the value', () => {
    const fields = new Map(SETTINGS_TABLE.fields.map((f) => [f.key, f]));
    for (const row of SETTINGS_TABLE.rows) {
      const field = fields.get(row.key) as Parameters<typeof checked>[0];
      if (row.hub === null) expect(() => checked(field, row.value)).toThrow();
      else expect([row.value, checked(field, row.value)]).toEqual([row.value, row.hub]);
    }
  });

  test('settings.json has the bytes the host and the bot write', () => {
    writeFileSync(join(folder(COMPANION), 'settings-schema.json'), JSON.stringify(SETTINGS_TABLE.fields));
    rmSync(join(folder(COMPANION), 'settings.json'), { force: true });
    for (const [key, value] of Object.entries(SETTINGS_TABLE.file.values)) {
      t.hub.companions.setSetting(COMPANION, key, value);
    }
    expect(readFileSync(join(folder(COMPANION), 'settings.json'), 'utf8')).toBe(SETTINGS_TABLE.file.text);
  });

  test('GitHub people are checked pairs, one per login', () => {
    const field = { key: 'github_people', type: 'links' } as Parameters<typeof checked>[0];
    const pairs = [
      { github: 'Mi3lix9', slack: 'U1' },
      { github: 'mi3lix9', slack: 'U2' },
    ];
    expect(checked(field, pairs)).toEqual([{ github: 'mi3lix9', slack: 'U2' }]);
    for (const bad of [[{ github: 'a b', slack: 'U1' }], [{ github: 'ok', slack: '' }], 'x']) {
      expect(() => checked(field, bad)).toThrow();
    }
  });

  test('the template update state comes from agentctl', () => {
    const update = page('scout')['templateUpdate'] as Json;
    expect([update['state'], update['from'], update['to']]).toEqual(['conflict', 'a1b2c3d', 'e4f5a6b']);
    expect(String(update['detail'])).toContain('bot/prompts.py');
    expect(page('helper')['templateUpdate']).toEqual({});
  });
});

describe('cases and tasks', () => {
  const tasksOf = (): Map<unknown, Json> => new Map((page('scout')['tasks'] as Json[]).map((x) => [x['id'], x]));

  test('each case carries its party, phase and ledger', () => {
    const all = tasksOf();
    const sara = all.get('t2') ?? {};
    expect([sara['party'], sara['phase']]).toEqual(['colleague', 'waiting_owner']);
    expect(String(sara['caseLink'])).toStartWith('https://');
    const items = sara['items'] as Json[];
    expect(items.map((i) => i['seq'])).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const first = items[0] ?? {};
    const waiting = items.at(-1) ?? {};
    expect([first['kind'], first['state'], first['label']]).toEqual(['in', 'received', 'Sara']);
    expect([waiting['kind'], waiting['state']]).toEqual(['approval', 'awaiting_owner']);
    expect((waiting['history'] as unknown[][]).map((h) => h[0])).toEqual(['received', 'awaiting_owner']);
    expect([...all.values()].every((x) => (x['items'] as Json[]).every((i) => !('by' in i)))).toBe(true); // no ids
    expect([all.get('t3')?.['party'], all.get('t4')?.['party'], all.get('t4')?.['items']]).toEqual([
      'errand',
      'owner',
      [],
    ]);
  });

  test('each task says where its chat started, and why', () => {
    const all = tasksOf();
    expect(all.get('t2')?.['route']).toEqual({
      project: '/workspace/app/apps/api',
      by: 'named',
      why: 'the ask names "api"',
    });
    expect(all.get('t3')?.['route']).toBeNull(); // a companion too old to say
    for (const x of all.values()) for (const k of ['project', 'routeBy', 'routeWhy']) expect(k in x).toBe(false);
  });

  test("an errand keeps where each message went, and the page has the chat apps' pictures", () => {
    const c = page('scout');
    const errand = (companionTask(local(), 'scout', 't3')?.['items'] ?? []) as Json[];
    // the thread with Omar, the errand's own thread in the owner's DM, and T3 stay apart (lib/companion.ts lineOf)
    expect(errand.slice(2).map((i) => [i['kind'], i['to'] ?? ''])).toEqual([
      ['final', 'thread'],
      ['in', ''],
      ['final', 'thread'],
      ['final', 't3'],
    ]);
    const pictures = c['faces'] as Json;
    expect(pictures['people']).toEqual({ Omar: OMAR }); // the heartbeat's people with a picture
    expect([pictures['companion'], pictures['owner']]).toEqual(['', '']); // no saved line has one
    const lines = [
      { who: 'Scout', kind: 'companion', avatar: 'https://a/new.png' },
      { who: 'Sara', kind: 'person', avatar: 'https://a/sara.png' },
      { who: 'You', kind: 'owner', avatar: 'https://a/me.png' },
    ];
    const old = [{ who: 'Scout', kind: 'companion', avatar: 'https://a/old.png' }];
    expect(faces([], [{ conversation: lines }, { conversation: old }])).toEqual({
      people: { Sara: 'https://a/sara.png' },
      companion: 'https://a/new.png',
      owner: 'https://a/me.png',
    });
  });

  test('pulls and polls', () => {
    const c = page('scout');
    const pulls = c['pulls'] as { items: Json[]; me: unknown };
    expect(pulls.items[0]?.['id']).toBe('example/app#12');
    expect(pulls.me).toBe('example-admin');
    expect((c['polls'] as Json[])[0]?.['question']).toBe('Lunch on Thursday?');
  });

  test('cases are counted in the database, and paged', () => {
    const cases = companionCases(local(), 'scout', 'all', 2) as { counts: unknown; total: number; cases: Json[] };
    expect(cases.counts).toEqual({ you: 2, open: 2, all: 3 }); // t1, t2 wait on you; t3 is a done errand
    expect([cases.total, cases.cases.length]).toEqual([3, 2]);
    expect(cases.cases.every((c) => ['colleague', 'errand'].includes(String(c['party'])))).toBe(true);
    const you = companionCases(local(), 'scout', 'you', 25) as { cases: Json[] };
    expect(you.cases.map((c) => c['id'])).toEqual(['t2', 't1']);
    expect(page('scout')['caseCounts']).toEqual(cases.counts);
  });

  test("the companion page's shape", () => {
    // every key path, a list's items under '[]'
    const paths = (value: unknown, at = ''): Set<string> => {
      const out = new Set<string>();
      if (Array.isArray(value)) for (const v of value) for (const p of paths(v, `${at}[].`)) out.add(p);
      else if (value && typeof value === 'object') {
        for (const [k, v] of Object.entries(value)) {
          out.add(at + k);
          for (const p of paths(v, `${at}${k}.`)) out.add(p);
        }
      }
      return out;
    };
    const mine = page(COMPANION, 'admin@example.com'); // scout's owner: its decisions are on the page
    const shown = Object.fromEntries(
      ['tasks', 'polls', 'pulls', 'decisions', 'health'].map((k) => [k, [...paths(mine[k])].sort()]),
    );
    expect(shown).toEqual(PAGE_SHAPE);
  });

  test("the web app's unions are the contracts' literals", () => {
    const source = readFileSync(join(REPO, 'hub', 'web', 'src', 'api', 'types.ts'), 'utf8');
    const union = (name: string, field = ''): Set<string> => {
      const pattern = field
        ? new RegExp(`interface ${name} \\{[^}]*?\\n\\s*${field}: ([^;]*);`)
        : new RegExp(`export type ${name} =([^;]*);`);
      const found = pattern.exec(source);
      if (!found) throw new Error(`${name} ${field} is not in types.ts`);
      return new Set([...(found[1] ?? '').matchAll(/'([^']*)'/g)].map((m) => m[1] ?? ''));
    };
    const literals: [string, string, readonly string[]][] = [
      ['Phase', '', PHASES],
      ['ItemState', '', ITEM_STATES],
      ['RouteBy', '', ROUTE_BY],
      ['PullOutcome', '', OUTCOMES],
      ['Decision', 'kind', DECISION_KINDS],
      ['Decision', 'state', DECISION_STATES],
      ['CaseItem', 'kind', ITEM_KINDS],
      ['Attachment', 'state', FILE_STATES],
      ['ChannelState', '', CHANNEL_STATES],
      ['NoticeKind', '', policy.KINDS],
      ['Work', '', policy.WORKS],
      ['TaskKindFilter', '', TASK_KINDS],
      ['TaskOutcome', '', TASK_OUTCOMES],
    ];
    for (const [name, field, literal] of literals) {
      expect([name, field, union(name, field)]).toEqual([name, field, new Set(literal)]);
    }
  });

  test('a busy page carries older closed tasks brief', () => {
    const size = (x: unknown): number => JSON.stringify(x).length;
    expect(size(page(COMPANION))).toBeLessThan(150_000); // polled every 5 s
    const db = join(folder(COMPANION), 'companion.db');
    const busy = addBusyTasks(db, TASKS_SHOWN - 4, NOW, iso); // the page's whole window, the fixture's 4 at its end
    const busyPage = page(COMPANION);
    const listed = busyPage['tasks'] as Json[];
    const whole = listed.map((x) => companionTask(local(), COMPANION, String(x['id'])));
    expect(size(busyPage)).toBeLessThan(size({ ...busyPage, tasks: whole }) / 3); // 0.65 MB of 3 MB
    const all = new Map(listed.map((x) => [x['id'], x]));
    expect(all.size).toBe(TASKS_SHOWN);
    const newest = all.get(busy[LEDGER_SHOWN - 1]) ?? {};
    const old = all.get(busy[LEDGER_SHOWN]) ?? {};
    expect([
      (newest['items'] as unknown[]).length,
      (newest['conversation'] as unknown[]).length,
      'brief' in newest,
    ]).toEqual([10, 10, false]);
    expect([old['conversation'], (old['items'] as Json[]).map((i) => i['seq']), old['brief']]).toEqual([
      [],
      [10],
      true,
    ]);
    // open ones stay whole however old: t1 waits on you, t2 is working; t3 and t4 are done
    expect(['t1', 't2', 't3', 't4'].map((x) => all.get(x)?.['brief'] ?? false)).toEqual([false, false, true, true]);
    expect((all.get('t2')?.['items'] as unknown[] | undefined)?.length).toBe(9);
  });

  test("the task route has a brief task's whole ledger", async () => {
    const busy = addBusyTasks(join(folder(COMPANION), 'companion.db'), TASKS_SHOWN - 4, NOW, iso);
    const listed = new Map((page(COMPANION, 'admin@example.com')['tasks'] as Json[]).map((x) => [x['id'], x]));
    const last = busy.at(-1) ?? '';
    // its id URL-encoded, as the web app sends it ('C0BUSY:295.5')
    const whole = (await get(t, `/api/companions/${COMPANION}/tasks/${encodeURIComponent(last)}`, ADMIN)).json as Json;
    expect([
      (whole['items'] as unknown[]).length,
      (whole['conversation'] as unknown[]).length,
      'brief' in whole,
    ]).toEqual([10, 10, false]);
    const brief: Json = { ...whole, conversation: [], items: (whole['items'] as unknown[]).slice(-1), brief: true };
    expect(brief).toEqual(listed.get(last) ?? {});
    expect((await get(t, `/api/companions/${COMPANION}/tasks/t1`, ADMIN)).json).toEqual(listed.get('t1')); // its poll
    expect((await get(t, `/api/companions/${COMPANION}/tasks/no-such-task`, ADMIN)).status).toBe(404);
  });

  test('task history counts every task and pages them', async () => {
    const busy = addBusyTasks(join(folder(COMPANION), 'companion.db'), TASKS_SHOWN + 20, NOW, iso);
    const everyone = busy.length + 4; // and the fixture's own
    const history = async (q = ''): Promise<Json> =>
      (await get(t, `/api/companions/${COMPANION}/tasks${q}`, ADMIN)).json as Json;
    const first = await history();
    expect(first['counts']).toEqual({
      kind: { all: everyone, task: everyone - 2, review: 1, errand: 1 },
      outcome: { any: everyone, done: everyone - 2, failed: 0, working: 2 }, // t1 waits, t2 works
      who: [
        { name: '', count: everyone - 3 },
        { name: 'Omar', count: 1 },
        { name: 'Sara', count: 2 },
      ],
    });
    const listed = first['tasks'] as Json[];
    expect([first['total'], first['page'], listed.map((x) => x['id'])]).toEqual([everyone, 0, busy.slice(0, 12)]);
    expect(listed.every((x) => x['brief'] === true && (x['items'] as unknown[]).length === 0)).toBe(true);
    // the last page ends with the fixture's own, the oldest; asked past it, it is the last page
    const last = await history('?page=1000&limit=25');
    expect(last['page']).toBe(Math.floor((everyone - 1) / 25));
    expect((last['tasks'] as Json[]).map((x) => x['id']).slice(-4)).toEqual(['t2', 't1', 't4', 't3']);
    // the filters narrow the list and each other's counts; who asked is counted over every task
    const sara = await history('?who=%40Sara&outcome=working');
    expect([(sara['tasks'] as Json[]).map((x) => x['id']), sara['total']]).toEqual([['t2', 't1'], 2]);
    const counts = sara['counts'] as Json;
    expect(counts['kind']).toEqual({ all: 2, task: 2, review: 0, errand: 0 });
    expect(counts['outcome']).toEqual({ any: 2, done: 0, failed: 0, working: 2 });
    expect(counts['who']).toEqual((first['counts'] as Json)['who']);
    expect(((await history('?who=me&kind=review'))['tasks'] as Json[]).map((x) => x['id'])).toEqual(['t4']);
    // History's own count of its tasks: all of them, not the page's window
    expect(page(COMPANION)['taskCount']).toBe(everyone);
    // and the agent page's companion row counts them the same way
    const row = ((await agent(local(), 'admin')) as { companions: Json[] }).companions.find(
      (c) => c['name'] === COMPANION,
    );
    expect(row?.['tasks']).toBe(everyone);
  });

  test('an older heartbeat reads what it has', () => {
    const helper = page('helper'); // its heartbeat has no mode, channels, people, github or agent_up
    expect(helper['health']).toEqual({
      connected: true,
      down: [],
      workspace: '',
      channels: 0,
      people: 0,
      agentUp: null,
    });
    expect('pulls' in helper).toBe(false);
    expect(t.hub.companions.channels('helper')).toBeUndefined();
  });

  test("a database the companion hasn't brought up to date yet reads as empty, never fails", () => {
    olderCompanionDb(join(t.env.companions, 'old', 'companion.db'));
    const board = t.hub.companions.db('old').board(true);
    expect([board.tasks, board.events, board.polls, board.pulls]).toEqual([[], [], [], []]);
  });
});
