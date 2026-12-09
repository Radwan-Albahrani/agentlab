import { accountsRecords, Command, defaults } from '../../features/companions/index.ts';
import { ChannelCommand, runChannelCommand } from '../../features/channels/index.ts';

const deps = defaults(accountsRecords());

process.exit(
  await runChannelCommand(new ChannelCommand(deps, new Command(deps)), process.argv.slice(2), (t) =>
    process.stderr.write(t),
  ),
);
