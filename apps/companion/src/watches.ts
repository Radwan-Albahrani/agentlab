// PR watches from chat: the owner's `watch <PR link> [4h]` (read by code, where they called the companion) asks their
// agent to watch the PR to production and check it there; the agent's notices about it come back here, posted only
// where it was asked, with the owner's buttons only. The agent owns every watch (apps/accounts/src/watch); the
// companion only starts them and carries their notices.
import { client, CallError, type Client } from '@agentlab/core';
import { buttonOf, partsOf } from '@agentlab/platform/auth/approval';
import { KEY_HEADER } from '@agentlab/core/bridge';
import { watchBridge, type Notice, type NoticeButton } from '@agentlab/core/watch';
import type { Action as ChatAction, Button } from '@agentlab/platform/chat';
import * as buttons from './buttons.ts';
import * as chat from './chat/index.ts';
import { BRIDGE, ID, log, secret } from './config.ts';
import * as t3 from './t3.ts';

export const NOTICES_EVERY = 20; // seconds between looks for the agent's watch notices

type Calls = Client<typeof watchBridge>;
let calls: Calls | null = null;

function api(): Calls {
  calls ??= client(watchBridge, {
    base: BRIDGE,
    timeoutMs: 30_000,
    headers: { [KEY_HEADER]: secret('agent-key.txt') },
  });
  return calls;
}

// Tests talk to a fake agent.
export function useCalls(c: Calls | null): void {
  calls = c;
}

export interface Command {
  pr: string;
  hours: number | undefined;
}

const WATCH = /^watch\s+(\S+)(?:\s+(?:for\s+)?(\d{1,2}(?:\.\d)?)\s*(?:h|hrs?|hours?))?[.!]?$/i;
const PR = /^(?:<?https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+[^\s>]*>?|[\w.-]+\/[\w.-]+#\d+)$/;

// `watch <PR link or owner/repo#N> [4h]` in the owner's words, else null (anything else is asked of the companion).
export function parse(words: string): Command | null {
  const m = WATCH.exec(words.trim());
  const pr = m?.[1]?.replace(/^<|>$/g, '').split('|')[0] ?? '';
  if (!m || !PR.test(pr)) return null;
  return { pr, hours: m[2] ? Number(m[2]) : undefined };
}

function why(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Start the watch, answered in the thread it was asked in; its first notice follows right away.
export async function start(channel: string, thread: string, cmd: Command, by: string): Promise<void> {
  try {
    const called = { companion: ID, app: chat.keyOf(channel), channel, thread };
    const r = await api().start({ pr: cmd.pr, called, by, ...(cmd.hours !== undefined && { hours: cmd.hours }) });
    if (r.again) {
      await chat.post(channel, thread, `Already watching ${r.repo}#${r.number}.`);
      return;
    }
  } catch (error) {
    const text =
      error instanceof CallError && error.status < 500 ? why(error) : `the agent didn't answer (${why(error)})`;
    await chat.post(channel, thread, `Couldn't watch that PR: ${text.slice(0, 200)}`);
    return;
  }
  await tick();
}

function buttonsOf(n: Notice): Button[] {
  return n.buttons.map((b: NoticeButton) => [
    `watch_${b.action}`,
    b.label,
    buttonOf({ id: n.watch, action: b.action, hit: b.hit, seen: b.seen }).value, // what it shows, for its approval
    b.action === 'merge' || b.action === 'confirm' ? 'primary' : b.action === 'stop' ? 'danger' : null,
  ]);
}

// Where a notice goes: where its watch was asked, when that was this companion on one of its apps; else it's left for
// the companion it was asked of. A watch asked from T3 or the hub has no notices here: it reports on the hub.
function placeOf(n: Notice): [string, string | null] | null {
  if (!n.called || n.called.companion !== ID || !chat.KEYS.includes(n.called.app)) return null;
  return [n.called.channel, n.called.thread];
}

// The scheduler's run: post each waiting notice, then mark it taken. One that can't be posted stays for the next run.
export async function tick(): Promise<void> {
  let items: Notice[];
  try {
    items = (await api().notices({})).items;
  } catch (error) {
    if (!(await t3.restarting(error))) log.warn('watch notices not read:', why(error));
    return;
  }
  for (const n of items) {
    const at = placeOf(n);
    if (at === null) continue;
    const sent = await chat.post(at[0], at[1], n.text, { buttons: buttonsOf(n) });
    if (!sent) {
      log.warn('watch notice not posted:', n.id, chat.lastError());
      continue;
    }
    await api().taken({ id: n.id });
  }
}

type Action = NoticeButton['action'] | 'undo';

const DONE: Record<Action, string> = {
  merge: 'Merging the fix',
  decline: 'Left the fix unmerged',
  confirm: 'Allowed: watching it to production',
  stop: 'Stopped watching',
  undo: 'Undone: nothing was merged',
};

// The owner pressed a notice's button: relayed to the agent (which refuses a second press), its answer said below.
// Allow, Merge and Undo carry the approval their channels service signed for that press, as it came (or why it
// couldn't sign it, said at once). A merge waits 6 s on the agent, so its answer carries an Undo (its own press,
// signed again).
export async function pressed(
  a: Pick<ChatAction, 'action' | 'value' | 'channel' | 'thread' | 'approval' | 'unsigned'>,
) {
  const action = a.action.replace(/^watch_/, '') as Action;
  const { id, hit } = partsOf(a.value);
  const by = `the owner in ${chat.appName(a.channel)}`;
  const approval = a.approval ?? '';
  if (a.unsigned && (action === 'merge' || action === 'undo' || action === 'confirm')) {
    await chat.post(a.channel, a.thread, `Couldn't do that: ${a.unsigned.slice(0, 200)}.`);
    return;
  }
  const input =
    action === 'merge' || action === 'undo'
      ? { id, action, hit, by, approval }
      : action === 'decline'
        ? { id, action, hit, by }
        : action === 'confirm'
          ? { id, action, by, approval }
          : { id, action, by };
  let line: string;
  let undo: Button[] = [];
  try {
    line = (await api().act(input)).message || DONE[action];
    if (action === 'merge') undo = [['watch_undo', 'Undo', a.value, null]];
  } catch (error) {
    line = `Couldn't do that: ${why(error).slice(0, 200)}`;
  }
  await chat.post(a.channel, a.thread, line, { buttons: undo });
}

export function register(): void {
  chat.onAction(/watch_(merge|decline|confirm|stop|undo)/, buttons.ownerOnly(pressed));
}
