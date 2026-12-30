// A "group" item: a WhatsApp group made or renamed, or people added to or removed from one. Every one waits for the
// owner's yes (posts.ts previews it), and its key lets the transport make it once only.
import { GROUP_NAME_MAX, GROUP_PEOPLE_MAX, groupRefusal } from '@agentlab/core/channels';
import type { GroupAction, GroupChange, GroupDone, GroupFound } from '@agentlab/core/channels';
import { isRecord } from '@agentlab/core/json';
import { chat, note } from '@/features/channels/index.ts';
import { conversations } from '@/features/conversations/index.ts';
import { COMP } from '@/core/companion-config.ts';
import { keyOf, ledger, type Item, type Json, type Task } from '@/features/tasks/index.ts';
import { pyStr as str } from '@agentlab/platform/utils/json';

export const WHATSAPP_ONLY = 'groups can only be made or changed on WhatsApp';

// What the agent asked for, in names.
export interface GroupAsk {
  action: GroupAction;
  group: string; // the group's name, '' for a new one
  name: string; // a new group's name, or the new name
  people: string[];
}

const ACTIONS: readonly GroupAction[] = ['create', 'add', 'remove', 'rename'];

const named = (v: unknown): string =>
  str(v ?? '')
    .trim()
    .replace(/^#+/, '');

export function isGroup(it: Item): boolean {
  return it.kind === 'edit' && it.change?.['group'] !== undefined;
}

// [the ask, ''] or [null, why it can't be used]
export function parseGroup(raw: Record<string, unknown>): [GroupAsk | null, string] {
  const action = ACTIONS.find((a) => a === str(raw['action']).trim().toLowerCase());
  if (!action) return [null, `"action" is one of ${ACTIONS.join(', ')}`];
  const on = str(raw['on'] ?? '').trim();
  if (on && chat.appNamed(on) !== 'whatsapp') return [null, WHATSAPP_ONLY];
  const given: unknown[] = Array.isArray(raw['people']) ? raw['people'] : raw['people'] ? [raw['people']] : [];
  const people = [...new Set(given.map((p) => str(p).trim()).filter(Boolean))];
  const ask = {
    action,
    group: action === 'create' ? '' : named(raw['group']),
    name: action === 'create' || action === 'rename' ? named(raw['name']) : '',
    people: action === 'rename' ? [] : people,
  };
  if (action !== 'create' && !ask.group) return [null, `"${action}" needs "group": the group's name`];
  if ((action === 'create' || action === 'rename') && !ask.name) return [null, `"${action}" needs "name"`];
  if (action !== 'rename' && !ask.people.length) return [null, `"${action}" needs "people": who, by name`];
  const over = groupRefusal(ask);
  if (over)
    return [null, `${over} ("people" at most ${GROUP_PEOPLE_MAX}, a name at most ${GROUP_NAME_MAX} characters)`];
  return [ask, ''];
}

function list(names: readonly string[]): string {
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : (names[0] ?? '');
}

// Exactly what happens and to whom.
export function sentence(ask: GroupAsk, who: readonly string[]): string {
  const group = `"${ask.group}"`;
  switch (ask.action) {
    case 'create':
      return `Create the group "${ask.name}" with ${list(who)}`;
    case 'add':
      return `Add ${list(who)} to ${group}`;
    case 'remove':
      return `Remove ${list(who)} from ${group}`;
    case 'rename':
      return `Rename ${group} to "${ask.name}"`;
  }
}

// The group a change is about ([id '', name] for a new one), or why it can't be done. `people`: their ids.
export async function findFor(ask: GroupAsk, people: readonly string[]): Promise<[GroupFound | null, string]> {
  const wanted = ask.action === 'create' ? ask.name : ask.group;
  let found: GroupFound[];
  try {
    found = await chat.findGroups(wanted);
  } catch (error) {
    return [null, `your WhatsApp groups could not be read: ${error instanceof Error ? error.message : str(error)}`];
  }
  if (ask.action === 'create') {
    if (found.length) return [null, `you already have a group called "${ask.name}"; add people to it instead`];
    return [{ id: '', name: ask.name, admin: true, members: [], made: false }, ''];
  }
  const [group, ...more] = found;
  if (!group) return [null, `you have no WhatsApp group called "${ask.group}"`];
  if (more.length)
    return [null, `${found.length} of your groups are called "${group.name}": rename one in WhatsApp first`];
  if (!group.admin) return [null, `you are not an admin of "${group.name}", so it can't be changed`];
  const inside = people.filter((id) => group.members.includes(id)).map((id) => chat.nameForAgent(id));
  const outside = people.filter((id) => !group.members.includes(id)).map((id) => chat.nameForAgent(id));
  if (ask.action === 'add' && inside.length) return [null, `already in "${group.name}": ${list(inside)}`];
  if (ask.action === 'remove' && outside.length) return [null, `not in "${group.name}": ${list(outside)}`];
  return [group, ''];
}

// What a change did, naming people with `name`.
function result(ask: GroupAsk, done: GroupDone, name: (id: string) => string): string {
  if (ask.action === 'rename') return `Renamed "${ask.group}" to "${ask.name}"`;
  const group = `"${ask.action === 'create' ? ask.name : ask.group}"`;
  const unchecked = ". I couldn't check who it worked for: look in WhatsApp";
  if (ask.action === 'create' && done.unchecked) return `Created the group ${group}${unchecked}`;
  if (done.unchecked) return `Asked WhatsApp to ${ask.action} them in ${group}${unchecked}`;
  const who = list(done.done.map(name));
  const missed = done.missed.map(([id, why]) => `${name(id)} (${why})`).join(', ');
  const [did, not] = ask.action === 'remove' ? ['Removed', 'Not removed'] : ['Added', 'Not added'];
  const head =
    ask.action === 'create'
      ? `Created the group ${group}${who ? ` with ${who}` : ', with nobody else in it yet'}`
      : who
        ? `${did} ${who} ${ask.action === 'add' ? 'to' : 'from'} ${group}`
        : `Nobody was ${did.toLowerCase()} ${ask.action === 'add' ? 'to' : 'from'} ${group}`;
  return missed ? `${head}. ${not}: ${missed}` : head;
}

// An approved change, out to WhatsApp.
export async function applyGroup(task: Task, it: Item): Promise<void> {
  const ask = isRecord(it.change?.['group']) ? (it.change['group'] as unknown as GroupAsk) : null;
  const change = it.change?.['resolved'] as GroupChange | undefined;
  if (!ask || !change) return;
  const done = await chat.changeGroup(change);
  if (!done) {
    const what = it.text ?? 'change the group';
    const why = chat.lastError() || 'WhatsApp refused';
    ledger.move(task, it, 'failed', `couldn't ${what.charAt(0).toLowerCase()}${what.slice(1)}: ${why}`.slice(0, 400));
    return;
  }
  const where = `the group "${change.name || ask.group}"`;
  const nothing = !done.unchecked && !done.done.length && (ask.action === 'add' || ask.action === 'remove');
  const said = result(ask, done, (id) => chat.nameForAgent(id));
  const line = `:busts_in_silhouette: ${result(ask, done, (id) => chat.name(id))}`;
  await note({ ...(await conversations.aim(task, 'owner')), line });
  ledger.move(task, it, nothing ? 'failed' : 'sent', said.slice(0, 600), { where });
  COMP.sent({
    source: 'post',
    task: keyOf(task),
    to: where,
    title: said.slice(0, 200),
    text: said,
    link: '',
    channel: done.group,
    ts: null,
    thread: null,
    ok: !nothing,
  });
}

// The resolved change kept on the item until the owner decides.
export function keep(task: Task, it: Item, ask: GroupAsk, group: GroupFound, people: string[]): void {
  const change: GroupChange = {
    action: ask.action,
    group: group.id,
    name: ask.name,
    people,
    key: `${keyOf(task)}|${it.id}`,
  };
  it.change = { group: { ...ask, group: ask.group && group.name } as unknown as Json, resolved: { ...change } };
}
