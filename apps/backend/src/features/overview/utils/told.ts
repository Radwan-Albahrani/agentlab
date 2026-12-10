// The names a viewer's tab is told for a change: `<upstream>:<topic>`, a person's inbox to that person alone, and the
// upstream's name alone when anything of it may have changed.
import type { Told } from '@/features/overview/types.ts';

export function screensOf(told: Told, email: string): string[] {
  if (!told.topic) return [told.upstream];
  if (told.topic === 'inbox') return told.id.toLowerCase() === email.toLowerCase() ? [`${told.upstream}:inbox`] : [];
  return [`${told.upstream}:${told.topic}`];
}
