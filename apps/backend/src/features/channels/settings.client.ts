// What the owner set for each companion on its channels: which app is home and which are turned off. The channels
// service keeps it (on each attachment) and decides what is allowed; the hub shows its last answer and asks it to change.
// The channel_settings an older hub kept in each companion's config.db are handed to the service first, then dropped.
import type { ChannelSetting } from '@agentlab/core/channels';
import type { ChatApp } from '@agentlab/core/chat-apps';
import { companions, type ClusterJson } from '@agentlab/platform/cluster';
import type { Logger } from '@agentlab/platform/log';
import type { LegacySetting, RoutingRulesApi } from '@/features/routing-rules/index.ts';
import { NO_SERVICE, type ChannelsApi } from './client.ts';
import { chosenIn, ownerOfChannels } from './utils/settings.ts';

export interface Settings {
  home: string; // the app the owner made home, else the first of its apps
  paused: string[]; // the apps the owner turned off
}

export class ChannelSettings {
  private readonly known = new Map<string, readonly ChannelSetting[]>(); // person -> their service's last answer
  private readonly api: ChannelsApi;
  private readonly cluster: () => ClusterJson;
  private readonly rules: RoutingRulesApi;
  private readonly folder: (companion: string) => string; // a companion's data folder, where its config.db is
  private readonly log: Logger;

  constructor(
    api: ChannelsApi,
    cluster: () => ClusterJson,
    rules: RoutingRulesApi,
    folder: (companion: string) => string,
    log: Logger,
  ) {
    this.api = api;
    this.cluster = cluster;
    this.rules = rules;
    this.folder = folder;
    this.log = log;
  }

  // The companion's settings as last asked; a home that is no longer among its apps reads as the first app.
  read(companion: string, apps: readonly string[]): Settings {
    const person = ownerOfChannels(this.cluster(), companion);
    return chosenIn(
      (this.known.get(person) ?? []).filter((s) => s.companion === companion),
      apps,
    );
  }

  // Asks every person's service again, and hands over what an older config.db kept first.
  async refresh(): Promise<void> {
    const c = this.cluster();
    for (const person of new Set(c.channels.map((ch) => ch.owner))) {
      const answered = await this.api.settings(person);
      if (!answered) continue;
      this.known.set(person, answered);
      const handed = await this.handOver(person, c);
      if (handed) this.known.set(person, (await this.api.settings(person)) ?? answered);
    }
  }

  // The owner's change, made by the service (which refuses with why); what it now says is asked again at once.
  async change(
    companion: string,
    app: ChatApp,
    change: { set: 'home' } | { set: 'paused'; paused: boolean },
    by: string,
  ): Promise<void> {
    const person = ownerOfChannels(this.cluster(), companion);
    await this.api.setting(person, companion, app, change, by);
    const answered = await this.api.settings(person);
    if (answered) this.known.set(person, answered);
  }

  // The legacy rows of every companion of `person` given to their service, then dropped; whether any were.
  private async handOver(person: string, c: ClusterJson): Promise<boolean> {
    let any = false;
    for (const name of companions(c).keys()) {
      if (ownerOfChannels(c, name) !== person) continue;
      const dir = this.folder(name);
      const rows = this.rules.legacySettings(dir);
      if (!rows) continue;
      if (await this.give(person, name, rows)) this.rules.dropLegacySettings(dir);
      any = true;
    }
    return any;
  }

  // Home rows first (a paused app can't be home), then the paused; a row the service refuses (the app is no longer
  // attached) is left out and said. False when the service did not answer: the table stays for the next round.
  private async give(person: string, companion: string, rows: readonly LegacySetting[]): Promise<boolean> {
    const changes = [
      ...rows.filter((r) => r.home).map((r) => ({ app: r.app, by: r.by, change: { set: 'home' } as const })),
      ...rows
        .filter((r) => r.paused)
        .map((r) => ({ app: r.app, by: r.by, change: { set: 'paused', paused: true } as const })),
    ];
    for (const { app, by, change } of changes) {
      try {
        await this.api.setting(person, companion, app as ChatApp, change, by);
      } catch (error) {
        if (error instanceof Error && error.message === NO_SERVICE) return false;
        this.log.warn(`${companion}: its old ${change.set} setting on ${app} was not kept:`, String(error));
      }
    }
    return true;
  }
}
