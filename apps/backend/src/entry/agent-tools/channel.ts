import { defaults } from '../../agent-tools/companion/command.ts';
import { accountsRecords } from '../../agent-tools/companion/records.ts';
import { ChannelCommand, runChannelCommand } from '../../features/channels/index.ts';

process.exit(
  await runChannelCommand(new ChannelCommand(defaults(accountsRecords())), process.argv.slice(2), (t) =>
    process.stderr.write(t),
  ),
);
