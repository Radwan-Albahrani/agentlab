// The person's channels as agentctl renders them (<data>/channels/<person>/config/channels.json, mounted read-only):
// applied at start and again whenever the file changes, so an add, remove, attach or detach made with agentctl, the hub
// or an agent's request applies live. A file the service refuses (a collision) leaves the channels as they were.
import { readFileSync, statSync } from 'node:fs';
import { Channel } from '@agentlab/core/channels';
import type { Logger } from '@agentlab/platform/log';
import { z } from 'zod';
import type { ChannelsService } from './service.ts';

export const CHECK_EVERY_MS = 5_000;

export const ChannelsFile = z.strictObject({ channels: z.array(Channel) });

export class ConfigFile {
  private readonly path: string;
  private readonly service: ChannelsService;
  private readonly log: Logger;
  private seen = ''; // the mtime and size last applied (or refused)
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy: Promise<void> = Promise.resolve();

  constructor(path: string, service: ChannelsService, log: Logger) {
    this.path = path;
    this.service = service;
    this.log = log;
  }

  // Apply the file when it changed since the last look.
  check(): Promise<void> {
    this.busy = this.busy.then(() => this.look());
    return this.busy;
  }

  private async look(): Promise<void> {
    let stamp: string;
    try {
      const st = statSync(this.path);
      stamp = `${st.mtimeMs}:${st.size}`;
    } catch {
      return; // not rendered yet: the channels last applied run on
    }
    if (stamp === this.seen) return;
    this.seen = stamp;
    let parsed: z.infer<typeof ChannelsFile>;
    try {
      parsed = ChannelsFile.parse(JSON.parse(readFileSync(this.path, 'utf8')));
    } catch (error) {
      this.log.warn(`${this.path} is not a channels file; nothing changed:`, String(error));
      return;
    }
    try {
      await this.service.apply(parsed.channels);
      this.log.info(`applied ${parsed.channels.length} channel(s) from ${this.path}`);
    } catch (error) {
      this.log.warn(`${this.path} was refused; nothing changed:`, String(error));
    }
  }

  watch(): void {
    this.timer ??= setInterval(() => void this.check(), CHECK_EVERY_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
