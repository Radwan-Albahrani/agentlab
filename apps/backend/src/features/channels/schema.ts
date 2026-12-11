// channels.db: a person's channels as the service knows them, who is attached to each (with the trigger words, access
// list and settings of that attachment), what each companion pushed as its policy, which companion owns each thread,
// the WhatsApp contact windows of the safety floor, the watch buttons the service posted, and the rows the transports
// keep. Every row of a channel is deleted with it (foreign keys, on delete cascade); times are ms.
import {
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  type AnySQLiteColumn,
} from 'drizzle-orm/sqlite-core';
import { CHAT_APPS } from '@agentlab/core/chat-apps';
import { WHATSAPP_LINK_STATES } from '@agentlab/core/channels';
import { oneOf } from '@agentlab/platform/db';
import { jsonColumn, jsonValue } from '@agentlab/platform/utils/json-column';
import { ChannelPersisted } from './machine.ts';

export const channels = sqliteTable(
  'channels',
  {
    id: text('id').primaryKey(),
    app: text('app', { enum: CHAT_APPS }).notNull(),
    ownerId: text('owner_id').notNull(), // the person (person() slug)
    label: text('label').notNull(),
    appOwner: text('app_owner'), // the owner's id on the app as the transport learnt it (WhatsApp: whoever linked it)
    snapshot: jsonColumn('snapshot', ChannelPersisted), // its lifecycle machine's persisted snapshot
    updatedMs: integer('updated_ms').notNull(),
  },
  () => [check('channels_app', oneOf('app', CHAT_APPS))],
);

// A companion attached to a channel, with its own settings there. One home a companion (service rule, ChannelsService).
export const attachments = sqliteTable(
  'attachments',
  {
    channelId: text('channel_id')
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    companionId: text('companion_id').notNull(),
    name: text('name').notNull(), // how its messages are signed where the app shows no sender (WhatsApp)
    isDefault: integer('is_default', { mode: 'boolean' }).notNull(),
    hooks: text('hooks'), // its hooks' base URL, null for none
    home: integer('home', { mode: 'boolean' }).notNull().default(false),
    paused: integer('paused', { mode: 'boolean' }).notNull().default(false),
    settingBy: text('setting_by').notNull().default(''),
    updatedMs: integer('updated_ms').notNull(),
  },
  (t) => [primaryKey({ columns: [t.channelId, t.companionId] }), index('attachments_companion').on(t.companionId)],
);

const attachment = (t: { channelId: AnySQLiteColumn; companionId: AnySQLiteColumn }, name: string) =>
  foreignKey({
    name,
    columns: [t.channelId, t.companionId],
    foreignColumns: [attachments.channelId, attachments.companionId],
  }).onDelete('cascade');

// An attachment's trigger words, in the order its record lists them.
export const attachmentTriggers = sqliteTable(
  'attachment_triggers',
  {
    channelId: text('channel_id').notNull(),
    companionId: text('companion_id').notNull(),
    position: integer('position').notNull(),
    word: text('word').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.channelId, t.companionId, t.word] }),
    attachment(t, 'attachment_triggers_attachment'),
  ],
);

// Who may give an attachment's companion work besides the owner (its applied list).
export const attachmentAccess = sqliteTable(
  'attachment_access',
  {
    channelId: text('channel_id').notNull(),
    companionId: text('companion_id').notNull(),
    userId: text('user_id').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.channelId, t.companionId, t.userId] }),
    attachment(t, 'attachment_access_attachment'),
  ],
);

// The value the owner gave one of a companion's features on an attachment (the feature's key; no row: its default).
// Setting a feature for an app writes it on each attachment of the companion on a channel of that app.
export const attachmentFeatures = sqliteTable(
  'attachment_features',
  {
    channelId: text('channel_id').notNull(),
    companionId: text('companion_id').notNull(),
    feature: text('feature').notNull(),
    value: jsonColumn('value', jsonValue).notNull(),
    settingBy: text('setting_by').notNull().default(''),
    updatedMs: integer('updated_ms').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.channelId, t.companionId, t.feature] }),
    attachment(t, 'attachment_features_attachment'),
  ],
);

// What an attached companion decided about the channel (contracts/channels Policy): pushed whenever its settings
// change; access the owner gives in the chat (WhatsApp's /allow) lands here at once, and in the companion's own
// settings through a `grant` event.
export const policies = sqliteTable(
  'policies',
  {
    channelId: text('channel_id').notNull(),
    companionId: text('companion_id').notNull(),
    dryRun: integer('dry_run', { mode: 'boolean' }).notNull(),
    updatedMs: integer('updated_ms').notNull(),
  },
  (t) => [primaryKey({ columns: [t.channelId, t.companionId] }), attachment(t, 'policies_attachment')],
);

export const policyAccess = sqliteTable(
  'policy_access',
  {
    channelId: text('channel_id').notNull(),
    companionId: text('companion_id').notNull(),
    userId: text('user_id').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.channelId, t.companionId, t.userId] }),
    foreignKey({
      name: 'policy_access_policy',
      columns: [t.channelId, t.companionId],
      foreignColumns: [policies.channelId, policies.companionId],
    }).onDelete('cascade'),
  ],
);

// The companion that started or answered a thread (or posted a message): later messages and button presses there go to it.
export const threads = sqliteTable(
  'threads',
  {
    channelId: text('channel_id').notNull(),
    conversation: text('conversation').notNull(),
    thread: text('thread').notNull(), // a thread's root ts, or a message's own ts
    companionId: text('companion_id').notNull(),
    atMs: integer('at_ms').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.channelId, t.conversation, t.thread] }),
    attachment(t, 'threads_attachment'),
    index('threads_companion').on(t.companionId),
  ],
);

// When someone last wrote to the channel in a conversation (the floor: WhatsApp writes only where it was contacted).
export const contacts = sqliteTable(
  'contacts',
  {
    channelId: text('channel_id')
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    conversation: text('conversation').notNull(),
    atMs: integer('at_ms').notNull(),
  },
  (t) => [primaryKey({ columns: [t.channelId, t.conversation] })],
);

// The transports' own rows (each under its adapter's storeKeys prefix), per channel.
export const store = sqliteTable(
  'store',
  {
    channelId: text('channel_id')
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    value: jsonColumn('value', jsonValue).notNull(),
  },
  (t) => [primaryKey({ columns: [t.channelId, t.key] })],
);

// A WhatsApp channel's QR code or pairing code while the person links it (the hub shows it).
export const whatsappLinks = sqliteTable(
  'whatsapp_links',
  {
    channelId: text('channel_id')
      .primaryKey()
      .references(() => channels.id, { onDelete: 'cascade' }),
    state: text('state', { enum: WHATSAPP_LINK_STATES }).notNull(),
    qr: text('qr'),
    code: text('code'),
    expiresMs: integer('expires_ms'),
    error: text('error'),
    atMs: integer('at_ms'),
  },
  () => [check('whatsapp_links_state', oneOf('state', WHATSAPP_LINK_STATES))],
);

// Each watch button the service posted (a hash of its action and value, on its message): it signs the person's press
// of a watch button only when it posted that button there itself.
export const buttons = sqliteTable(
  'buttons',
  {
    channelId: text('channel_id')
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    conversation: text('conversation').notNull(),
    ts: text('ts').notNull(),
    hash: text('hash').notNull(),
    atMs: integer('at_ms').notNull(),
  },
  (t) => [primaryKey({ columns: [t.channelId, t.conversation, t.ts, t.hash] }), index('buttons_at').on(t.atMs)],
);

export type ChannelRow = typeof channels.$inferSelect;
export type AttachmentRow = typeof attachments.$inferSelect;
export type WhatsappLinkRow = typeof whatsappLinks.$inferSelect;
