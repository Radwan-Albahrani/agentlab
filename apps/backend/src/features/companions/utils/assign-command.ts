// The owner's "/assign <project>" in a chat app: the project a person's requests open in. Code only (no chat, no model,
// no task), and the answer goes to the owner alone, in their own chat with the companion.
import { basename, relative } from 'node:path';
import { errorText } from '@agentlab/core/text-rules';
import { firstSentence } from '@agentlab/platform/chat/text';
import { chat, send } from '@/features/channels/index.ts';
import { requests } from '@/features/cases/index.ts';
import { projects } from '@/features/chats/index.ts';
import { conversations } from '@/features/conversations/index.ts';
import type { Message } from '@/features/tasks/index.ts';
import { config, isOwner, log } from '@/core/companion-config.ts';
import { identitiesOf, projectOf, projectsByPerson, setProject } from './person-projects.ts';

type Project = Awaited<ReturnType<typeof projects.list>>[number];
// Where the command was asked, typed or handed over by the agent.
type Asked = Pick<Message, 'channel' | 'ts' | 'thread' | 'raw_text' | 'native'>;

const HOW = '`/assign @Name <project>`, or `/assign @Name auto`';

// What a project may be called: its title, its folder's name, or its repository's ("owner/name" or the name).
function calledAs(p: Project): string[] {
  const repos = [...(p.repos ?? [])].flatMap((r) => [r, r.slice(r.indexOf('/') + 1)]);
  return [p.title, basename(p.root), ...repos].map((n) => n.toLowerCase());
}

// Its title, with its folder where another project has the same one.
function label(p: Project, all: readonly Project[]): string {
  const title = p.title || basename(p.root);
  const twin = all.some((o) => o !== p && (o.title || basename(o.root)) === title);
  return twin ? `${title} (${relative('/workspace', p.root)})` : title;
}

const titles = (of: readonly Project[], all: readonly Project[]): string =>
  of
    .map((p) => label(p, all))
    .sort((a, b) => a.localeCompare(b))
    .join(', ');

// The other person of a one-to-one chat of the owner's, or '' where the message is in none.
async function peerOf(msg: Asked): Promise<string> {
  const ch = msg.channel;
  if (chat.contextKind(ch) === 'person') return ch; // WhatsApp: the chat is the person
  const ownersDm = chat.actsAsOwner(ch) && msg.native?.['channel_type'] === 'im' && !(await requests.ownDm(ch));
  return ownersDm ? requests.dmPeer(ch) : '';
}

// Who the command is about: the one it mentions, else the other person of the chat; why when the mention names nobody.
async function subjectOf(msg: Asked, mention: string): Promise<{ uid: string } | { why: string }> {
  if (!mention) return { uid: await peerOf(msg) };
  const token = mention.replace(/\|[^>]*>$/, '>').replace(/^@(\+?\d{6,})$/, '$1');
  const [uid, why] = chat.findUser(token, msg.channel);
  if (!uid) return { why };
  if (isOwner(uid)) return { why: 'That is you: a project is set for someone else’s requests.' };
  return { uid };
}

const nameOf = (uid: string): string => (chat.attached(uid) ? chat.name(uid) : uid);

async function setOne(uid: string, wanted: string, all: readonly Project[]): Promise<string> {
  const name = nameOf(uid);
  if (!wanted) {
    const root = await projectOf(uid);
    const now = all.find((p) => p.root === root);
    let state = `${name}'s requests are automatic: the project is guessed from each one.`;
    if (now) state = `${name}'s requests open in ${label(now, all)}.`;
    else if (root) state = `${name}'s project is gone from T3, so their requests are automatic. Pick another.`;
    return `${state} Projects: ${titles(all, all)}.`;
  }
  if (wanted.toLowerCase() === 'auto') {
    await setProject(uid, '');
    return `${name}'s requests are automatic again.`;
  }
  const hits = all.filter((p) => calledAs(p).includes(wanted.toLowerCase()));
  const hit = hits[0];
  if (!hit) return `No project is called "${wanted}". Projects: ${titles(all, all)}.`;
  if (hits.length > 1) return `"${wanted}" fits several projects: ${titles(hits, all)}. Say it by its title.`;
  await setProject(uid, hit.root);
  const access = new Set(config.accessList());
  const can = (await identitiesOf(uid)).some((id) => access.has(id));
  return `${name}'s requests now open in ${label(hit, all)}.${can ? '' : ` ${name} can't ask me for things yet.`}`;
}

// With nobody named and no one-to-one chat: who has what, and how to say it.
function everyone(wanted: string, all: readonly Project[]): string {
  if (wanted) return `Say who it's for: ${HOW}.`;
  const set = Object.entries(projectsByPerson()).map(([uid, root]) => {
    const found = all.find((p) => p.root === root);
    return `${nameOf(uid)}: ${found ? label(found, all) : 'a project that is gone'}`;
  });
  const said = set.length ? `${set.join('; ')}.` : 'Nobody has a project yet.';
  return `${said} Projects: ${titles(all, all)}. To set one: ${HOW}.`;
}

async function answerTo(msg: Asked, rest: string): Promise<string> {
  // the mention is read from the message as written: its words name it, which a project's name could not be told from
  const at = msg.raw_text.search(/[/$]assign(?![a-z])/i);
  const tail = at < 0 ? '' : msg.raw_text.slice(at).replace(/^\S+\s*/, '');
  const mention = /^(<@[^>]+>|@\S+)(?:\s+|$)/.exec(tail);
  const wanted = mention ? chat.ask(tail.slice(mention[0].length), msg.channel).trim() : rest;
  let all: Project[];
  try {
    all = await projects.list();
  } catch (error) {
    log.warn('assign: projects unreadable:', errorText(error));
    return "I can't read your projects right now. Try again in a moment.";
  }
  if (!all.length) return 'There are no work projects yet.';
  const who = await subjectOf(msg, mention?.[1] ?? '');
  if ('why' in who) return who.why;
  return who.uid ? setOne(who.uid, wanted, all) : everyone(wanted, all);
}

// own: the message is in the owner's own chat with the companion, answered where it was written.
export async function assign(msg: Asked, rest: string, own: boolean): Promise<void> {
  const text = await answerTo(msg, rest);
  const to = conversations.ownerAim(own ? { here: [msg.channel, msg.thread ?? msg.ts] } : { where: msg.channel });
  await send({ source: 'notice', to: 'you', title: firstSentence(text, 80), text, ...to, notify: text });
}
