// What a work project is called, for whoever gives a person one: the owner in a chat, in the hub, or through the agent.
import { basename, relative } from 'node:path';
import type { projects } from '@/features/chats/index.ts';

export type Project = Awaited<ReturnType<typeof projects.list>>[number];

// Its title, its folder or that folder's name, or its repository's ("owner/name" or the name).
function calledAs(p: Project): string[] {
  const repos = [...(p.repos ?? [])].flatMap((r) => [r, r.slice(r.indexOf('/') + 1)]);
  return [p.title, p.root, basename(p.root), ...repos].map((n) => n.toLowerCase());
}

// Its title, with its folder where another project has the same one.
export function label(p: Project, all: readonly Project[]): string {
  const title = p.title || basename(p.root);
  const twin = all.some((o) => o !== p && (o.title || basename(o.root)) === title);
  return twin ? `${title} (${relative('/workspace', p.root)})` : title;
}

export const titles = (of: readonly Project[], all: readonly Project[]): string =>
  of
    .map((p) => label(p, all))
    .sort((a, b) => a.localeCompare(b))
    .join(', ');

// The one project `wanted` means, or why none is.
export function projectCalled(wanted: string, all: readonly Project[]): { hit: Project } | { why: string } {
  const exact = all.find((p) => p.root === wanted);
  if (exact) return { hit: exact };
  const word = wanted.toLowerCase().replace(/(?<=.)\/+$/, '');
  const hits = all.filter((p) => calledAs(p).includes(word));
  const hit = hits[0];
  if (!hit) return { why: `No project is called "${wanted}". Projects: ${titles(all, all)}.` };
  if (hits.length > 1) return { why: `"${wanted}" fits several projects: ${titles(hits, all)}. Say it by its title.` };
  return { hit };
}
