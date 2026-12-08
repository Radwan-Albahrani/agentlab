// agentlab-local: lets an agentlab agent use this computer. One command sets up an MCP server here behind a token,
// makes it reachable, checks it end to end, runs it in the background for good, and says what to paste in the hub.
import { Effect, Layer } from 'effect';
import { initWideEvents } from '@agentlab/platform/log';
import { LOCAL_BIN } from '@agentlab/core/local-rules';
import { runInstance } from './features/server/run.ts';
import { ServerLive } from './features/server/index.ts';
import { ServiceLive, type Service } from './features/service/index.ts';
import { Cancelled, setup } from './features/setup/index.ts';
import { notSetUp, rotate, show, status, stop, uninstall } from './features/status/index.ts';
import { TunnelLive } from './features/tunnel/index.ts';
import { loadConfig } from './utils/config.ts';
import { log } from './utils/running.ts';
import { failed } from './utils/say.ts';
import pkg from '../package.json' with { type: 'json' };

const HELP = `${LOCAL_BIN} ${pkg.version}: let your agentlab agent use this computer

  ${LOCAL_BIN}             set up the first time; afterwards, start what is saved (in the background)
  ${LOCAL_BIN} setup       set up again: what to share and how the agent reaches it
  ${LOCAL_BIN} status      whether it runs, its address, its last check and its log
  ${LOCAL_BIN} show        the connector address and token again
  ${LOCAL_BIN} stop        stop it; it stays stopped until you start it
  ${LOCAL_BIN} rotate      a new token (the old one stops working)
  ${LOCAL_BIN} uninstall   remove the background service, the setup and this program

  --hub <page>       your agent's page in the hub (hub.example.com/agents/you): the end links to its form
  --foreground       run attached to this terminal instead, for debugging
`;

const COMMANDS = ['setup', 'status', 'show', 'stop', 'rotate', 'uninstall'] as const;
type Command = (typeof COMMANDS)[number] | 'start';

const instance = Layer.mergeAll(ServerLive, TunnelLive);

function foreground(): Effect.Effect<void, Error> {
  initWideEvents('agentlab-local', { quietInTerminal: true });
  const c = loadConfig();
  if (!c) return Effect.sync(notSetUp);
  const said = (line: string) => {
    log(line);
    if (process.stdout.isTTY) process.stdout.write(`${line}\n`);
  };
  return runInstance(c, said).pipe(
    Effect.tapError((e) =>
      Effect.sync(() => {
        said(`could not start: ${e.message}`);
      }),
    ),
    Effect.provide(instance),
  );
}

function program(command: Command, hub: string): Effect.Effect<unknown, Error, Service> {
  switch (command) {
    case 'start':
      return setup(false, hub);
    case 'setup':
      return setup(true, hub);
    case 'status':
      return status;
    case 'show':
      return show;
    case 'stop':
      return stop;
    case 'rotate':
      return rotate;
    case 'uninstall':
      return uninstall;
  }
}

async function main(argv: string[]): Promise<void> {
  if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
    process.stdout.write(HELP);
    return;
  }
  if (argv.includes('--version')) {
    process.stdout.write(`${pkg.version}\n`);
    return;
  }
  // --hub <page> (or --hub=<page>): set by the hub's install command
  const at = argv.findIndex((a) => a === '--hub' || a.startsWith('--hub='));
  const flag = at < 0 ? undefined : argv[at];
  const hub = flag === undefined ? '' : flag.startsWith('--hub=') ? flag.slice(6) : (argv[at + 1] ?? '');
  const rest = argv.filter((_, i) => i !== at && !(i === at + 1 && flag === '--hub'));
  const words = rest.filter((a) => !a.startsWith('-'));
  const unknown = rest.filter((a) => a.startsWith('-') && a !== '--foreground');
  const command = COMMANDS.find((c) => c === words[0]) ?? 'start';
  const extra = [...unknown, ...words.slice(command === 'start' ? 0 : 1)];
  if (extra.length || (at >= 0 && !hub) || (hub && command !== 'start' && command !== 'setup')) {
    process.stderr.write(`Unknown: ${[...extra, ...(at >= 0 ? ['--hub', hub] : [])].join(' ')}\n\n${HELP}`);
    process.exitCode = 2;
    return;
  }
  try {
    if (argv.includes('--foreground')) await Effect.runPromise(foreground());
    else await Effect.runPromise(program(command, hub).pipe(Effect.provide(ServiceLive)));
  } catch (e) {
    if (e instanceof Cancelled) return;
    failed(e instanceof Error ? e.message : String(e));
  }
}

await main(process.argv.slice(2));
