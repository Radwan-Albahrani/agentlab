// The owner's companions, one record each in ~/.config/agent/companions.json: a name, an @handle, a role and prompt,
// a model, its Docket tools, the agent's connectors it may use, and optionally its chat-app bot (`container`, whose
// apps the host keeps in ~/.agentlab/companions.json). Without a bot it is only T3 chats on this agent, asked by
// @mention on Docket. The hub, the `companion` command and the /companion skill all edit this one record here; its
// Docket part (handle, name, tools, bot) is what the Docket service is told.
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { HANDLE, TOOLS, Tool } from '@agentlab/docket';
import { MODELS, type Companion, type CompanionInput } from '@agentlab/contracts/accounts';
import type { Ctx } from './ctx.ts';
import { settings } from './codemode.ts';
import { isRecord, readJsonLoose, writeText } from './files.ts';
import { NAME as CONNECTOR } from './connectors.ts';

const CONTAINER = /^[a-z0-9][a-z0-9-]{0,28}[a-z0-9]$/; // a companion container's name
const HEX = /^#[0-9a-fA-F]{6}$/;

export class CompanionError extends Error {}

// A stored record over the defaults, so one written by an older version always loads.
const Stored = z.object({
  id: z.string().catch(''),
  name: z.string().catch(''),
  handle: z.string().catch(''),
  role: z.string().catch(''),
  prompt: z.string().catch(''),
  model: z.enum(MODELS).catch('default'),
  tools: z.array(z.string()).catch([]),
  connectors: z.array(z.string()).catch([]),
  color: z.string().catch('#5e6ad2'),
  container: z.string().catch(''),
  created: z.number().catch(0),
});

export function list(ctx: Ctx): Companion[] {
  const got = readJsonLoose(ctx.paths.companions);
  if (!Array.isArray(got)) return [];
  return got.filter(isRecord).map((row) => {
    const s = Stored.parse(row);
    return { ...s, tools: TOOLS.filter((t) => s.tools.includes(t)) };
  });
}

function write(ctx: Ctx, rows: Companion[]): void {
  writeText(ctx.paths.companions, `${JSON.stringify(rows, null, 1)}\n`);
}

export function find(ctx: Ctx, ref: string): Companion | undefined {
  const key = ref.toLowerCase();
  return list(ctx).find((c) => c.id === key || c.handle === key);
}

// The record of the companion whose bot is container `name`.
export function ofContainer(ctx: Ctx, name: string): Companion | undefined {
  return name ? list(ctx).find((c) => c.container === name) : undefined;
}

// How the owner is @mentioned: their address's name (radwan for radwan@...), or 'owner'.
export function ownerHandle(owner: string): string {
  const name = (owner.split('@')[0] ?? '').toLowerCase().replace(/[^a-z0-9_-]/g, '');
  return HANDLE.test(name) ? name : 'owner';
}

// Adds or changes a companion and returns it as kept. The handle is how it is @mentioned: unique, and never the
// agent's or the owner's.
export function save(ctx: Ctx, values: z.infer<typeof CompanionInput>): Companion {
  const rows = list(ctx);
  const old = values.id ? rows.find((c) => c.id === values.id) : undefined;
  if (values.id && !old) throw new CompanionError('No such companion.');
  const p: Companion = old ?? {
    ...Stored.parse({}),
    tools: [],
    id: randomBytes(6).toString('hex'),
    created: ctx.now(),
  };
  const name = (values.name ?? p.name).split(/\s+/).filter(Boolean).join(' ').slice(0, 40);
  const handle = (values.handle || p.handle || name)
    .toLowerCase()
    .replaceAll(' ', '-')
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 30);
  if (!name) throw new CompanionError('Give the companion a name.');
  if (!HANDLE.test(handle))
    throw new CompanionError('A handle is 2 to 30 letters, digits, - or _, starting with a letter.');
  const taken = new Set([
    ...rows.filter((c) => c.id !== p.id).map((c) => c.handle),
    ctx.env.agentId.toLowerCase(),
    ownerHandle(ctx.env.owner),
  ]);
  if (taken.has(handle)) throw new CompanionError(`@${handle} is taken.`);
  const tools = values.tools ?? p.tools;
  if (tools.some((t) => !Tool.safeParse(t).success)) throw new CompanionError('Unknown tool.');
  const connectors = values.connectors ?? p.connectors;
  if (!connectors.every((c) => CONNECTOR.test(c))) throw new CompanionError('Unknown connector.');
  const container = values.container ?? p.container;
  if (container && (!CONTAINER.test(container) || rows.some((c) => c.container === container && c.id !== p.id))) {
    throw new CompanionError('Not a companion bot of yours, or another companion has it.');
  }
  const model = values.model ?? p.model;
  if (model !== 'default' && model !== 'fast') throw new CompanionError('The model is default or fast.');
  const color = values.color ?? p.color;
  if (!HEX.test(color)) throw new CompanionError('Not a colour.');
  const kept: Companion = {
    ...p,
    name,
    handle,
    role: (values.role ?? p.role).split(/\s+/).filter(Boolean).join(' ').slice(0, 120),
    prompt: (values.prompt ?? p.prompt).slice(0, 8000),
    model,
    tools: TOOLS.filter((t) => tools.includes(t)),
    connectors: [...new Set(connectors)].sort(),
    color,
    container,
  };
  write(ctx, old ? rows.map((c) => (c.id === kept.id ? kept : c)) : [...rows, kept]);
  return kept;
}

export function remove(ctx: Ctx, id: string): void {
  const rows = list(ctx);
  if (!rows.some((c) => c.id === id)) throw new CompanionError('No such companion.');
  write(
    ctx,
    rows.filter((c) => c.id !== id),
  );
}

// The Docket tools of the agent's own chats (every tool until the owner narrows them).
export function ownTools(ctx: Ctx): Tool[] {
  const got = settings(ctx)['docket_tools'];
  if (!Array.isArray(got)) return [...TOOLS];
  return TOOLS.filter((t) => got.includes(t));
}

export function setOwnTools(ctx: Ctx, tools: string[]): void {
  if (tools.some((t) => !Tool.safeParse(t).success)) throw new CompanionError('Unknown tool.');
  const kept = TOOLS.filter((t) => tools.includes(t));
  writeText(ctx.paths.settings, JSON.stringify({ ...settings(ctx), docket_tools: kept }, null, 1));
}

// {container: its chat apps, home app first}, from the host's list of this agent's companion bots.
export function liveApps(ctx: Ctx): Record<string, string[]> {
  const read = readJsonLoose(ctx.paths.liveCompanions);
  const live: unknown = isRecord(read) ? read['companions'] : read;
  const out: Record<string, string[]> = {};
  for (const x of Array.isArray(live) ? (live as unknown[]) : []) {
    const name = isRecord(x) ? x['name'] : x;
    if (typeof name !== 'string' || !CONTAINER.test(name)) continue;
    const listed = isRecord(x) && Array.isArray(x['apps']) ? (x['apps'] as unknown[]) : [];
    const apps = listed.filter((a) => typeof a === 'string');
    out[name] = apps.length ? apps : ['slack'];
  }
  return out;
}

// Whether the owner has a companion bot on this agent, which can take a pull request as its GitHub App.
export function hasBot(ctx: Ctx): boolean {
  return Object.keys(liveApps(ctx)).length > 0;
}
