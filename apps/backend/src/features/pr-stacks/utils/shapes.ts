// What GitHub answers about pull requests and stacks, cut down to what stacking reads.
import { z } from 'zod';

const Ref = z.object({
  ref: z.string(),
  sha: z.string(),
  repo: z.object({ full_name: z.string(), default_branch: z.string().optional() }).nullable(),
});

export const Pull = z.object({
  number: z.number(),
  state: z.string(),
  user: z.object({ login: z.string() }).nullable(),
  head: Ref,
  base: Ref,
});
export type Pull = z.infer<typeof Pull>;

// pull_requests run from the bottom to the top
export const Stack = z.object({ number: z.number(), pull_requests: z.array(z.object({ number: z.number() })) });
export type Stack = z.infer<typeof Stack>;

export interface Repo {
  host: string;
  name: string; // owner/repo
}

export const MAX_LAYERS = 30;

// Branches that live on: never a layer of a stack, and what they hold is nobody's own work.
export const LONG_LIVED = /^(main|master|trunk|develop|dev|next|staging|production|release([/-].*)?)$/;

const PULL_URL = /^https:\/\/([^/\s]+)\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)$/;

export function pullOf(url: string): (Repo & { number: number }) | undefined {
  const [, host, name, number] = PULL_URL.exec(url.trim()) ?? [];
  return host && name && number ? { host, name, number: Number(number) } : undefined;
}

// The repository a remote's URL names (https, ssh or scp-like).
export function repoOf(url: string): Repo | undefined {
  const [, host, name] =
    /^(?:[a-z+]+:\/\/(?:[^@/]*@)?|[^@/]*@)([^/:]+)(?::\d+\/|[/:])([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url) ?? [];
  return host && name ? { host, name } : undefined;
}
