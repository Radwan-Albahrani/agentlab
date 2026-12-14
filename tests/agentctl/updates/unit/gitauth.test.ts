// [updates] git_auth = "admin": a private GitHub checkout is fetched with an admin's GitHub sign-in.
import { describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import type { RunOptions } from '#agentctl/src/core/util.ts';
import type { AgentsFolder, FolderHandle } from '#agentctl/src/features/agents/index.ts';
import {
  adminAgents,
  fetchArgs,
  ghToken,
  githubRepo,
  TOKEN_ENV,
} from '#agentctl/src/features/updates/utils/gitauth.ts';
import { quiet } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, type Answer } from '#tests/agentctl/support/layers.ts';
import { cluster, failureOf } from '#tests/agentctl/support/update-stack.ts';
import { updatesWith } from '#tests/agentctl/support/update-parts.ts';

// an agent's home on the test cluster
function homeOf(id: string): string {
  const a = cluster().agents.find((x) => x.id === id);
  if (!a) throw new Error(`no agent ${id}`);
  return `${a.path}/home`;
}

const HOSTS = `github.com:
    users:
        sara:
            oauth_token: gho_sara
    git_protocol: https
    user: sara
`;

describe('githubRepo', () => {
  test('reads owner/repo from https and ssh remotes', () => {
    expect(githubRepo('git@github.com:Melon-Digital/agentlab.git')).toBe('Melon-Digital/agentlab');
    expect(githubRepo('https://github.com/Radwan-Albahrani/agentlab.git')).toBe('Radwan-Albahrani/agentlab');
    expect(githubRepo('https://x-access-token@github.com/o/r')).toBe('o/r');
    expect(githubRepo('ssh://git@github.com/o/r.git\n')).toBe('o/r');
  });

  test('anything else is not a GitHub repository', () => {
    expect(githubRepo('https://gitlab.com/o/r.git')).toBeNull();
    expect(githubRepo('/srv/origin')).toBeNull();
    expect(githubRepo('')).toBeNull();
  });
});

describe('ghToken', () => {
  test("the active user's token, or the old single-user one", () => {
    expect(ghToken(HOSTS)).toBe('gho_sara');
    expect(ghToken('github.com:\n    oauth_token: gho_old\n    user: sara\n')).toBe('gho_old');
  });

  test('no sign-in, another host or a broken file is no token', () => {
    expect(ghToken(null)).toBeNull();
    expect(ghToken('')).toBeNull();
    expect(ghToken('gitlab.com:\n    oauth_token: x\n')).toBeNull();
    expect(ghToken('github.com:\n    users:\n        sara: {}\n    user: sara\n')).toBeNull();
    expect(ghToken('github.com: [')).toBeNull();
  });
});

describe('fetchArgs', () => {
  test('the token comes from the environment, never argv, and no other helper runs', () => {
    const args = fetchArgs('o/r', 'main');
    expect(args.slice(0, 2)).toEqual(['-c', 'credential.helper=']);
    expect(args[3]).toContain(`$${TOKEN_ENV}`);
    expect(args.slice(-2)).toEqual(['https://github.com/o/r.git', '+refs/heads/main:refs/remotes/origin/main']);
  });
});

describe('adminAgents', () => {
  test("only admins' agents", () => {
    expect(adminAgents(cluster()).map((a) => a.id)).toEqual(['sara']);
  });
});

describe('Pull with git_auth = "admin"', () => {
  // agent homes by agent home path: the hosts.yml in it, or null for no folder
  function folders(homes: Record<string, string | null>): AgentsFolder {
    return {
      within: (home: string, _rel: string, _create: boolean, use: (f: FolderHandle) => Effect.Effect<unknown>) => {
        const text = homes[home];
        if (text === undefined || text === null) return Effect.fail(new Error('no such folder'));
        return use({ read: () => Effect.succeed(text) } as unknown as FolderHandle);
      },
    } as unknown as AgentsFolder;
  }

  function pullWith(homes: Record<string, string | null>, fetchRc = 0, origin = 'git@github.com:o/r.git') {
    const calls: { cmd: string[]; opts: RunOptions }[] = [];
    const run = fakeRun((cmd, opts): Answer => {
      calls.push({ cmd, opts });
      const sub = cmd[3] === '-c' ? 'auth-fetch' : (cmd[3] ?? '');
      if (sub === 'remote') return [0, `${origin}\n`];
      if (sub === 'rev-parse' && cmd[4] === '--short') return [0, 'aaa'];
      if (sub === 'auth-fetch') return [fetchRc, fetchRc ? 'fatal: Authentication failed' : ''];
      return [0, ''];
    });
    const { command } = updatesWith({ util: { run }, agentFolders: folders(homes) });
    const cfg = cluster('/srv/agentlab', '\n[updates]\ngit_auth = "admin"\n');
    return { calls, pull: command.pull('main', cfg) };
  }

  test("fetches with the admin's token, passed in the environment only", async () => {
    const { calls, pull } = pullWith({ [homeOf('sara')]: HOSTS });
    await Effect.runPromise(pull);
    const fetch = calls.find((c) => c.cmd.includes('fetch'));
    expect(fetch?.cmd).toContain('https://github.com/o/r.git');
    expect(fetch?.cmd.join(' ')).not.toContain('gho_sara');
    expect(fetch?.opts.env?.[TOKEN_ENV]).toBe('gho_sara');
    expect(fetch?.opts.env?.['GIT_TERMINAL_PROMPT']).toBe('0');
    expect(calls.some((c) => c.cmd.join(' ').includes('fetch --quiet origin'))).toBe(false);
  });

  test('no admin signed in: the plain fetch, with a warning', async () => {
    quiet();
    const { calls, pull } = pullWith({});
    await Effect.runPromise(pull);
    expect(calls.some((c) => c.cmd.join(' ').includes('fetch --quiet origin main'))).toBe(true);
  });

  test("a non-admin's sign-in is never used", async () => {
    quiet();
    const { calls, pull } = pullWith({ [homeOf('omar')]: HOSTS });
    await Effect.runPromise(pull);
    expect(calls.some((c) => c.opts.env?.[TOKEN_ENV])).toBe(false);
  });

  test('a refused token fails the pull, naming whose sign-in it was', async () => {
    const { pull } = pullWith({ [homeOf('sara')]: HOSTS }, 128);
    const message = await failureOf(pull);
    expect(message).toContain("with sara's GitHub sign-in failed");
    expect(message).not.toContain('gho_sara');
  });

  test('without git_auth the plain fetch runs, and no agent is read', async () => {
    const run = fakeRun((cmd): Answer => (cmd[3] === 'rev-parse' && cmd[4] === '--short' ? [0, 'aaa'] : [0, '']));
    const { command } = updatesWith({ util: { run }, agentFolders: {} });
    await Effect.runPromise(command.pull('main', cluster()));
  });
});
