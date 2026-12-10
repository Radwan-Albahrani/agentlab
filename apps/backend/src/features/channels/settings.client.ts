// What the owner set for each companion on its channels: which app is home and which are turned off. The channels
// service keeps it (on each attachment) and decides what is allowed; the hub shows its last answer and asks it to change.
// The channel_settings an older hub kept in each companion's config.db are handed to the service first, then dropped.
import { Context, Layer } from 'effect';
import type { ChannelSetting } from '@agentlab/core/channels';
import type { ChatApp } from '@agentlab/core/chat-apps';
import { companions, type ClusterJson } from '@agentlab/platform/cluster';
import type { Logger } from '@agentlab/platform/log';
import type { LegacySetting, RoutingRulesApi } from '@/features/routing-rules/index.ts';
import { NO_SERVICE, type ChannelsClientApi } from './client.ts';
import { chosenIn, ownerOfChannels } from './utils/settings.ts';

export interface Settings {
  home: string; // the app the owner made home, else the first of its apps
  paused: string[]; // the apps the owner turned off
}

export interface ChannelsSettingsClientApi {
  // The companion's settings as last asked; a home that is no longer among its apps reads as the first app.
  read(companion: string, apps: readonly string[]): Settings;
  // Asks every person's service again, and hands over what an older config.db kept first.
  refresh(): Promise<void>;
  // The owner's change, made by the service (which refuses with why); what it now says is asked again at once.
  change(
    companion: string,
    app: ChatApp,
    change: { set: 'home' } | { set: 'paused'; paused: boolean },
    by: string,
  ): Promise<void>;
}

export class ChannelsSettingsClient extends Context.Service<ChannelsSettingsClient, ChannelsSettingsClientApi>()(
  'agentlab/channels/ChannelsSettingsClient',
) {
  static make(
    api: ChannelsClientApi,
    cluster: () => ClusterJson,
    rules: RoutingRulesApi,
    folder: (companion: string) => string, // a companion's data folder, where its config.db is
    log: Logger,
  ): ChannelsSettingsClientApi {
    const known = new Map<string, readonly ChannelSetting[]>(); // person -> their service's last answer

    // Home rows first (a paused app can't be home), then the paused; a row the service refuses (the app is no longer
    // attached) is left out and said. False when the service did not answer: the table stays for the next round.
    const give = async (person: string, companion: string, rows: readonly LegacySetting[]): Promise<boolean> => {
      const changes = [
        ...rows.filter((r) => r.home).map((r) => ({ app: r.app, by: r.by, change: { set: 'home' } as const })),
        ...rows
          .filter((r) => r.paused)
          .map((r) => ({ app: r.app, by: r.by, change: { set: 'paused', paused: true } as const })),
      ];
      for (const { app, by, change } of changes) {
        try {
          await api.setting(person, companion, app as ChatApp, change, by);
        } catch (error) {
          if (error instanceof Error && error.message === NO_SERVICE) return false;
          log.warn(`${companion}: its old ${change.set} setting on ${app} was not kept:`, String(error));
        }
      }
      return true;
    };

    // The legacy rows of every companion of `person` given to their service, then dropped; whether any were.
    const handOver = async (person: string, c: ClusterJson): Promise<boolean> => {
      let any = false;
      for (const name of companions(c).keys()) {
        if (ownerOfChannels(c, name) !== person) continue;
        const dir = folder(name);
        const rows = rules.legacySettings(dir);
        if (!rows) continue;
        if (await give(person, name, rows)) rules.dropLegacySettings(dir);
        any = true;
      }
      return any;
    };

    return {
      read: (companion, apps) => {
        const person = ownerOfChannels(cluster(), companion);
        return chosenIn(
          (known.get(person) ?? []).filter((s) => s.companion === companion),
          apps,
        );
      },
      refresh: async () => {
        const c = cluster();
        for (const person of new Set(c.channels.map((ch) => ch.owner))) {
          const answered = await api.settings(person);
          if (!answered) continue;
          known.set(person, answered);
          const handed = await handOver(person, c);
          if (handed) known.set(person, (await api.settings(person)) ?? answered);
        }
      },
      change: async (companion, app, change, by) => {
        const person = ownerOfChannels(cluster(), companion);
        await api.setting(person, companion, app, change, by);
        const answered = await api.settings(person);
        if (answered) known.set(person, answered);
      },
    };
  }

  static layer(...made: Parameters<typeof ChannelsSettingsClient.make>): Layer.Layer<ChannelsSettingsClient> {
    return Layer.succeed(this, this.make(...made));
  }
}
