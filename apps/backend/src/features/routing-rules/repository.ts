// The one writer of each companion's config.db (@agentlab/platform/companion's config tables): what its owner sets on the
// hub. The companion reads it; companion.db stays the companion's alone. Reads and writes, no rules; a companion is its
// data folder (<data>/companions/<name>).
import {
  channelFeatures,
  instructions as instructionsTable,
  noticePrefs,
  routingRules,
} from '@agentlab/platform/companion';
import { asc, eq, sql } from 'drizzle-orm';
import { Database } from 'bun:sqlite';
import { Context, Layer } from 'effect';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { keepCopy, reading, renumber, tablesOf, upgraded, writing } from './utils/config-db.ts';

export type Json = Record<string, unknown>;

// A row of the channel_settings table an older hub kept (the channels service keeps these now).
export interface LegacySetting {
  app: string;
  home: number;
  paused: number;
  by: string;
}

export interface RuleRow {
  id: string;
  position: number;
  enabled: boolean;
  match: Json;
  action: Json;
  note: string;
}

export interface RoutingRulesStore {
  // where each kind of notice goes, as stored (kind -> destination)
  readonly notices: (dir: string) => Record<string, string>;
  // the rules in order, as stored
  readonly rules: (dir: string) => RuleRow[];
  // scope -> the owner's instructions
  readonly instructions: (dir: string) => Record<string, string>;
  // {app: {feature: value}} as the owner set them (unchecked: each is read against its Field)
  readonly features: (dir: string) => Record<string, Record<string, unknown>>;
  readonly addRule: (dir: string, row: RuleRow, by: string) => void;
  readonly replaceRule: (dir: string, row: RuleRow, by: string) => void;
  // deletes it; positions stay 0..n-1
  readonly deleteRule: (dir: string, id: string) => void;
  // positions follow this order
  readonly order: (dir: string, ids: readonly string[]) => void;
  readonly setNotice: (dir: string, kind: string, dest: string, by: string) => void;
  readonly setInstructions: (dir: string, scope: string, text: string, by: string) => void;
  readonly setFeature: (dir: string, app: string, feature: string, value: unknown, by: string) => void;
  // the home and paused rows an older hub kept here, which the channels service keeps now on each attachment; null
  // when there is no such table (a config.db made since, or none yet)
  readonly legacySettings: (dir: string) => LegacySetting[] | null;
  // drops the legacy table once the channels service has its rows, a copy of config.db as it was kept first
  readonly dropLegacySettings: (dir: string) => void;
  // an existing config.db brought to the current schema now; false when there is none yet
  readonly upgrade: (dir: string) => boolean;
}

const now = (): number => Date.now() / 1000;
const pathOf = (dir: string): string => join(dir, 'config.db');

export class RoutingRulesRepository extends Context.Service<RoutingRulesRepository, RoutingRulesStore>()(
  'agentlab/routing-rules/RoutingRulesRepository',
) {
  static readonly layer = Layer.succeed(
    RoutingRulesRepository,
    RoutingRulesRepository.of({
      notices: (dir) =>
        reading<Record<string, string>>(pathOf(dir), {}, (db, tables) =>
          tables.has('notice_prefs')
            ? Object.fromEntries(
                db
                  .select()
                  .from(noticePrefs)
                  .all()
                  .map((p) => [p.kind, p.dest]),
              )
            : {},
        ),
      rules: (dir) =>
        reading<RuleRow[]>(pathOf(dir), [], (db, tables) =>
          tables.has('routing_rules') ? db.select().from(routingRules).orderBy(asc(routingRules.position)).all() : [],
        ),
      instructions: (dir) =>
        reading<Record<string, string>>(pathOf(dir), {}, (db, tables) =>
          tables.has('instructions')
            ? Object.fromEntries(
                db
                  .select()
                  .from(instructionsTable)
                  .all()
                  .map((i) => [i.scope, i.text]),
              )
            : {},
        ),
      features: (dir) =>
        reading<Record<string, Record<string, unknown>>>(pathOf(dir), {}, (db, tables) => {
          const out: Record<string, Record<string, unknown>> = {};
          if (!tables.has('channel_features')) return out;
          for (const f of db.select().from(channelFeatures).all()) (out[f.app] ??= {})[f.feature] = f.value;
          return out;
        }),
      addRule: (dir, row, by) => {
        writing(dir, (db) =>
          db
            .insert(routingRules)
            .values({ ...row, updated: now(), by })
            .run(),
        );
      },
      replaceRule: (dir, row, by) => {
        writing(dir, (db) =>
          db
            .update(routingRules)
            .set({ ...row, updated: now(), by })
            .where(eq(routingRules.id, row.id))
            .run(),
        );
      },
      deleteRule: (dir, id) => {
        writing(dir, (db) => {
          db.delete(routingRules).where(eq(routingRules.id, id)).run();
          renumber(
            db,
            db
              .select()
              .from(routingRules)
              .orderBy(asc(routingRules.position))
              .all()
              .map((r) => r.id),
          );
        });
      },
      order: (dir, ids) => {
        writing(dir, (db) => {
          renumber(db, [...ids]);
        });
      },
      setNotice: (dir, kind, dest, by) => {
        writing(dir, (db) =>
          db
            .insert(noticePrefs)
            .values({ kind, dest, updated: now(), by })
            .onConflictDoUpdate({ target: noticePrefs.kind, set: { dest, updated: now(), by } })
            .run(),
        );
      },
      setInstructions: (dir, scope, text, by) => {
        writing(dir, (db) =>
          db
            .insert(instructionsTable)
            .values({ scope, text, updated: now(), by })
            .onConflictDoUpdate({ target: instructionsTable.scope, set: { text, updated: now(), by } })
            .run(),
        );
      },
      setFeature: (dir, app, feature, value, by) => {
        writing(dir, (db) =>
          db
            .insert(channelFeatures)
            .values({ app, feature, value, updated: now(), by })
            .onConflictDoUpdate({
              target: [channelFeatures.app, channelFeatures.feature],
              set: { value, updated: now(), by },
            })
            .run(),
        );
      },
      legacySettings: (dir) =>
        reading<LegacySetting[] | null>(pathOf(dir), null, (db, tables) =>
          tables.has('channel_settings')
            ? db.all<LegacySetting>(sql`select app, home, paused, by from channel_settings order by app`)
            : null,
        ),
      dropLegacySettings: (dir) => {
        if (!existsSync(pathOf(dir))) return;
        const client = new Database(pathOf(dir));
        try {
          client.run('pragma busy_timeout = 3000');
          if (!tablesOf(client).has('channel_settings')) return;
          keepCopy(client, join(dir, '.pre-channels-v2'));
          client.run('drop table channel_settings');
        } finally {
          client.close();
        }
      },
      upgrade: (dir) => {
        if (!existsSync(pathOf(dir))) return false;
        const client = new Database(pathOf(dir));
        try {
          upgraded(client, true, dir);
          return true;
        } finally {
          client.close();
        }
      },
    }),
  );
}
