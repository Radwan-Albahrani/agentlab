// Leafy on its channels service: each channel a RemoteTransport keyed so everything it stored keeps its key (its
// Slack and WhatsApp with bare ids keyed "slack" and "whatsapp", their bare ids routed to them)
// and a channel with qualified ids keys by its id. The links here are scripted; the service side of the
// same transport is tested end to end in tests/channels/channels/unit/remote.test.ts.
//   bun test --isolate ./tests/companion/app/integration/.remote
import './channels.ts';
import '../../../../support/companion/env.ts';
import { afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { ChannelLink, RemoteTransport } from '@agentlab/platform/chat/remote';
import type { Directory, Inbound, Lookup, LookupCall, Policy, Query, Send, Sent } from '@agentlab/core/channels';
import * as chat from '#backend/src/companion/chat/index.ts';
import * as channels from '#backend/src/companion/chat/service.ts';
import { slackOrNull } from '#backend/src/companion/chat/slack-ref.ts';
import * as config from '#backend/src/companion/config.ts';

const OWNER_SLACK = 'U_OWNER';
const OWNER_WA = '966500000000@s.whatsapp.net';

function directory(app: 'Slack' | 'WhatsApp', owner: string, more: Partial<Directory> = {}): Directory {
  return {
    flags: {
      APP: app,
      ACTS_AS_OWNER: app === 'Slack',
      HISTORY: app === 'Slack',
      KNOWS_DELETIONS: true,
      PUBLIC_BOT: false,
      TOPICS: false,
      GROUP_TOPICS: false,
      OWN_ACCOUNT: app === 'WhatsApp',
      REPLIES_ONLY: false,
      TRIGGER: app === 'WhatsApp',
      NATIVE: app === 'WhatsApp',
      SIGNS: app === 'WhatsApp',
      GROUP_DIRECT: app === 'WhatsApp',
      TEAM_GROUPS: false,
      GROUP_ACCESS: false,
      GUEST_FILES: false,
      AUTO_SETTLE: true,
      ROUTE_BY_NAME: app === 'WhatsApp',
      GONE: [],
    },
    workspace: app === 'Slack' ? 'https://team.slack.com' : '',
    botUser: app === 'Slack' ? 'B_LEAFY' : OWNER_WA,
    owner,
    dmOwner: app === 'Slack' ? 'D_OWNER' : OWNER_WA,
    connected: true,
    paired: true,
    pairingDetail: '',
    connectionError: '',
    colleagues: [],
    conversations: [],
    lookups: [],
    ...more,
  };
}

// What each scripted channel was asked, and what it answers.
class Scripted implements ChannelLink {
  readonly sends: Send[] = [];
  readonly policies: Policy[] = [];
  dir: Directory;

  constructor(dir: Directory) {
    this.dir = dir;
  }

  query(q: Query): Promise<{ result: unknown; lookups: Lookup[] }> {
    return Promise.resolve({ result: q.op === 'directory' ? this.dir : null, lookups: [] });
  }

  send(send: Send): Promise<Sent> {
    this.sends.push(send);
    return Promise.resolve({ ts: `${this.sends.length}.0`, thread: null, refused: null });
  }

  sendLater(send: Send): void {
    this.sends.push(send);
  }

  lookupNow(_calls: LookupCall[]): Lookup[] {
    return [];
  }

  policy(policy: Policy): Promise<void> {
    this.policies.push(policy);
    return Promise.resolve();
  }
}

const links = {
  'leafy-slack': new Scripted(directory('Slack', OWNER_SLACK)),
  'leafy-whatsapp': new Scripted(directory('WhatsApp', OWNER_WA)),
  'work-slack': new Scripted(directory('Slack', 'U_WORKOWNER', { workspace: 'https://work.slack.com' })),
} as const;

beforeAll(async () => {
  channels.plug((channel) => links[channel as keyof typeof links]);
  await chat.connect();
  await channels.connected();
});

describe('keys: what Leafy stored keeps its key', () => {
  test('its Slack and WhatsApp with bare ids keep the keys "slack" and "whatsapp"; a channel added since keys by its id', () => {
    expect(chat.KEYS).toEqual(['slack', 'whatsapp', 'work-slack']);
    expect(chat.MAIN_KEY).toBe('slack');
    expect(config.appOfKey('work-slack')).toBe('slack');
  });

  test('bare ids route to the channel of their app with bare ids; a qualified id to its own channel', () => {
    expect(chat.keyOf('C0123ABC')).toBe('slack');
    expect(chat.keyOf('D_OWNER')).toBe('slack');
    expect(chat.keyOf(OWNER_WA)).toBe('whatsapp');
    expect(chat.keyOf('work-slack/C0999')).toBe('work-slack');
    expect(chat.appOf('work-slack/C0999')).toBe('slack');
    expect(chat.keyOf(null)).toBe('slack'); // home
  });

  test("each channel's owner comes from the channel, under its key; no owner file is read", () => {
    expect(chat.owner('C0123ABC')).toBe(OWNER_SLACK);
    expect(chat.owner(OWNER_WA)).toBe(OWNER_WA);
    expect(chat.owner('work-slack/C0999')).toBe('work-slack/U_WORKOWNER');
    expect(config.isOwner('work-slack/U_WORKOWNER')).toBe(true);
    expect(config.owner()).toBe(OWNER_SLACK);
  });

  test('features stored under "whatsapp" still apply to the WhatsApp channel', () => {
    const real = config.COMP.config();
    const stored = spyOn(config.COMP, 'config').mockReturnValue({
      ...real,
      features: { whatsapp: { route_by_name: true } }, // as config.db's channel_features holds Leafy's today
    });
    expect(chat.featureOn(chat.keyOf(OWNER_WA), 'route_by_name')).toBe(true);
    expect(chat.featureOn(chat.keyOf('work-slack/C0999'), 'route_by_name')).toBe(false);
    expect(channels.policyFor('whatsapp', chat.transportOf('whatsapp') as RemoteTransport).features).toMatchObject({
      route_by_name: true,
      auto_settle: false,
    });
    stored.mockRestore();
  });

  test('a send goes to the channel the id is on, with the id as the app knows it', async () => {
    await chat.post('work-slack/C0999', null, 'at work');
    await chat.post('C0123ABC', null, 'at home');
    expect(links['work-slack'].sends.at(-1)).toMatchObject({ op: 'post', conversation: 'C0999', text: 'at work' });
    expect(links['leafy-slack'].sends.at(-1)).toMatchObject({ op: 'post', conversation: 'C0123ABC', text: 'at home' });
  });

  test('the Slack-only features run on its own Slack, through the channel', () => {
    expect(slackOrNull()).not.toBeNull();
  });
});

describe('policy: each channel is told who may give work there', () => {
  test("its access list, cut to each channel's own people, as the app knows them", async () => {
    config.setSettings({ access: ['U_ANA', 'work-slack/U_BEN', '966511111111@s.whatsapp.net'] });
    await channels.tellPolicies();
    expect(links['leafy-slack'].policies.at(-1)?.access).toEqual(['U_ANA']);
    expect(links['work-slack'].policies.at(-1)?.access).toEqual(['U_BEN']);
    expect(links['leafy-whatsapp'].policies.at(-1)?.access).toEqual(['966511111111@s.whatsapp.net']);
    const told = links['leafy-slack'].policies.length;
    await channels.tellPolicies(); // unchanged: not told again
    expect(links['leafy-slack'].policies.length).toBe(told);
  });

  test("a grant the owner gives in a chat goes into Leafy's settings, qualified as Leafy keeps ids", async () => {
    const grant: Inbound = { kind: 'grant', channel: 'work-slack', user: 'U_CARA', on: true };
    await channels.heard(grant);
    expect(config.accessList()).toContain('work-slack/U_CARA');
    await channels.tellPolicies();
    expect(links['work-slack'].policies.at(-1)?.access).toEqual(['U_BEN', 'U_CARA']);
  });
});

describe('settings: what the owner set on each attachment, as the service keeps it', () => {
  const list = (home: string, paused: string[] = []): Parameters<typeof config.useSettings>[0] =>
    ['leafy-slack', 'leafy-whatsapp', 'work-slack'].map((channel) => ({
      channel,
      companion: 'leafy',
      app: channel.endsWith('whatsapp') ? 'whatsapp' : 'slack',
      home: channel === home,
      paused: paused.includes(channel),
    }));
  afterEach(() => {
    config.useSettings([]);
    chat.setPaused([]);
  });

  test('the home channel is the one flagged, by its key; none flagged leaves the first channel', () => {
    expect(config.home()).toBe('');
    config.useSettings(list('leafy-whatsapp', ['work-slack']));
    expect([config.home(), config.paused()]).toEqual(['whatsapp', ['work-slack']]);
  });

  test('a setting the service tells while the companion runs changes home and pauses at once', async () => {
    config.useSettings(list('leafy-slack'));
    await channels.heard({ kind: 'setting', channel: 'leafy-whatsapp', home: true, paused: false });
    await channels.heard({ kind: 'setting', channel: 'leafy-slack', home: false, paused: true });
    expect([config.home(), config.paused()]).toEqual(['whatsapp', ['slack']]);
    expect(chat.home()).toBe('whatsapp');
    expect(await chat.post('C0123ABC', null, 'hi')).toBeNull(); // Slack is turned off now
  });
});
