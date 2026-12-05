// Each person's channels service (contracts' `channels`, on their channels network as channels-<person>), called with
// that person's control key: what the hub shows of their chat-app connections, and what the person does to them.
import { client, CallError, type Client, type ClientOptions } from '@agentlab/contracts';
import { channels, CHANNELS_PORT, type ChannelStatus } from '@agentlab/contracts/channels';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Refusal } from '../store/files.ts';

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
