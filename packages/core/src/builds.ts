// Shared builds' contracts. The `shared-build` command calls its Accounts app, which calls Docket over the agent link
// (buildCalls, part of docket-link's toDocket); Docket then moves the bytes over its own connection to the agent's door.
import { z } from 'zod';
import { BUILD_KEY, BUILD_REPO, BUILD_SHARES } from './build-rules.ts';
import { call } from './rpc.ts';

export const BuildShareSchema = z.enum(BUILD_SHARES);

const Repo = z.string().regex(BUILD_REPO, 'a repository is owner/name, lower case');
const Key = z.string().regex(BUILD_KEY, 'a key is 40 to 128 lowercase hex characters');
const Holder = z.string().max(100); // the chat asking ('' : none), so another chat of the same agent sees a claim
const Ticket = z.string().regex(/^[0-9a-f]{32}$/);
const Sha = z.string().regex(/^[0-9a-f]{64}$/);
const Ref = z.object({ repo: Repo, key: Key });

export const Build = z.object({
  repo: z.string(),
  key: z.string(),
  name: z.string(),
  size: z.number(),
  agent: z.string(),
  note: z.string(),
  madeMs: z.number(),
  usedMs: z.number(),
});
export type Build = z.infer<typeof Build>;

// What a lookup says. `person` names another person only ("everyone"), never anything under "person".
export const Looked = z.object({
  state: z.enum(['off', 'found', 'missing', 'building']),
  claimed: z.boolean().default(false), // missing: the claim is the asker's now
  agent: z.string().optional(),
  person: z.string().optional(),
  sinceMs: z.number().optional(),
  name: z.string().optional(),
  size: z.number().optional(),
  sha256: z.string().optional(),
  note: z.string().optional(),
});
export type Looked = z.infer<typeof Looked>;

const Offer = z.object({ state: z.enum(['off', 'exists', 'wanted', 'stored']) });
const Released = z.object({ state: z.enum(['off', 'done']), found: z.boolean() });
const Listed = z.object({ state: z.enum(['off', 'done']), builds: z.array(Build) });

export const buildCalls = {
  // found: Docket sends the file to the door's `ticket`
  buildGet: call({
    method: 'POST',
    path: 'builds/get',
    input: Ref.extend({ claim: z.boolean(), holder: Holder, ticket: Ticket }),
    output: Looked,
  }),
  // wanted: Docket takes the file from the door's `ticket`, then says there how it went
  buildPut: call({
    method: 'POST',
    path: 'builds/put',
    input: Ref.extend({
      name: z.string().max(200),
      size: z.number().int().positive(),
      sha256: Sha,
      note: z.string().max(1000),
      ticket: Ticket,
    }),
    output: Offer,
  }),
  buildRelease: call({ method: 'POST', path: 'builds/release', input: Ref, output: Released }),
  buildDrop: call({ method: 'POST', path: 'builds/drop', input: Ref, output: Released }),
  buildList: call({ method: 'POST', path: 'builds/list', input: z.object({}), output: Listed }),
} as const;

// The door's paths on the agent's Accounts app, opened with the link key alone.
export const BUILD_DOOR = '/api/docket/builds';
export const buildDoor = (ticket: string): string => `${BUILD_DOOR}/${ticket}`;
// how a put went: stored, or somebody's earlier one was there first
export const DoorResult = z.object({
  ok: z.boolean(),
  error: z.string().default(''),
  state: z.enum(['stored', 'exists']).default('stored'),
});
export type DoorResult = z.infer<typeof DoorResult>;

// The command's routes on its Accounts app (loopback, the Accounts key). Paths are absolute, on the agent's disk.
export const agentBuilds = {
  get: call({
    method: 'POST',
    path: '/api/builds/get',
    input: Ref.extend({ out: z.string().startsWith('/'), claim: z.boolean(), holder: Holder }),
    output: Looked,
  }),
  put: call({
    method: 'POST',
    path: '/api/builds/put',
    input: Ref.extend({ file: z.string().startsWith('/'), note: z.string().max(1000) }),
    output: Offer,
  }),
  release: call({ method: 'POST', path: '/api/builds/release', input: Ref, output: Released }),
  drop: call({ method: 'POST', path: '/api/builds/drop', input: Ref, output: Released }),
  list: call({ method: 'POST', path: '/api/builds/list', input: z.object({}), output: Listed }),
} as const;
