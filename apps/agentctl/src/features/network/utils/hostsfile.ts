// agentlab's marked block in /etc/hosts; apply only removes it now, nothing outside it is touched.
import { readText, writeIfChanged, type Plan } from '../../../utils/util.ts';

export const PATH = '/etc/hosts';
export const BEGIN = '# BEGIN agentlab (private names: cloudflared resolves them to the edge)';
export const END = '# END agentlab';

export function block(names: readonly string[]): string {
  return names.length ? `${[BEGIN, ...names.map((n) => `127.0.0.1 ${n}`), END].join('\n')}\n` : '';
}

// `text` with agentlab's block replaced by one for `names` (or removed when there are none)
export function merged(text: string, names: readonly string[]): string {
  let lines = text.split(/(?<=\n)/).filter((l) => l !== '');
  if (text.includes(BEGIN) && text.includes(END)) {
    const start = lines.findIndex((l) => l.startsWith(BEGIN));
    const end = lines.findIndex((l, i) => i > start && l.startsWith(END));
    lines = [...lines.slice(0, start), ...lines.slice(end + 1)];
  }
  let kept = lines.join('');
  if (kept && !kept.endsWith('\n')) kept += '\n';
  return kept + block(names);
}

export async function ensure(names: readonly string[], plan: Plan, path: string = PATH): Promise<void> {
  const text = readText(path) ?? '';
  const next = merged(text, names);
  if (next === text) return;
  if (plan.dry) {
    await plan.do(`point ${names.join(', ') || 'no names'} at the edge in ${path}`);
    return;
  }
  writeIfChanged(path, next, 0o644);
  await plan.do(`${path}: ${names.join(', ') || 'no names'} -> 127.0.0.1 (the edge)`);
}
