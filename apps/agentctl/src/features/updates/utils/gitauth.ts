// `[updates] git_auth = "admin"`: the update fetches a private GitHub checkout with an admin's GitHub sign-in, the one
// their agent keeps (gh's hosts.yml in its home), so the machine needs no deploy key or token of its own.
import type { AgentCfg, Cluster } from '@/core/config.ts';

// Where an agent's gh keeps its sign-in, inside its home (gh auth login --insecure-storage).
export const GH_DIR = '.config/gh';
export const GH_HOSTS = 'hosts.yml';
// The environment variable the one-off credential helper reads the token from: never argv, never a file.
export const TOKEN_ENV = 'AGENTLAB_GIT_TOKEN';

const GITHUB_REMOTE =
  /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/;

// "owner/repo" of a github.com remote (https or ssh), else null.
export function githubRepo(url: string): string | null {
  const m = GITHUB_REMOTE.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

// github.com's token in gh's hosts.yml (the active user's, or the one of the old single-user layout), else null.
export function ghToken(hostsYml: string | null): string | null {
  if (!hostsYml) return null;
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(hostsYml);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const host = (parsed as Record<string, unknown>)['github.com'];
  if (!host || typeof host !== 'object') return null;
  const h = host as Record<string, unknown>;
  const users = h['users'] && typeof h['users'] === 'object' ? (h['users'] as Record<string, unknown>) : {};
  const user = typeof h['user'] === 'string' ? users[h['user']] : undefined;
  const userToken = user && typeof user === 'object' ? (user as Record<string, unknown>)['oauth_token'] : undefined;
  for (const t of [h['oauth_token'], userToken]) {
    if (typeof t === 'string' && t.trim()) return t.trim();
  }
  return null;
}

// The agents whose GitHub sign-in may be used: those owned by an admin, admins in [auth] admins order.
export function adminAgents(cfg: Cluster): AgentCfg[] {
  return cfg.auth.admins.flatMap((admin) => cfg.agents.filter((a) => a.owner === admin));
}

// git's arguments for fetching `branch` of `repo` into origin/<branch> with the token in TOKEN_ENV: the one-off helper
// replaces any configured one, so nothing is stored.
export function fetchArgs(repo: string, branch: string): string[] {
  return [
    '-c',
    'credential.helper=',
    '-c',
    `credential.helper=!f() { echo username=x-access-token; echo "password=$${TOKEN_ENV}"; }; f`,
    'fetch',
    '--quiet',
    `https://github.com/${repo}.git`,
    `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
  ];
}
