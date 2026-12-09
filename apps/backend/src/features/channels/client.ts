// Each person's channels service (contracts' `channels`, on their channels network as channels-<person>), called with
// that person's control key: what the hub shows of their chat-app connections, and what the person does to them.
import { client, CallError, type Client, type ClientOptions } from '@agentlab/core';
import { channels, CHANNELS_PORT, type ChannelSetting, type ChannelStatus } from '@agentlab/core/channels';
import type { ChatApp } from '@agentlab/core/chat-apps';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Refusal } from '../../utils/answer.ts';

export const NO_SERVICE = 'The channels service is not answering right now.';

export class ChannelsApi {
  private readonly secrets: string;
  private readonly fetcher: typeof fetch | undefined;

  constructor(secrets: string, fetcher?: typeof fetch) {
    this.secrets = secrets;
    this.fetcher = fetcher;
  }

  // The person's control key (agentctl writes it), read at each call; '' before it exists.
  private key(person: string): string {
    try {
      return readFileSync(join(this.secrets, 'channels-keys', person, 'control.key'), 'utf8').trim();
    } catch {
      return '';
    }
  }

  private api(person: string, timeoutMs: number): Client<typeof channels> {
    const options: ClientOptions = {
      base: `http://channels-${person}:${CHANNELS_PORT}`,
      headers: { authorization: `Bearer ${this.key(person)}` },
      timeoutMs,
      ...(this.fetcher ? { fetch: this.fetcher } : {}),
    };
    return client(channels, options);
  }

  // Every channel of the person and its state, or null while their service doesn't answer.
  async list(person: string): Promise<ChannelStatus[] | null> {
    try {
      return await this.api(person, 4_000).list({});
    } catch {
      return null;
    }
  }

  // Every attachment's home and paused setting, or null while their service doesn't answer.
  async settings(person: string): Promise<ChannelSetting[] | null> {
    try {
      return await this.api(person, 4_000).settings({});
    } catch {
      return null;
    }
  }

  // The owner makes `app` home for the companion, or turns it off or on there; the service's refusal is theirs to read.
  async setting(
    person: string,
    companion: string,
    app: ChatApp,
    change: { set: 'home' } | { set: 'paused'; paused: boolean },
    by: string,
  ): Promise<void> {
    await this.call(() => this.api(person, 15_000).setting({ companion, app, change, by }));
  }

  control(person: string, channel: string, event: 'PAUSE' | 'RESUME' | 'RESTART'): Promise<ChannelStatus> {
    return this.call(() => this.api(person, 15_000).control({ channel, event }));
  }

  async link(person: string, channel: string, phone: string): Promise<void> {
    await this.call(() => this.api(person, 30_000).link({ channel, phone }));
  }

  // A refusal the service gave is the person's to read; a service that doesn't answer says so.
  private async call<T>(make: () => Promise<T>): Promise<T> {
    try {
      return await make();
    } catch (error) {
      if (error instanceof CallError && error.status >= 400 && error.status < 500) {
        throw new Refusal(error.message, { cause: error });
      }
      throw new Refusal(NO_SERVICE, { cause: error });
    }
  }
}
