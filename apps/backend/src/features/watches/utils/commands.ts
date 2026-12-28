// A step's command is kept only when the pull request or the repository writes it: triage reads logs anybody can write
// into, and the owner runs the command on production.
import { repoFolder } from '@agentlab/core/docket-repo';
import { pulls, viewed } from '@/features/github/index.ts';
import type { Workspace } from '../../workspace/index.ts';
import { prInfo, type Gh } from './release.ts';

export const UNWRITTEN = 'Its command isn’t written in the pull request, so it isn’t shown';

const flat = (line: string) => line.replace(/\s+/g, ' ').trim();

// Before it: the line's start (or a diff's mark), a space, a quote or a bracket, never a variable set for it.
const starts = (before: string) => /(^|^[+-]|[\s"'`([>:])$/.test(before) && !/(^|\s)\w+=\S* ?$/.test(before);
// After it: the line's end, a quote, a bracket or punctuation, never more of its word, a flag or a continued line.
const ends = (after: string) => /^($|[\s"'`)\]<]|[.,;:!?](\s|$))/.test(after) && !/^ ?(-|\\$)/.test(after);

// Whether a line of `text` writes the command whole, runs of spaces counting as one.
export function writes(text: string, command: string): boolean {
  const want = flat(command);
  if (!want) return false;
  return text.split('\n').some((raw) => {
    const line = flat(raw);
    for (let at = line.indexOf(want); at >= 0; at = line.indexOf(want, at + 1))
      if (starts(line.slice(0, at)) && ends(line.slice(at + want.length))) return true;
    return false;
  });
}

interface Sources {
  gh: Gh;
  workspace: Workspace;
}

interface Pull {
  repo: string;
  number: number;
  context: { mergeSha: string };
}

async function describedIn(gh: Gh, w: Pull): Promise<string> {
  const r = await gh(pulls.view(w, ['body']));
  const body = r.code ? '' : viewed(r.out)?.['body'];
  return typeof body === 'string' ? body : '';
}

async function changedIn(gh: Gh, w: Pull): Promise<string> {
  const r = await gh(pulls.diff(w));
  return r.code ? '' : r.out;
}

// The repository's files at the merge commit (the PR's head before the merge) that hold the command's longest word.
async function filesOf(d: Sources, w: Pull, command: string): Promise<string[]> {
  const folder = repoFolder(w.repo, await d.workspace.repos());
  if (!folder) return [];
  let sha = w.context.mergeSha;
  if (!sha) {
    const pr = await prInfo(d.gh, w.repo, w.number);
    sha = pr.mergeSha || pr.head;
  }
  const word = flat(command)
    .split(' ')
    .toSorted((a, b) => b.length - a.length)[0];
  return word && /^\w+$/.test(sha) ? d.workspace.holding(folder, sha, word) : [];
}

// Looks for one command: the PR's description, its diff, then the repository. A look that fails finds nothing.
export function commandCheck(d: Sources, w: Pull): (command: string) => Promise<boolean> {
  let body: Promise<string> | undefined;
  let diff: Promise<string> | undefined;
  return async (command) => {
    try {
      if (writes(await (body ??= describedIn(d.gh, w)), command)) return true;
      if (writes(await (diff ??= changedIn(d.gh, w)), command)) return true;
      return (await filesOf(d, w, command)).some((file) => writes(file, command));
    } catch {
      return false;
    }
  };
}

const literal = (word: string) => word.replace(/[$()*+.?[\\\]^{|}]/g, String.raw`\$&`);

// The step as it may be kept: a command nobody wrote is taken off it, out of its text too.
export async function vetted<S extends { text: string; command: string }>(
  step: S,
  known: ReadonlySet<string>,
  check: (command: string) => Promise<boolean>,
): Promise<{ step: S; unwritten: boolean }> {
  if (!step.command || known.has(step.command) || (await check(step.command))) return { step, unwritten: false };
  const said = flat(step.command)
    .split(' ')
    .map(literal)
    .join(String.raw`\s+`);
  const text = step.text.replace(new RegExp(`[\`"']?${said}[\`"']?`, 'g'), 'the command');
  return { step: { ...step, text, command: '' }, unwritten: true };
}
