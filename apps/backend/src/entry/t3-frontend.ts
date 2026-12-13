// Start the T3 frontend server: the build the host made, served to the T3 desktop signed. T3_FRONTEND_BUILDS is the folder
// whose `current` names the build, T3_FRONTEND_KEY the private key (made on first start), T3_FRONTEND_PORT the port.
import { hubSecureUrl } from '@agentlab/platform/cluster';
import { runMain } from '@agentlab/platform/io/main';
import { Effect, Layer } from 'effect';
import { realpathSync } from 'node:fs';
import { basename } from 'node:path';
import { Config } from '@/core/config.ts';
import { Log } from '@/core/log.ts';
import { T3FrontendService } from '@/features/t3-frontend/index.ts';

const DEFAULT_CLUSTER = '/etc/agentlab/cluster.json';
const DEFAULT_RELEASE = '/opt/agentlab/releases/current';

// The release this server runs from: the folder the `current` link names, or `dev` when it is not a deployed one.
function releaseName(link: string): string {
  try {
    return basename(realpathSync(link));
  } catch {
    return 'dev';
  }
}

export const main = Effect.gen(function* frontendProgram() {
  const [log, config] = [yield* Log, yield* Config];
  yield* config.ready;
  const port = Number(process.env['T3_FRONTEND_PORT'] || 8080);
  const frontend = yield* T3FrontendService.make({
    root: process.env['T3_FRONTEND_BUILDS'] || '/build',
    keyFile: process.env['T3_FRONTEND_KEY'] || '/secrets/key.pem',
    hub: () => hubSecureUrl(config.cluster()),
    version: () => releaseName(process.env['T3_FRONTEND_RELEASE'] || DEFAULT_RELEASE),
  });
  yield* frontend.serve(port);
  log.info(`t3 frontend listening on :${port}, fingerprint ${frontend.identity.fingerprint}`);
  return yield* Effect.never;
});

if (import.meta.main) {
  const log = Log.layer('t3-frontend');
  const config = Config.layer(process.env['AGENTLAB_CLUSTER'] || DEFAULT_CLUSTER).pipe(Layer.provide(log));
  runMain(Effect.scoped(main).pipe(Effect.provide(Layer.mergeAll(log, config))));
}
