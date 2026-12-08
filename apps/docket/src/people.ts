// The cluster's people as Docket knows them: agent owners and admins, each with an @handle (the address's name unless
// taken; their own choice once they set one) and a display name. Docket has no accounts of its own.
import { HANDLE } from '@agentlab/core/docket-model';
import { eq, sql } from 'drizzle-orm';
import { DocketError, type Ctx } from './ctx.ts';
import { boards, people } from './db/schema.ts';

export type PersonRow = typeof people.$inferSelect;

export function emailsOf(ctx: Ctx): string[] {
  const c = ctx.cluster();
  const all = [...c.agents.map((a) => a.owner), ...c.auth.admins].map((e) => e.trim().toLowerCase()).filter(Boolean);
  return [...new Set(all)].sort();
}

function baseHandle(email: string): string {
  const name = (email.split('@')[0] ?? '').toLowerCase().replace(/[^a-z0-9_-]/g, '');
  const handle = /^[a-z]/.test(name) ? name.slice(0, 26) : `p${name}`.slice(0, 26);
  return HANDLE.test(handle) ? handle : 'person';
}

function nameOf(email: string): string {
  const local = email.split('@')[0] ?? email;
  return local.replace(/[._-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

const synced = new WeakMap<object, string>(); // per database: the people it was last brought up to date with

// Adds the cluster's new people (with a free handle each); people who left keep their row, so history reads well.
export function syncPeople(ctx: Ctx): void {
  const emails = emailsOf(ctx);
  const stamp = emails.join(',');
  if (synced.get(ctx.db) === stamp) return;
  const known = new Set(
    ctx.db
      .select({ email: people.email })
      .from(people)
      .all()
      .map((r) => r.email),
  );
  const taken = new Set(
    ctx.db
      .select({ handle: people.handle })
      .from(people)
      .all()
      .map((r) => r.handle),
  );
  for (const email of emails) {
    if (known.has(email)) continue;
    const base = baseHandle(email);
    let handle = base;
    for (let n = 2; taken.has(handle); n++) handle = `${base}${n}`;
    taken.add(handle);
    ctx.db
      .insert(people)
      .values({ email, handle, name: nameOf(email) })
      .run();
  }
  synced.set(ctx.db, stamp);
}

// The person's own name in Linear, from a board they connected with their key ('' : none).
function linearName(ctx: Ctx, email: string): string {
  const rows = ctx.db
    .select({ linear: boards.linear })
    .from(boards)
    .where(sql`lower(json_extract(${boards.linear}, '$.by')) = ${email}`)
    .all();
  return rows.map((r) => r.linear.me?.name.trim() ?? '').find(Boolean) ?? '';
}

// A person goes by the name they chose; until they choose one, by their name in Linear when they connected a board
// with their key, else by the name the hub has for them (from their address). Never by their handle.
function shown(ctx: Ctx, row: PersonRow | undefined): PersonRow | undefined {
  if (!row || row.name !== nameOf(row.email)) return row;
  const linear = linearName(ctx, row.email);
  return linear ? { ...row, name: linear } : row;
}

export function person(ctx: Ctx, email: string): PersonRow | undefined {
  syncPeople(ctx);
  return shown(ctx, ctx.db.select().from(people).where(eq(people.email, email.toLowerCase())).get());
}

// Whoever holds the handle, also someone who left the cluster (their row keeps it, so nobody else takes it).
function holder(ctx: Ctx, handle: string): PersonRow | undefined {
  syncPeople(ctx);
  return ctx.db.select().from(people).where(eq(people.handle, handle.toLowerCase())).get();
}

// One of the cluster's people now by their handle; someone who left is nobody to mention or assign.
export function byHandle(ctx: Ctx, handle: string): PersonRow | undefined {
  const row = holder(ctx, handle);
  return row && inCluster(ctx, row.email) ? shown(ctx, row) : undefined;
}

// Whether `email` is one of the cluster's people now (an agent owner or an admin).
export function inCluster(ctx: Ctx, email: string): boolean {
  return emailsOf(ctx).includes(email.toLowerCase());
}

export function displayName(ctx: Ctx, email: string): string {
  return person(ctx, email)?.name ?? email;
}

// The person's own handle and name; a handle is unique and never an agent's id or one of their companions'.
export function setHandle(ctx: Ctx, email: string, handle: string, name?: string): PersonRow {
  syncPeople(ctx);
  const me = ctx.db.select().from(people).where(eq(people.email, email.toLowerCase())).get(); // as stored, not shown
  if (!me) throw new DocketError('You are not one of this cluster’s people.', 403);
  const wanted = handle.trim().replace(/^@/, '').toLowerCase();
  if (!HANDLE.test(wanted))
    throw new DocketError('A handle is 2 to 30 letters, digits, - or _, starting with a letter.');
  const other = holder(ctx, wanted);
  if ((other && other.email !== me.email) || ctx.cluster().agents.some((a) => a.id === wanted && a.owner !== email)) {
    throw new DocketError(`@${wanted} is taken.`);
  }
  const display = name === undefined ? me.name : name.trim().replace(/\s+/g, ' ') || me.name;
  ctx.db.update(people).set({ handle: wanted, name: display, handleSet: true }).where(eq(people.email, me.email)).run();
  return { ...me, handle: wanted, name: display, handleSet: true };
}
