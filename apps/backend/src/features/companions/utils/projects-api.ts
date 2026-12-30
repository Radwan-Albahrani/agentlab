// The people's projects as the hub shows and sets them, and as the owner's agent sets them.
import type { CompanionProjects } from '@agentlab/core/hub-companion';
import { projects } from '@/features/chats/index.ts';
import { errorText } from '@agentlab/core/text-rules';
import { config, log } from '@/core/companion-config.ts';
import { give, personNamed, projectOf, projectsByPerson } from './person-projects.ts';
import { label, type Project } from './project-names.ts';

type Answer<T> = { ok: true; value: T } | { ok: false; why: string };

async function work(): Promise<Answer<Project[]>> {
  try {
    return { ok: true, value: await projects.list() };
  } catch (error) {
    log.warn('projects unreadable:', errorText(error));
    return { ok: false, why: "I can't read your projects right now. Try again in a moment." };
  }
}

// The work projects by title, and the folder each person with one was given (a linked account's counts too).
export async function choices(): Promise<Answer<CompanionProjects>> {
  const all = await work();
  if (!all.ok) return all;
  const people: Record<string, string> = {};
  for (const id of new Set([...config.accessList(), ...Object.keys(projectsByPerson())])) {
    const root = await projectOf(id);
    if (root) people[id] = root;
  }
  const listed = all.value.map((p) => ({ root: p.root, title: label(p, all.value) }));
  return { ok: true, value: { projects: listed.sort((a, b) => a.title.localeCompare(b.title)), people } };
}

// `person` by name or id; `project` by title or path, or 'auto' -> what was done, or why not.
export async function choose(person: string, project: string): Promise<Answer<string>> {
  const all = await work();
  if (!all.ok) return all;
  const who = await personNamed(person);
  if ('why' in who) return { ok: false, why: who.why };
  const done = await give(who.uid, project.trim(), all.value);
  return done.ok ? { ok: true, value: done.said } : { ok: false, why: done.said };
}
