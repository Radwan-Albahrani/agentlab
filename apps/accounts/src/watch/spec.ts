// What a watch runs on, as Zod: the exploration's hand-over (watch.json): the PR's claims, each monitor (one connected
// MCP server's tool, its arguments with the time window as placeholders the code fills, and how to read a number out of
// the answer), and how the repository's production deploys show; and the agent's memory of what the owner approved
// before (release signals per repository, tools), so a later watch asks only about something new.
import { CLAIM_KINDS, MAX_HOURS } from '@agentlab/contracts/watch';
import { z } from 'zod';

export const MAX_MONITORS = 12;
export const MAX_CLAIMS = 6;

// Where a value is in a parsed answer: keys and list indexes, e.g. ["results", 0, "values", "count()"].
export const Path = z
  .array(z.union([z.string().min(1), z.number().int().min(0)]))
  .min(1)
  .max(8);
export type Path = z.output<typeof Path>;

// How a number comes out of a tool's answer: the rows (a list), then their count, the sum of a value in each, or a value
// as it is; `by` splits it per group (a new group is a new signature). Without rows, `value` is read from the root.
export const Read = z
  .object({
    format: z.enum(['json', 'csv']).default('json'), // csv: the first table in the answer's text
    rows: Path.optional(),
    value: Path.optional(),
    by: Path.optional(),
    op: z.enum(['count', 'sum', 'value']),
    samples: Path.optional(), // a value's sample count (the events behind a p95), from the root
    link: Path.optional(), // a link in the answer (to the query or the issue), for notices
  })
  .refine((r) => r.op === 'count' || r.value !== undefined, { message: 'sum and value need `value`' })
  .refine((r) => r.by === undefined || r.rows !== undefined || r.format === 'csv', { message: '`by` needs `rows`' })
  .refine((r) => r.op !== 'count' || r.rows !== undefined || r.format === 'csv', { message: 'count needs `rows`' });
export type Read = z.output<typeof Read>;

// When a reading is unusual: any (something where there usually is nothing), ratio (factor x the usual, and at least
// `min`, so a quiet service doesn't fire on 1 against 0), absolute (above a number).
export const Rule = z.discriminatedUnion('type', [
  z.object({ type: z.literal('any') }),
  z.object({ type: z.literal('ratio'), factor: z.number().min(1.1).max(100), min: z.number().int().min(1).default(5) }),
  z.object({ type: z.literal('absolute'), above: z.number().min(0) }),
]);
export type Rule = z.output<typeof Rule>;

const Id = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);

// A claim's monitor measures it: the measure (a performance claim's p95, a fix claim's error), a feature's uses (its
// path seen in production, succeeding) and its errors (failures on that path, by error).
export const ROLES = ['measure', 'uses', 'errors'] as const;
export type Role = (typeof ROLES)[number];

export const Monitor = z
  .object({
    id: Id,
    title: z.string().min(1).max(120), // what it watches, in words: "payment_failed events"
    why: z.string().max(500).default(''), // the part of the diff it covers
    server: z.string().min(1), // a connector of this agent
    tool: z.string().min(1),
    args: z.record(z.string(), z.unknown()),
    read: Read,
    claim: z.string().default(''), // the claim it measures; '' watches for something new breaking
    role: z.enum(ROLES).default('measure'),
    rule: Rule.optional(), // when a "did it break anything" monitor fires
    maybeNotThisPr: z.boolean().default(false), // a catch-all: the service's errors as a whole
  })
  .refine((m) => m.claim !== '' || m.rule !== undefined, { message: 'a monitor with no claim needs a `rule`' });
export type Monitor = z.output<typeof Monitor>;

// What the PR says it does, from its title, description, linked issue and diff, as an outcome production can show.
export const Claim = z.object({
  id: Id,
  kind: z.enum(CLAIM_KINDS),
  text: z.string().min(1).max(200), // "speeds up the board query", "adds the gift-card balance check"
  unit: z.string().max(12).default(''), // the measure's unit: "ms"
  drop: z.number().min(5).max(95).default(20), // performance: the % the measure must drop by
  samples: z.number().int().min(1).max(100_000).default(30), // performance: events needed; feature: uses needed
  cannot_observe: z.string().max(300).default(''), // nothing connected can show it: why, plainly
});
export type Claim = z.output<typeof Claim>;

// How production deploys of a repository show: through the agent's GitHub sign-in, or a connected tool that lists them.
export const ReleaseSignal = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('github-deployment'), environment: z.string().min(1).default('production') }),
  z.object({ kind: z.literal('workflow'), workflow: z.string().min(1), branch: z.string().min(1).default('main') }),
  z.object({ kind: z.literal('github-release') }),
  z.object({ kind: z.literal('tag'), prefix: z.string().default('') }),
  z.object({
    kind: z.literal('mcp'),
    server: z.string().min(1),
    tool: z.string().min(1),
    args: z.record(z.string(), z.unknown()).default({}),
    rows: Path, // the list of deploys, newest first
    sha: Path, // in each: the commit it deployed
    at: Path, // in each: when it finished (ISO or epoch)
  }),
]);
export type ReleaseSignal = z.output<typeof ReleaseSignal>;

// How a watch knows its PR is live: the signal that worked last for this repository (a cache: it approves nothing; a
// tool it calls is trusted as any other, store.ts approvedTool).
export const RepoConfig = z.object({
  release: ReleaseSignal,
  hours: z.number().min(1).max(MAX_HOURS).default(4),
  learned: z.string().max(4000).default(''), // the exploration's notes, read by the next watch on this repo
});
export type RepoConfig = z.output<typeof RepoConfig>;

// watch.json, the exploration chat's hand-over.
export const Handover = z.object({
  claims: z.array(Claim).max(MAX_CLAIMS).default([]),
  monitors: z.array(Monitor).max(MAX_MONITORS).default([]),
  no_signal: z.array(z.string().max(300)).max(20).default([]), // parts of the diff with no log or error signal
  learned: z.string().max(4000).default(''),
  release: ReleaseSignal.optional(), // how production deploys show, for a repository with no approved signal yet
  cannot_see: z.string().max(500).default(''), // nothing connected can see production: what it looked at
});
export type Handover = z.output<typeof Handover>;

// investigate.json: why a claim was not confirmed, and a follow-up when there's a clear one.
export const Investigation = z.object({
  summary: z.string().min(1).max(2000),
  follow_up: z.string().max(500).default(''),
});

// triage.json, a wake's hand-over.
export const Triage = z.object({
  verdict: z.enum(['ours', 'not_ours', 'noise']),
  summary: z.string().min(1).max(2000), // what broke and why, in two or three sentences
  tune: z.object({ factor: z.number().min(1.1).max(100).optional(), mute: z.boolean().optional() }).optional(), // noise: how to stop it firing again
});
export type Triage = z.output<typeof Triage>;

// fix.json, the fix's hand-over: the draft PR it opened.
export const FixHandover = z.object({
  pr: z.object({ repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/), number: z.number().int().positive(), url: z.string() }),
});

// The time window, as the placeholders a monitor's arguments use.
export interface Window {
  from: number; // epoch s
  to: number;
}

const PLACEHOLDER = /\{\{(start|end|start_s|end_s|start_ms|end_ms|minutes|hours)\}\}/g;
const ABSOLUTE = /\{\{(start|end|start_s|end_s|start_ms|end_ms)\}\}/;
const NUMERIC = new Set(['start_s', 'end_s', 'start_ms', 'end_ms', 'minutes', 'hours']);

function value(name: string, w: Window): string | number {
  const minutes = Math.max(1, Math.ceil((w.to - w.from) / 60));
  switch (name) {
    case 'start':
      return new Date(w.from * 1000).toISOString();
    case 'end':
      return new Date(w.to * 1000).toISOString();
    case 'start_s':
      return Math.floor(w.from);
    case 'end_s':
      return Math.floor(w.to);
    case 'start_ms':
      return Math.floor(w.from * 1000);
    case 'end_ms':
      return Math.floor(w.to * 1000);
    case 'minutes':
      return minutes;
    default:
      return Math.max(1, Math.ceil(minutes / 60));
  }
}

// The arguments with the window filled in; a string that is one numeric placeholder becomes the number.
export function fill(args: unknown, w: Window): unknown {
  if (typeof args === 'string') {
    const whole = /^\{\{(\w+)\}\}$/.exec(args)?.[1];
    if (whole && NUMERIC.has(whole)) return value(whole, w);
    return args.replace(PLACEHOLDER, (_m, name: string) => String(value(name, w)));
  }
  if (Array.isArray(args)) return args.map((a) => fill(a, w));
  if (args && typeof args === 'object')
    return Object.fromEntries(Object.entries(args).map(([k, v]) => [k, fill(v, w)]));
  return args;
}

function strings(args: unknown): string[] {
  if (typeof args === 'string') return [args];
  if (Array.isArray(args)) return args.flatMap(strings);
  if (args && typeof args === 'object') return Object.values(args).flatMap(strings);
  return [];
}

// Whether the arguments carry the window at all (a monitor that doesn't would read all time).
export function windowed(args: unknown): boolean {
  return strings(args).some((s) => new RegExp(PLACEHOLDER.source).test(s));
}

// A call a plan asks the owner for: a tool not marked read-only, with the argument template code would send it.
export interface Ask {
  server: string;
  tool: string;
  args: Record<string, unknown>;
}

// The same JSON whatever order its keys came in.
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object')
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return v === undefined ? 'null' : JSON.stringify(v);
}

// An approval's key: the repository, the tool and its exact arguments, so approving one call approves no other.
export function askKey(repo: string, a: Ask): string {
  const hash = new Bun.CryptoHasher('sha256').update(canonical(a.args)).digest('hex').slice(0, 16);
  return `${repo} ${a.server}/${a.tool} ${hash}`;
}

// What an Allow was shown: a hash of the repository and every exact call it asks for, whatever their order.
export function asksSeen(repo: string, asks: Ask[]): string {
  const calls = asks.map((a) => canonical({ server: a.server, tool: a.tool, args: a.args })).sort();
  return new Bun.CryptoHasher('sha256').update(canonical({ repo, calls })).digest('hex').slice(0, 32);
}

// Whether the window can be placed in the past ({{start}}, {{end}}, ...), not only "the last N minutes".
export function absolute(args: unknown): boolean {
  return strings(args).some((s) => ABSOLUTE.test(s));
}
