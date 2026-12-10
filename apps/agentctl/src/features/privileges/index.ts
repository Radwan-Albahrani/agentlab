// Which commands need root, and how they get it through sudo.
import { Effect } from 'effect';
import { Config } from '@/core/config.ts';
import * as core from '@/core/util.ts';
import { Util, type UtilApi } from '@/core/util.ts';
import type { Args } from '@/core/utils/args.ts';
import { edge } from '@/core/utils/edge.ts';
import { PrivilegesService } from './service.ts';
import { quote } from './utils/sudo.ts';

// The privileges service; needs the core.
export const PrivilegesLayer = PrivilegesService.layer;

export { PrivilegesService, type Exec, type Privileges } from './service.ts';
export { needsSudo, quote, sudoCommand } from './utils/sudo.ts';

// for the code that is not on Effect yet (deleted with its last caller): over core/util.ts's functions, so what a test
// spies on there still takes effect
const legacyUtil: UtilApi = {
  ...Util.make(),
  run: (cmd, opts) =>
    Effect.try({ try: () => core.run(cmd, opts), catch: (error) => error as core.Failed | core.TimeoutExpired }),
  which: (program) => Effect.sync(() => core.which(program)),
  isRoot: Effect.sync(() => core.isRoot()),
};
const service = PrivilegesService.make(
  legacyUtil,
  Config.make(legacyUtil),
  Effect.sync(() => process.stdin.isTTY),
);

export const privileges = {
  dockerOk: (): boolean => edge.sync(service.dockerOk),
  readable: (path: string): boolean => edge.sync(service.readable(path)),
  dryRunNeedsRoot: (args: Args): boolean => edge.sync(service.dryRunNeedsRoot(args)),
  needsRoot: (args: Args): boolean => edge.sync(service.needsRoot(args)),
  interactive: (args: Args): boolean => edge.sync(service.interactive(args)),
  sudoArgv: (args: Args, argv: string[]): string[] => edge.sync(service.sudoArgv(args, argv)),
  exec: (cmd: string[]): never => edge.sync(service.exec(cmd)),
  elevate: (args: Args, argv: string[], execute?: (cmd: string[]) => never): void => {
    edge.sync(service.elevate(args, argv, execute && ((cmd) => Effect.sync(() => execute(cmd)))));
  },
  quote,
};
