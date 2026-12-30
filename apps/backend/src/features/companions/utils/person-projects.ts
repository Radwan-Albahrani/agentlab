// The project the owner gave a person: kept in the companion's settings under person_projects (an id as `access` holds
// it -> the project's folder), and read through every account the owner's people list joins into that person.
import { isRecord } from '@agentlab/platform/utils/json';
import { errorText } from '@agentlab/core/text-rules';
import { chat } from '@/features/channels/index.ts';
import { config, isOwner, log } from '@/core/companion-config.ts';
import { label, projectCalled, type Project } from './project-names.ts';

const KEY = 'person_projects';

export const nameOf = (uid: string): string => (chat.attached(uid) ? chat.name(uid) : uid);

export function projectsByPerson(): Record<string, string> {
  const kept = config.stored(KEY);
  if (!isRecord(kept)) return {};
  return Object.fromEntries(Object.entries(kept).filter((e): e is [string, string] => typeof e[1] === 'string'));
}

// Every id of the person `uid` is one of, itself first; only itself when nobody is linked or the list does not answer.
export async function identitiesOf(uid: string): Promise<string[]> {
  const list = chat.people();
  const ref = list?.ref(uid);
  if (!list || !ref) return [uid];
  try {
    const { matches } = await list.resolve({ name: ref.id, own: ref.channel, on: chat.appOf(uid), prefer: [ref] });
    const person =
      matches.find((m) => m.apps.some((a) => a.channel === ref.channel && a.id === ref.id)) ??
      (matches.length === 1 ? matches[0] : undefined);
    return [...new Set([uid, ...(person?.apps.map((a) => list.uid(a)) ?? [])])];
  } catch (error) {
    log.warn('the people list did not answer:', errorText(error));
    return [uid];
  }
}

export async function projectOf(uid: string): Promise<string> {
  const kept = projectsByPerson();
  if (!Object.keys(kept).length) return '';
  const id = (await identitiesOf(uid)).find((i) => kept[i]);
  return (id && kept[id]) || '';
}

// Gives the person `uid` this project ('' takes it back), replacing what any of their accounts had.
export async function setProject(uid: string, root: string): Promise<void> {
  const ids = new Set(await identitiesOf(uid));
  const others = Object.entries(projectsByPerson()).filter(([id]) => !ids.has(id));
  config.setSettings({ [KEY]: Object.fromEntries(root ? [...others, [uid, root]] : others) });
}

// Gives the person the project called `wanted` ('auto' takes theirs back) -> whether it was done, and what to say.
export async function give(
  uid: string,
  wanted: string,
  all: readonly Project[],
): Promise<{ ok: boolean; said: string }> {
  const name = nameOf(uid);
  if (['auto', 'automatic'].includes(wanted.toLowerCase())) {
    await setProject(uid, '');
    return { ok: true, said: `${name}'s requests are automatic again.` };
  }
  const found = projectCalled(wanted, all);
  if ('why' in found) return { ok: false, said: found.why };
  await setProject(uid, found.hit.root);
  const access = new Set(config.accessList());
  const can = (await identitiesOf(uid)).some((id) => access.has(id));
  const said = `${name}'s requests now open in ${label(found.hit, all)}.`;
  return { ok: true, said: can ? said : `${said} ${name} can't ask me for things yet.` };
}

// The person a name or id means: someone who may ask before anyone else of that name.
export async function personNamed(who: string): Promise<{ uid: string } | { why: string }> {
  const text = who.trim().replace(/^@(?=.)/, '');
  const owners = { why: 'That is you: a project is set for someone else’s requests.' };
  if (isOwner(text)) return owners;
  const access = config.accessList();
  if (access.includes(text) || text in projectsByPerson()) return { uid: text };
  // each person of that name, as the ids they go by
  let found: string[][] = [];
  const whys: string[] = [];
  const list = chat.people();
  if (list) {
    try {
      const prefer = access.flatMap((id) => list.ref(id) ?? []);
      const { matches } = await list.resolve({ name: text, own: null, on: null, prefer });
      found = matches.map((m) => m.apps.map((a) => list.uid(a))).filter((ids) => ids.length);
    } catch (error) {
      log.warn('the people list did not answer:', errorText(error));
    }
  }
  if (!found.length) {
    for (const app of chat.apps()) {
      const [id, why] = chat.findUserIn(app, text, access);
      if (id) found.push([id]);
      // the app's words for "several" speak of a post's "to"
      else whys.push(why.replace('Write the id of the one you mean as "to".', 'Say which by their id.'));
    }
  }
  const may = found.filter((ids) => ids.some((id) => access.includes(id)));
  const hits = (may.length ? may : found).map((ids) => ids.find((id) => access.includes(id)) ?? ids[0] ?? '');
  const [uid] = hits;
  if (!uid) return { why: whys.join(' ') || `Nobody I know is called "${text}".` };
  if (hits.length > 1) {
    const each = hits.map((id) => `${nameOf(id)} (${chat.appLabel(chat.appOf(id))}: ${id})`);
    return { why: `Several people are called "${text}": ${each.join(', ')}. Say which by their id.` };
  }
  return isOwner(uid) ? owners : { uid };
}

// What the routing asks (chats' projects.configure).
export async function assigned(asker: string): Promise<{ root: string; name: string } | null> {
  const root = await projectOf(asker);
  return root ? { root, name: chat.name(asker) } : null;
}
