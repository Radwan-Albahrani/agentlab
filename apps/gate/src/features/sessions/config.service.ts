// cluster.json as the gate sees it: re-read on change, a broken file keeps the last good one, and before any good one
// there is no config at all (every request is denied).
import { ClusterFile, type ClusterJson } from '@agentlab/platform/cluster';
import { Failing, type Logger } from '@agentlab/platform/log';
import { Context, Layer } from 'effect';
import { Config } from './utils/config.ts';

export class GateConfig {
  private readonly file: ClusterFile;
  private readonly failing: Failing;
  private readonly views = new WeakMap<ClusterJson, Config>();
  private readonly log: Logger;
  private errors = 0; // reads that failed, so far

  constructor(path: string, log: Logger) {
    this.log = log;
    this.failing = new Failing(log);
    this.file = new ClusterFile(path, (why) => {
      this.errors += 1;
      this.failing.failed('reading cluster.json', why);
    });
  }

  // The current config, or undefined while no good cluster.json was ever read.
  current(): Config | undefined {
    const errorsBefore = this.errors;
    let raw: ClusterJson;
    try {
      raw = this.file.get();
    } catch {
      return undefined;
    }
    if (this.errors === errorsBefore) this.failing.worked('reading cluster.json');
    let view = this.views.get(raw);
    if (!view) {
      view = new Config(raw);
      this.views.set(raw, view);
      this.log.info(`config loaded: mode ${view.mode}, ${view.agents.size} agents`);
    }
    return view;
  }
}

export class ConfigService extends Context.Service<
  ConfigService,
  {
    // The current config, or undefined while no good cluster.json was ever read.
    readonly current: () => Config | undefined;
  }
>()('agentlab/gate/sessions/ConfigService') {
  static layer(config: GateConfig): Layer.Layer<ConfigService> {
    return Layer.succeed(ConfigService, { current: () => config.current() });
  }
}
