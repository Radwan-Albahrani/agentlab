// The project the owner gave a person: kept in the companion's settings under person_projects (an id as `access` holds
// it -> the project's folder), and read through every account the owner's people list joins into that person.
import { isRecord } from '@agentlab/platform/utils/json';
import { errorText } from '@agentlab/core/text-rules';
import { chat } from '@/features/channels/index.ts';
import { config, log } from '@/core/companion-config.ts';

const KEY = 'person_projects';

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

// What the routing asks (chats' projects.configure).
export async function assigned(asker: string): Promise<{ root: string; name: string } | null> {
  const root = await projectOf(asker);
  return root ? { root, name: chat.name(asker) } : null;
}
