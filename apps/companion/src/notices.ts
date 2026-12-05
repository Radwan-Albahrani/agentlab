// Where a message to the owner goes: the one module that picks it for a notice (an approval card, a question, a turn's
// end, a review batch), by asking the policy with what the owner set on the hub. Answers never come here: they go
// back where they were asked. Also the owner's DM when no conversation says, and the hub's test message.
import type { ChatApp } from '@agentlab/cluster';
import { policy } from '@agentlab/companion-store';
import * as cases from './cases.ts';
import * as chat from './chat/index.ts';
import * as config from './config.ts';
import { COMP, NAME, hasAccess, isOwner, log } from './config.ts';
import * as machine from './machine.ts';
import type { Task } from './shapes.ts';
import { reviewOf } from './state.ts';

// Work as the rules read it: the app it came in on (no conversation: from the hub), its kind, who asked (null: the
// owner), the folder its chat works in and what was asked.
export function about(
  conversation: string | null | undefined,
  work: policy.Work,
  user: string | null = null,
  project = '',
  text = '',
): policy.WorkEvent {
  const owner = user === null || isOwner(user);
  return {
    origin: conversation ? chat.appOf(conversation) : '',
    work,
    by: owner ? 'owner' : 'person',
    access: owner || (conversation ? chat.hasAccessIn(conversation, user) : hasAccess(user)),
    project,
    text,
  };
}

// A task as the rules read it.
export function event(task: Task): policy.WorkEvent {
  const party = machine.party(task);
  const how = task.audit;
  const work: policy.Work = Object.keys(reviewOf(task)).length
    ? 'review'
    : party.kind === 'errand'
      ? 'errand'
      : task.poll
        ? 'poll'
        : how?.via === 'from the hub'
          ? 'post'
          : 'task';
  const user = party.kind === 'owner' ? null : party.user;
  return about(task.channel, work, user, task.route.project, task.title || '');
}

// The owner's routing rules, each checked; a refused one is logged and left out.
export function rules(): policy.Rule[] {
  const out: policy.Rule[] = [];
  for (const raw of config.rules()) {
    const [r, why] = policy.rule(raw, chat.APP_IDS);
    if (r) out.push(r);
    else log.warn('routing rule left out:', raw['id'], why.join('; '));
  }
  return out;
}

// Does a rule say this work's posts wait for the owner's preview, wherever they go?
export function needsApproval(ev: policy.WorkEvent): boolean {
  return policy.first(ev, rules(), 'approval') !== null;
}

// The app the policy sends this notice to; '' for where its work started.
function appFor(kind: policy.NoticeKind, ev: policy.WorkEvent): string {
  const to = policy.decide(
    kind,
    ev,
    rules(),
    policy.prefs(config.noticePrefs(), chat.APP_IDS),
    chat.home(),
    chat.APP_IDS.filter((a) => chat.reachable(a)),
  ).to;
  return to === policy.ORIGIN ? '' : to;
}

// [channel, thread] for a notice that moves whole (a card with its buttons): where its work started (the task's case
// or thread, else the owner's DM in the app of `where`), or the owner's DM in the app the policy names.
export async function place(
  kind: policy.NoticeKind,
  task: Task | null = null,
  where: string | null = null,
  ev: policy.WorkEvent | null = null,
): Promise<[string, string | null]> {
  const app = appFor(kind, ev ?? (task ? event(task) : about(where, 'task')));
  if (app) return [chat.dmOwner(null, app), null];
  return task ? await cases.ownerPlace(task) : [dm(where), null];
}

// A notice that stays in its conversation (`at`: where the owner replies to it) gets a one-line pointer in the owner's
// DM on the app the policy names, when that is another app.
export async function point(
  kind: policy.NoticeKind,
  task: Task,
  at: readonly [string, string | null],
  what: string,
): Promise<void> {
  const app = appFor(kind, event(task));
  if (!app || app === chat.appOf(at[0])) return;
  const link = at[1] ? chat.link(at[0], at[1]) : '';
  await chat.post(chat.dmOwner(null, app), null, what, { md: `:bell: ${what}${link ? ` · [open](${link})` : ''}` });
}

// The owner's DM in the app of `where` (a conversation), else in the home app.
export function dm(where: string | null = null): string {
  return chat.dmOwner(where || null);
}

// The hub's "Send me a test": one message in the owner's DM on `app`, recorded either way.
export async function test(app: string): Promise<void> {
  if (!chat.APP_IDS.includes(app as ChatApp) || chat.PAUSED.has(app)) {
    COMP.event('failed', 'Test message not sent', {
      detail: `${NAME} does not run ${app || 'that app'} now`,
      ok: false,
    });
    return;
  }
  const where = chat.dmOwner(null, app);
  const name = chat.appName(where);
  const text = `A test from the hub: ${NAME} reaches you here on ${name}.`;
  const sent = await chat.post(where, null, text, { md: `:wave: ${text}` });
  if (sent) COMP.event('sent', `Test message on ${name}`, { to: 'you' });
  else COMP.event('failed', `Test message on ${name} not sent`, { detail: chat.lastError(), ok: false });
}
