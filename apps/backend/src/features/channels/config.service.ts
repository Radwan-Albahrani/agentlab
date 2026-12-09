// The person's channels as agentctl renders them (<data>/channels/<person>/config/channels.json, mounted read-only):
// applied at start and again whenever the file changes, so an add, remove, attach or detach made with agentctl, the hub
// or an agent's request applies live. A file the service refuses (a collision) leaves the channels as they were.
import { readFileSync, statSync } from 'node:fs';
import { Context, Effect, Layer } from 'effect';
import { Channel } from '@agentlab/core/channels';
import type { Logger } from '@agentlab/platform/log';
import { z } from 'zod';
import { ChannelsRuntime } from './runtime.service.ts';
import { ChannelsService } from './service.ts';

export const CHECK_EVERY_MS = 5_000;

export const ChannelsFile = z.strictObject({ channels: z.array(Channel) });

export class ConfigFile {
  private readonly path: string;
  private readonly apply: (list: readonly Channel[]) => Promise<void>;
  private readonly log: Logger;
  private seen = ''; // the mtime and size last applied (or refused)
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy: Promise<void> = Promise.resolve();

  constructor(path: string, apply: (list: readonly Channel[]) => Promise<void>, log: Logger) {
    this.path = path;
    this.apply = apply;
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
      await this.apply(parsed.channels);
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

// The rendered file at `path`, applied through the channels service: looked at once, then watched.
export class ConfigService extends Context.Service<
  ConfigService,
  {
    readonly check: () => Effect.Effect<void>;
    readonly watch: () => Effect.Effect<void>;
    readonly stop: () => Effect.Effect<void>;
  }
>()('agentlab/channels/ConfigService') {
  static layer(path: string) {
    return Layer.effect(
      this,
      Effect.gen(function* make() {
        const service = yield* ChannelsService;
        const runtime = yield* ChannelsRuntime;
        const file = new ConfigFile(path, (list) => Effect.runPromise(service.apply(list)), runtime.log);
        return {
          check: () => Effect.promise(() => file.check()),
          watch: () =>
            Effect.sync(() => {
              file.watch();
            }),
          stop: () =>
            Effect.sync(() => {
              file.stop();
            }),
        };
      }),
    ).pipe(Layer.provide(ChannelsService.layer));
  }
}
