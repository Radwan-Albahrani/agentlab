// channels.db rows to the contracts' shapes and back: a channel with its attachments, a WhatsApp link, a policy.
import { and, asc, eq, inArray } from 'drizzle-orm';
import { WhatsappLink, type Attachment, type Channel, type ChannelSetting, type Policy } from '@agentlab/core/channels';
import type { ChannelsDb } from '../../../../channels/utils/db.ts';
import {
  attachmentAccess,
  attachments,
  attachmentTriggers,
  channels,
  policies,
  policyAccess,
  type whatsappLinks,
  type AttachmentRow,
  type WhatsappLinkRow,
} from '../schema.ts';

const keyOf = (channel: string, companion: string): string => `${channel}\u0000${companion}`;

function group<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) out.set(key(row), [...(out.get(key(row)) ?? []), row]);
  return out;
}

// The channels (one, or all) with each one's attachments, as the cluster's record says them.
export function loadChannels(db: ChannelsDb, id?: string): Channel[] {
  const rows = db
    .select()
    .from(channels)
    .where(id ? eq(channels.id, id) : undefined)
    .orderBy(asc(channels.id))
    .all();
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const attached = group(
    db
      .select()
      .from(attachments)
      .where(inArray(attachments.channelId, ids))
      .orderBy(asc(attachments.companionId))
      .all(),
    (a) => a.channelId,
  );
  const triggers = group(
    db
      .select()
      .from(attachmentTriggers)
      .where(inArray(attachmentTriggers.channelId, ids))
      .orderBy(asc(attachmentTriggers.position))
      .all(),
    (t) => keyOf(t.channelId, t.companionId),
  );
  const access = group(
    db
      .select()
      .from(attachmentAccess)
      .where(inArray(attachmentAccess.channelId, ids))
      .orderBy(asc(attachmentAccess.userId))
      .all(),
    (a) => keyOf(a.channelId, a.companionId),
  );
  return rows.map((r) => ({
    id: r.id,
    app: r.app,
    owner: r.ownerId,
    label: r.label,
    attach: (attached.get(r.id) ?? []).map((a): Attachment => ({
      companion: a.companionId,
      name: a.name,
      default: a.isDefault,
      triggers: (triggers.get(keyOf(a.channelId, a.companionId)) ?? []).map((t) => t.word),
      access: (access.get(keyOf(a.channelId, a.companionId)) ?? []).map((u) => u.userId),
      hooks: a.hooks,
    })),
  }));
}

// Every attachment's home and paused setting (a companion's only, when `companion` is given).
export function loadSettings(db: ChannelsDb, companion?: string): ChannelSetting[] {
  const rows = db
    .select({ a: attachments, app: channels.app })
    .from(attachments)
    .innerJoin(channels, eq(channels.id, attachments.channelId))
    .where(companion ? eq(attachments.companionId, companion) : undefined)
    .orderBy(asc(attachments.channelId), asc(attachments.companionId))
    .all();
  return rows.map(({ a, app }) => ({
    channel: a.channelId,
    companion: a.companionId,
    app,
    home: a.home,
    paused: a.paused,
  }));
}

// The channel's attachment rows (their settings included), with its app.
export function attachmentsOf(db: ChannelsDb, companion: string, app: string): AttachmentRow[] {
  return db
    .select({ a: attachments })
    .from(attachments)
    .innerJoin(channels, eq(channels.id, attachments.channelId))
    .where(and(eq(attachments.companionId, companion), eq(channels.app, app as never)))
    .all()
    .map((r) => r.a);
}

const secondsOf = (ms: number | null): number | undefined => (ms === null ? undefined : ms / 1000);

// A stored WhatsApp link as the contract has it (its times in seconds), or null when it is not one.
export function linkOf(row: WhatsappLinkRow | undefined): WhatsappLink | null {
  if (!row) return null;
  const expires = secondsOf(row.expiresMs);
  const at = secondsOf(row.atMs);
  const parsed = WhatsappLink.safeParse({
    state: row.state,
    ...(row.qr === null ? {} : { qr: row.qr }),
    ...(row.code === null ? {} : { code: row.code }),
    ...(expires === undefined ? {} : { expires }),
    ...(row.error === null ? {} : { error: row.error }),
    ...(at === undefined ? {} : { at }),
  });
  return parsed.success ? parsed.data : null;
}

// A contract's link as the row that keeps it.
export function linkRow(channelId: string, link: WhatsappLink): typeof whatsappLinks.$inferInsert {
  return {
    channelId,
    state: link.state,
    qr: link.qr ?? null,
    code: link.code ?? null,
    expiresMs: link.expires === undefined ? null : Math.round(link.expires * 1000),
    error: link.error ?? null,
    atMs: link.at === undefined ? null : Math.round(link.at * 1000),
  };
}

// A companion's pushed policy on a channel, or null when it never pushed one.
export function loadPolicy(db: ChannelsDb, channel: string, companion: string): Policy | null {
  const row = db
    .select()
    .from(policies)
    .where(and(eq(policies.channelId, channel), eq(policies.companionId, companion)))
    .get();
  if (!row) return null;
  const access = db
    .select({ user: policyAccess.userId })
    .from(policyAccess)
    .where(and(eq(policyAccess.channelId, channel), eq(policyAccess.companionId, companion)))
    .orderBy(asc(policyAccess.userId))
    .all()
    .map((r) => r.user);
  const features =
    typeof row.features === 'object' && row.features !== null ? (row.features as Record<string, unknown>) : {};
  return { access, dryRun: row.dryRun, features };
}
