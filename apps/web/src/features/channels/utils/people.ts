import type { PersonApp, PersonRow, Suggestion } from '@agentlab/core/hub-people';
import { chatApp } from '@/shared/utils/companion';

const digits = (text: string): string => text.replaceAll(/\D/g, '');

/** Is `q` part of what this app's identity is called, or its handle, or its number? */
const matchesApp = (a: PersonApp, q: string, d: string): boolean =>
  a.name.toLowerCase().includes(q) ||
  a.handle.toLowerCase().includes(q) ||
  (d.length >= 3 && digits(a.phone).includes(d)) ||
  chatApp(a.app).name.toLowerCase().includes(q);

/** A person is found by any of their names, handles, numbers or apps, ignoring case. */
export function matchesPerson(p: PersonRow, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const d = digits(q);
  return p.name.toLowerCase().includes(q) || p.apps.some((a) => matchesApp(a, q, d));
}

export const filterPeople = (people: PersonRow[], query: string): PersonRow[] =>
  people.filter((p) => matchesPerson(p, query));

export const filterSuggestions = (suggestions: Suggestion[], query: string): Suggestion[] =>
  suggestions.filter((s) => matchesPerson(s.a, query) || matchesPerson(s.b, query));

/** The apps a person is on, each once, in their order: "Slack · WhatsApp". */
export function appNames(p: PersonRow): string[] {
  return [...new Set(p.apps.map((a) => chatApp(a.app).name))];
}

/** How an identity joined its person, in words ('' for one that is alone). */
export const LINK_WORDS: Readonly<Record<PersonApp['link'], string>> = {
  '': '',
  certain: 'Phone or email',
  auto: 'Same name',
  owner: 'Linked by you',
};

/** How sure a person's apps being one is: the weakest of their links, '' for a person on one app. */
export function howLine(p: PersonRow): string {
  const links = new Set(p.apps.map((a) => a.link));
  if (p.apps.length < 2) return '';
  if (links.has('auto')) return LINK_WORDS.auto;
  if (links.has('certain')) return LINK_WORDS.certain;
  return links.has('owner') ? LINK_WORDS.owner : '';
}

/** Why the matcher thinks two people are one. */
export const REASON_WORDS: Readonly<Record<Suggestion['reason'], string>> = {
  partial: 'Similar name',
  differs: 'Same name, other number',
  'sent-on': 'You wrote to both',
  'answered-on': 'Answered on both',
};
