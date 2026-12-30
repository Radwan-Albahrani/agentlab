// What `shared-build <args>` reads and prints.
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { BUILD_KEY, BUILD_REPO } from '@agentlab/core/build-rules';
import type { Build, Looked } from '@agentlab/core/builds';
import { bytesText } from '@agentlab/core/size-rules';

// the command's exit codes
export const EXIT = { ok: 0, error: 1, missing: 3, building: 4, off: 5 } as const;
export const POLL_MS = 15_000; // how often --wait looks again

export const USAGE = `shared-build: a finished build one of your agents handed in, instead of building it again

  shared-build get <key> -o <file> [--claim] [--wait <minutes>]   fetch it; --claim: missing, it is yours to build
  shared-build put <key> <file> [--note "<text>"]                 hand in what you built
  shared-build release <key>                                      give your claim back
  shared-build drop <key>                                         remove it
  shared-build list                                               what your person's agents have
  shared-build run <name> -- <command...>                         a long build that restarts don't stop (run help)

<key> is a hash (40 to 128 lowercase hex characters) of everything that went into the build. --repo owner/name
is the repository it is for (by default the GitHub remote of this folder). --json prints one object.

exit codes: 0 found or stored, 3 not there (yours to build when --claim gave it), 4 being built by somebody else,
5 turned off by the admin, 1 an error (just build it yourself)`;

export type Asked =
  | { command: 'help' }
  | { command: 'list'; json: boolean }
  | { command: 'get'; key: string; repo: string; out: string; claim: boolean; wait: number; json: boolean }
  | { command: 'put'; key: string; repo: string; file: string; note: string; json: boolean }
  | { command: 'release' | 'drop'; key: string; repo: string; json: boolean };

// The request, or why the arguments make none. `repo` stays '' when the folder's remote is to be used.
export function askedOf(args: string[], cwd: string): Asked | { error: string } {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        output: { type: 'string', short: 'o' },
        repo: { type: 'string', default: '' },
        note: { type: 'string', default: '' },
        claim: { type: 'boolean', default: false },
        wait: { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  const { values, positionals } = parsed;
  const [command, key = '', file = '', ...more] = positionals;
  const { json, claim, note } = values;
  if (values.help || command === undefined || command === 'help') return { command: 'help' };
  if (command === 'list') return key ? { error: 'list takes no key' } : { command, json };
  if (command !== 'get' && command !== 'put' && command !== 'release' && command !== 'drop')
    return { error: `no command "${command}": run shared-build for help` };
  if (!BUILD_KEY.test(key)) return { error: 'a key is 40 to 128 lowercase hex characters' };
  const repo = values.repo.toLowerCase();
  if (repo && !BUILD_REPO.test(repo)) return { error: '--repo is owner/name' };
  if (more.length || (command !== 'put' && file)) return { error: `too many arguments for ${command}` };
  if (command === 'put')
    return file ? { command, key, repo, note, json, file: resolve(cwd, file) } : { error: 'put needs the file' };
  if (command !== 'get') return { command, key, repo, json };
  if (!values.output) return { error: 'get needs -o <file>' };
  const wait = values.wait === undefined ? 0 : Number(values.wait);
  if (!(wait >= 0 && wait <= 24 * 60)) return { error: '--wait is a number of minutes' };
  return { command, key, repo, claim, json, wait, out: resolve(cwd, values.output) };
}

const who = (l: { agent?: string | undefined; person?: string | undefined }): string =>
  l.person ? `an agent of ${l.person}` : (l.agent ?? 'another agent');

const clock = (ms: number): string => new Date(ms).toTimeString().slice(0, 5);

export function lookedSaid(l: Looked, repo: string, out: string): string {
  if (l.state === 'found') {
    const about = [bytesText(l.size ?? 0), l.note, `built by ${who(l)}`].filter(Boolean).join(', ');
    return `Got the ${repo} build (${about}): ${out}`;
  }
  if (l.state === 'building') return `Not there yet: ${who(l)} is building it since ${clock(l.sinceMs ?? 0)}.`;
  if (l.state === 'off') return 'Shared builds are turned off by the admin.';
  return l.claimed
    ? 'Not there: it is yours to build. Hand it in with `shared-build put` within 90 minutes.'
    : 'Not there.';
}

export function listSaid(builds: readonly Build[], now: number): string {
  if (!builds.length) return 'No shared builds yet.';
  return builds
    .map((b) => {
      const days = Math.floor((now - b.madeMs) / 86_400_000);
      const age = days ? `${days} d` : `${Math.floor((now - b.madeMs) / 3_600_000)} h`;
      return [b.repo, b.key.slice(0, 12), bytesText(b.size), age, b.agent, b.note].filter(Boolean).join('  ');
    })
    .join('\n');
}
