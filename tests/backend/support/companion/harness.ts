// The companion under test (tests/conftest.py): fake secrets and folders (env.ts, first), the real Slack transport on
// a recording fake Slack, T3 reached only through spies, and a fresh state before every test. Each test file imports
// this first and calls fresh() in its beforeEach; what a module of its own keeps between tests it resets there too.
import { COMPANION_DIR, OWNERS } from './env.ts';
import { writeFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { mock, spyOn } from 'bun:test';
import type { ChatRecord } from '@agentlab/core/bridge';
import { App } from '@slack/bolt';
import * as config from '#backend/src/entry/companion/config.ts';
import { chat, useSlack } from '#backend/src/features/channels/index.ts';
import { SlackTransport } from '@agentlab/platform/chat/slack/transport';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import {
  jobs,
  key,
  machine,
  reload,
  save,
  settled,
  state,
  type Action,
  type Json,
  type Message,
  type Outcome,
  type Task,
} from '#backend/src/features/tasks/index.ts';
import { FakeSlack, FakeUserClient } from '@agentlab/platform/chat/slack/fake';
import { channelContext } from '#backend/src/features/channels/utils/companion-context.ts';
import { claudeView } from '#tests/support/t3-models.ts';
import { useCompanionConfig } from '#backend/src/utils/companion-config.ts';

useCompanionConfig(config); // as the companion's start does: the features reach its config through this

export { COMPANION_DIR, ROOT, ROUTE, OWNERS } from './env.ts';
export const OWNER = OWNERS.slack;

// The product-updates channel the tests post to, as if set on the hub: the setting has no channel by default.
const publish = config.SCHEMA.find((f) => f.key === 'publish_channel');
if (publish) publish.default = 'C_UPDATES';

export const bot = new FakeSlack();
export const user = new FakeUserClient();
export const slack: SlackTransport | null = config.KEYS.includes('slack')
  ? new SlackTransport(channelContext('slack'), {
      client: bot.asClient(),
      user: user.asClient(),
      app: new App({ token: 'xoxb-test', appToken: 'xapp-test', socketMode: true, tokenVerificationEnabled: false }),
    })
  : null;
if (slack) chat.use('slack', slack);
useSlack(slack); // as main.ts does when the companion runs Slack

// A fresh start: no spy a test before left, every handler registered (once per process, as main.ts does), an empty state, a fake Slack with
// nothing sent, jobs run inline, T3 up and answering the fakes, settings cleared.
export async function fresh(): Promise<FakeSlack> {
  mock.restore();
  const { wire } = await import('#backend/src/entry/companion/wiring.ts');
  await wire();
  await settled();
  jobs.useInline();
  bot.reset();
  user.reset();
  if (slack) {
    slack.reset();
    await slack.connect();
  }
  state.tasks = {};
  state.refused = [];
  state.drafts = {};
  state.polls = {};
  delete state.awaiting_invite;
  delete state.inbox;
  delete state.review_batch;
  delete state.review_ended;
  delete state.review_reruns;
  delete state.review_stacks;
  delete state.pulls;
  featured = {};
  spyOn(t3, 'agentUp').mockResolvedValue(true);
  spyOn(t3, 'pauseClosed').mockResolvedValue('');
  spyOn(t3, 'triage').mockResolvedValue({ ok: false, text: '', error: 'no quick model in tests' });
  spyOn(t3, 'models').mockResolvedValue(claudeView());
  spyOn(t3, 'release').mockImplementation((tid: string) => {
    bot.released.push(tid);
    return Promise.resolve({ ok: true });
  });
  setSettings({});
  return bot;
}

// The owner's feature toggles on the hub for one app's channels (config.FEATURES): set on top of what config.db says,
// and forgotten by the next fresh().
const realConfig = config.COMP.config.bind(config.COMP);
let featured: Record<string, Json> = {};
export function setFeatures(app: string, values: Json): void {
  featured = { ...featured, [app]: { ...featured[app], ...values } };
  spyOn(config.COMP, 'config').mockImplementation(() => {
    const real = realConfig();
    return { ...real, features: { ...real.features, ...featured } };
  });
}

// What the agent tells of a chat nobody is working in.
export const IDLE_RECORD: ChatRecord = {
  open_since: null,
  last_answer: '',
  question: false,
  first_ask: '',
  asks: [],
  said: [],
  steps: [],
  worker_steps: {},
  pause_closed: '',
};

// Idle fake T3; tests override what they need.
export function t3Quiet(): typeof t3 {
  spyOn(t3, 'record').mockResolvedValue(IDLE_RECORD);
  spyOn(t3, 'hasOpenRun').mockResolvedValue(false);
  spyOn(t3, 'routing').mockResolvedValue({ projects: [], chats: [] });
  spyOn(t3, 'send').mockResolvedValue({ ok: true });
  spyOn(t3, 'startThread').mockResolvedValue(['T_NEW', '']);
  return t3;
}

// A Slack message event as the bot receives it: noticed, de-duplicated and normalised by the transport, then routed.
export async function receive(route: (m: Message) => unknown, event: Json, mentioned = false): Promise<void> {
  if (!slack) throw new Error('no Slack transport in this suite');
  await slack.incoming(
    async (m) => {
      await route(m);
    },
    event,
    mentioned,
  );
  await settled();
}

// A Slack button press (a block_actions payload) through the handler chat.onAction registered for it.
export async function press(body: Json): Promise<void> {
  if (!slack) throw new Error('no Slack transport in this suite');
  const action: Action = slack.action(body);
  for (const [matcher, handler] of slack.actions) {
    const hit =
      typeof matcher === 'string'
        ? matcher === action.action
        : new RegExp(`^(?:${matcher.source})$`).test(action.action);
    if (hit) {
      await handler(action);
      await settled();
      return;
    }
  }
  throw new Error(`no handler for ${action.action}`);
}

// Press `actionId` on the nth message carrying it (default: the latest), as Slack would; -> that card's ts.
export async function click(actionId: string, who: string = OWNER, nth = -1): Promise<string> {
  const found: [number, Json][] = [];
  bot.messages.forEach((m, i) => {
    for (const b of (m['blocks'] as Json[] | undefined) ?? []) {
      if (b['type'] !== 'actions') continue;
      for (const e of b['elements'] as Json[]) if (e['action_id'] === actionId) found.push([i, e]);
    }
  });
  const hit = found.at(nth);
  if (!hit) throw new Error(`no button ${actionId}`);
  const [i, e] = hit;
  const ts = `${i + 1}.0`; // FakeSlack's ts for message i
  await press({
    user: { id: who },
    actions: [{ action_id: actionId, value: e['value'] ?? '' }],
    channel: { id: bot.messages[i]?.channel },
    message: { ts },
  });
  return ts;
}

// A value the test expects to be there, failing the test when it is missing.
export function got<T>(value: T | null | undefined, what = 'value'): T {
  if (value === null || value === undefined) throw new Error(`expected a ${what}, got ${String(value)}`);
  return value;
}

// The task kept for a chat message, which the test expects to exist.
export function taskAt(ch: string, ts: string): Task {
  return got(state.tasks[key(ch, ts)], `task at ${ch}/${ts}`);
}

// End the turn under way, as a finished chat would.
export function ended(task: Task, outcome: Outcome = 'answered'): void {
  machine.endTurn(task, outcome);
}

// Task records as an older companion kept them (its store's task:<key> rows), stored as companion.db's open folds them
// into tasks rows, then read back as at a start.
export function storedTasks(records: Record<string, Json>): void {
  Object.assign(state.tasks, records);
  save();
  reload();
}

// Write settings.json with a moved mtime so it is read again at once.
export function setSettings(values: Json): void {
  const path = join(COMPANION_DIR, 'settings.json');
  writeFileSync(path, JSON.stringify(values));
  const at = Date.now() / 1000 + 1000 + JSON.stringify(values).length;
  utimesSync(path, at, at);
}
