// channels.db rows to the contracts' shapes and back: a channel with its attachments, a WhatsApp link, a policy.
import { WhatsappLink, type Attachment, type Channel, type ChannelSetting, type Policy } from '@agentlab/core/channels';
import type { ChatApp } from '@agentlab/core/chat-apps';
import type { whatsappLinks, AttachmentRow, ChannelRow, WhatsappLinkRow } from '@/features/channels/schema.ts';

export const keyOf = (channel: string, companion: string): string => `${channel}\u0000${companion}`;

export function group<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) out.set(key(row), [...(out.get(key(row)) ?? []), row]);
  return out;
}

// What a channel's attachment rows hold besides the attachment itself.
export interface Held {
  attached: Map<string, AttachmentRow[]>; // by channel
  triggers: Map<string, { word: string }[]>; // by keyOf(channel, companion)
  access: Map<string, { userId: string }[]>; // by keyOf(channel, companion)
}

// The channels with each one's attachments, as the cluster's record says them.
export function channelsOf(rows: readonly ChannelRow[], held: Held): Channel[] {
  return rows.map((r) => ({
    id: r.id,
    app: r.app,
    owner: r.ownerId,
    label: r.label,
    attach: (held.attached.get(r.id) ?? []).map((a): Attachment => ({
      companion: a.companionId,
      name: a.name,
      default: a.isDefault,
      triggers: (held.triggers.get(keyOf(a.channelId, a.companionId)) ?? []).map((t) => t.word),
      access: (held.access.get(keyOf(a.channelId, a.companionId)) ?? []).map((u) => u.userId),
      hooks: a.hooks,
    })),
  }));
}

// Every attachment's home and paused setting.
export function settingsOf(rows: readonly { a: AttachmentRow; app: ChatApp }[]): ChannelSetting[] {
  return rows.map(({ a, app }) => ({
    channel: a.channelId,
    companion: a.companionId,
    app,
    home: a.home,
    paused: a.paused,
  }));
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

// A companion's pushed policy as the contract has it.
export function policyOf(features: unknown, dryRun: boolean, access: string[]): Policy {
  return {
    access,
    dryRun,
    features: typeof features === 'object' && features !== null ? (features as Record<string, unknown>) : {},
  };
}
