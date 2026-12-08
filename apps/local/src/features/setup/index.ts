// `agentlab-local`: set up (the first time, or `setup` again), then start in the background and wait until the
// address is checked; with a saved setup, start it (or say it already runs) and show what to paste.
import { intro, log, outro, spinner } from '@clack/prompts';
import { Effect } from 'effect';
import { hubPage } from '@agentlab/core/local-rules';
import { loadConfig, saveConfig, type Config } from '../../utils/config.ts';
import { configDir } from '../../utils/paths.ts';
import { backgroundLine, connectorBox, failed } from '../../utils/say.ts';
import { kind, Service } from '../service/index.ts';
import { current, type Running } from '../../utils/running.ts';
import { askSetup, Cancelled } from './flow.ts';

export { Cancelled };

// Starts the background instance and waits for its first check; what it found decides what is shown.
export const startBackground = (c: Config) =>
  Effect.gen(function* startIt() {
    const service = yield* Service;
    const since = Date.now();
    const wait = spinner();
    wait.start('Starting it in the background (the first start downloads the server)');
    const started = yield* service.start().pipe(
      Effect.tapError(() =>
        Effect.sync(() => {
          wait.error('It didn’t start');
        }),
      ),
    );
    const r: Running | undefined = yield* service.settled(since);
    if (r?.phase !== 'up' || !r.address) {
      const why = r?.error || 'It did not say it was up within 5 minutes.';
      wait.error(current() ? 'It runs, but the address doesn’t work yet' : 'It stopped');
      failed(
        current()
          ? `${why} It keeps trying; agentlab-local status shows how it goes.`
          : `${why} agentlab-local status shows its log.`,
      );
      return false;
    }
    wait.stop(`Checked ${r.address}: it answers with the token and refuses without it`);
    if (c.address !== r.address) saveConfig({ ...c, address: r.address });
    connectorBox(c, r.address);
    if (started.note) log.warn(started.note);
    outro(backgroundLine(started.kind !== 'detached'));
    return true;
  });

// `hubArgument`: what the hub's install command passed (`--hub`), naming the agent the link at the end opens
export const setup = (again: boolean, hubArgument = '') =>
  Effect.gen(function* setUp() {
    const given = hubPage(hubArgument);
    if (hubArgument && !given) log.warn(`${hubArgument} isn’t an agent’s page in a hub; the end shows no link to it.`);
    const saved = loadConfig();
    const was = saved && given && given !== saved.hub ? { ...saved, hub: given } : saved;
    if (was && was !== saved) saveConfig(was);
    const hub = given || (was?.hub ?? '');
    intro(' agentlab-local ');
    if (was && !again) {
      const running = current();
      if (running?.phase === 'up' && running.address) {
        connectorBox(was, running.address);
        const managed = (yield* Effect.promise(kind)) !== 'detached';
        outro(`Already running. ${backgroundLine(managed)}`);
        return;
      }
      yield* startBackground(was);
      return;
    }
    log.message('Lets your agentlab agent use this computer through an MCP server here, behind a token.');
    if (current()) {
      yield* (yield* Service).stop();
      log.info('Stopped the running one while you set it up again.');
    }
    const c = yield* Effect.tryPromise({
      try: () => askSetup(was, hub),
      catch: (e) => (e instanceof Cancelled ? e : new Error(e instanceof Error ? e.message : String(e))),
    });
    saveConfig(c);
    log.success(`Saved your setup in ${configDir()}`);
    yield* startBackground(c);
  });
